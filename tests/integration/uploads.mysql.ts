import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Storage from "@/lib/server/storage";
import { POST as uploadRoute } from "@/app/api/(file)/file-upload/route";
import { POST as reportRoute } from "@/app/api/(user)/projects/[id]/reports/route";
import { DELETE as deleteRoute } from "@/app/api/(user)/user-docs/[id]/route";
import { prisma } from "@/lib/server/db";
import { startDocumentIdempotency } from "@/lib/services/documentIdempotencyService";
import { createDocumentRequestHash } from "@/lib/services/documentRequestFingerprint";
import { REPORT_TYPES } from "@/lib/shared/constants";
import { createUser, injectFaults, removeFixtures, waitForStatement } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);

const session = vi.hoisted(() => ({ userId: 0 }));
vi.mock("@/lib/server/auth/session", () => ({
    auth: async () => ({ user: { id: String(session.userId), email: "fixture@example.invalid" } }),
}));
vi.mock("@/lib/server/rate-limit/rateLimit", () => ({
    applyRateLimit: async () => ({ success: true, headers: {} }),
}));
const root = await mkdtemp(join(tmpdir(), "grant-uploads-"));
vi.mock("@/lib/server/storage", async (importOriginal) => ({
    ...(await importOriginal<typeof Storage>()),
    ensureStorageDir: (type: string) => mkdir(join(root, type), { recursive: true }),
    getStoragePath: (type: string, name: string) => join(root, type, name),
    getRelativeStoragePath: (type: string, name: string) => `storage/${type}/${name}`,
}));

const KINDS = ["upload", "report"] as const;
type Kind = (typeof KINDS)[number];
const PDF = "%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n";
let owner = 0;
let projectId = 0;
let member = 0;

beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    owner = await createUser();
    session.userId = owner;
    projectId = (await prisma.project.create({ data: { userId: owner, name: randomUUID(), allowCoOwners: true } })).id;
    // Someone else has to be interested, or no notification event is stored.
    member = await createUser({ role: "admin" });
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: member } });
});
afterEach(async () => {
    vi.restoreAllMocks();
    await removeFixtures();
    for (const name of await readdir(root)) await rm(join(root, name), { recursive: true, force: true });
});
afterAll(async () => {
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
});

async function send(
    kind: Kind, key: string = randomUUID(), content = PDF, headers: Record<string, string> = {}, formUserId?: string,
    filename = "รายงาน.pdf",
) {
    const body = new FormData();
    body.set("file", new File([content], filename, { type: "application/pdf" }));
    if (kind === "upload") body.set("projectId", String(projectId));
    else body.set("reportType", REPORT_TYPES.PROGRESS);
    if (formUserId !== undefined) body.set("userId", formUserId);
    const request = new NextRequest("http://localhost/api", { method: "POST", headers: { "idempotency-key": key, ...headers }, body });
    const response = kind === "upload"
        ? await uploadRoute(request)
        : await reportRoute(request, { params: Promise.resolve({ id: String(projectId) }) });
    return {
        status: response.status,
        outcome: response.headers.get("Idempotency-Outcome"),
        replayed: response.headers.get("Idempotent-Replayed"),
        body: await response.json(),
    };
}
async function state() {
    const [files, reports, account, events, records, stored] = await Promise.all([
        prisma.userFile.count({ where: { userId: owner } }),
        prisma.projectReport.count({ where: { userId: owner } }),
        prisma.user.findUniqueOrThrow({ where: { id: owner }, select: { storageUsedBytes: true } }),
        prisma.notificationEvent.count({ where: { projectId } }),
        prisma.documentIdempotency.count({ where: { userId: owner, status: "completed" } }),
        Promise.all(["attachments", "reports", "tmp"].map((type) => readdir(join(root, type)).catch(() => []))),
    ]);
    return { files, reports, bytes: Number(account.storageUsedBytes), events, records, stored: stored.flat().length };
}
/** Everything a refused request must leave alone, for every account on the project. */
async function everything() {
    const actorUserId = { in: [owner, member] };
    return {
        ...(await state()),
        allFiles: await prisma.userFile.count({ where: { projectId } }),
        allReports: await prisma.projectReport.count({ where: { projectId } }),
        accounts: await prisma.user.findMany({
            where: { id: actorUserId }, orderBy: { id: "asc" }, select: { storageUsedBytes: true },
        }),
        allRecords: await prisma.documentIdempotency.count({ where: { userId: actorUserId } }),
        memberAudits: await prisma.auditLog.count({ where: { actorUserId: member } }),
    };
}
const expecting = (id: number) => ({ "x-expected-user-id": String(id) });
const once = (kind: Kind, times = 1) => ({
    files: times, reports: kind === "report" ? times : 0, bytes: 0, events: times, records: times, stored: times,
});

it.each(["full", "unavailable"])("replays and rejects changed content before storage is %s", async mode => {
    const key = randomUUID();
    const original = await send("upload", key);
    expect(original.status).toBe(200);
    const before = await everything();
    const stats = await fs.statfs(root, { bigint: true });
    const capacity = vi.spyOn(fs, "statfs");
    if (mode === "full") capacity.mockResolvedValue({ ...stats, bavail: BigInt(0) });
    else capacity.mockRejectedValue(Error("unavailable"));
    expect(await send("upload", key)).toMatchObject({ status: 200, replayed: "true", body: original.body });
    expect(await send("upload", key, PDF.replace("1.7", "1.6"))).toMatchObject({
        status: 409, outcome: "IDEMPOTENCY_PAYLOAD_MISMATCH",
    });
    expect(capacity).not.toHaveBeenCalled();
    expect(await everything()).toEqual(before);
});

it("refuses replay after project membership is revoked", async () => {
    session.userId = member;
    const key = randomUUID();
    expect((await send("upload", key)).status).toBe(200);
    await prisma.projectCoOwner.deleteMany({ where: { projectId, coOwnerUserId: member } });
    const before = await everything();
    expect(await send("upload", key)).toMatchObject({ status: 404, replayed: null });
    expect(await everything()).toEqual(before);
});

it("rejects an unexpired processing lease without checking capacity", async () => {
    const key = randomUUID();
    const form = new FormData();
    form.set("file", new File([PDF], "รายงาน.pdf", { type: "application/pdf" }));
    form.set("projectId", String(projectId));
    expect(await startDocumentIdempotency({
        userId: owner, documentType: "file_upload", idempotencyKey: key,
        requestHash: await createDocumentRequestHash(form),
    })).toMatchObject({ type: "started" });
    const capacity = vi.spyOn(fs, "statfs");
    expect(await send("upload", key)).toMatchObject({ status: 409, outcome: "IDEMPOTENCY_IN_PROGRESS" });
    expect(capacity).not.toHaveBeenCalled();
});

async function expectFailedLease(kind: Kind) {
    expect(await prisma.documentIdempotency.findMany({
        where: { userId: owner }, select: { status: true, leaseToken: true, leaseExpiresAt: true },
    })).toEqual([{ status: "failed", leaseToken: null, leaseExpiresAt: null }]);
    expect(await state()).toEqual(once(kind, 0));
}

it("fails the acquired lease and removes staged invalid content", async () => {
    expect(await send("upload", randomUUID(), "invalid file contents")).toMatchObject({
        status: 400, outcome: "IDEMPOTENCY_FAILED",
    });
    await expectFailedLease("upload");
});

describe.each(KINDS)("%s", (kind) => {
    it.each(["empty.pdf", "empty.docx"])("rejects %s before storage or lease creation", async filename => {
        const capacity = vi.spyOn(fs, "statfs");
        expect(await send(kind, randomUUID(), "", {}, undefined, filename)).toMatchObject({
            status: 400, body: { error: "ไม่สามารถอัปโหลดไฟล์ว่างได้" },
        });
        expect(capacity).not.toHaveBeenCalled();
        expect(await prisma.documentIdempotency.count({ where: { userId: owner } })).toBe(0);
        expect(await state()).toEqual(once(kind, 0));
    });

    it("fails the lease when statfs fails and retries the same key", async () => {
        const key = randomUUID();
        vi.spyOn(fs, "statfs").mockRejectedValueOnce(Error("unavailable"));
        expect(await send(kind, key)).toMatchObject({
            status: 503, outcome: "IDEMPOTENCY_FAILED", body: { code: "STORAGE_CAPACITY_UNAVAILABLE" },
        });
        await expectFailedLease(kind);
        expect((await send(kind, key)).status).toBe(200);
        expect(await state()).toEqual(once(kind));
    });

    it("refuses staging without creating metadata or consuming the key", async () => {
        const key = randomUUID();
        vi.stubEnv("STORAGE_MIN_FREE_BYTES", String(Number.MAX_SAFE_INTEGER));
        try {
            expect(await send(kind, key)).toMatchObject({ status: 507, outcome: "IDEMPOTENCY_FAILED", body: { code: "STORAGE_CAPACITY_INSUFFICIENT" } });
            await expectFailedLease(kind);
        } finally {
            vi.unstubAllEnvs();
        }
        expect((await send(kind, key)).status).toBe(200);
        expect(await state()).toEqual(once(kind));
    });

    it.each([1073741824, 1073741825])("keeps legacy bytes frozen at %i", async bytes => {
        expect((await state()).bytes).toBe(0);
        await prisma.user.update({ where: { id: owner }, data: { storageUsedBytes: bytes } });
        expect((await send(kind, randomUUID())).status).toBe(200);
        expect(await state()).toEqual({ ...once(kind), bytes });
    });

    it("stores one result when the committed response is lost and the request is retried", async () => {
        const run = prisma.$transaction.bind(prisma);
        vi.spyOn(prisma, "$transaction").mockImplementationOnce(async (operation: Parameters<typeof run>[0]) => {
            await run(operation);
            throw new Error("CONNECTION_LOST");
        });
        const key = randomUUID();
        expect(await send(kind, key)).toMatchObject({
            status: 503, outcome: "STORAGE_COMMIT_UNKNOWN", body: { code: "STORAGE_COMMIT_UNKNOWN" },
        });
        expect(await state()).toEqual(once(kind));
        expect(await send(kind, key)).toMatchObject({ status: 200, replayed: "true", body: { success: true } });
        expect(await send(kind, key, `${PDF}x`)).toMatchObject({ status: 409, outcome: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
        expect(await state()).toEqual(once(kind));
    });

    it("stores one result for overlapping requests with the same key", async () => {
        const key = randomUUID();
        const running: ReturnType<typeof send>[] = [];
        await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM Project WHERE id = ${projectId} FOR UPDATE`;
            running.push(send(kind, key));
            await waitForStatement("Project", "FOR UPDATE");
            // The key check waits here for the owner row that the first request locked.
            running.push(send(kind, key));
            await waitForStatement("INSERT", "document_idempotency");
        }, { timeout: 15_000 });
        const [first, second] = await Promise.all(running);
        expect(first).toMatchObject({ status: 200, replayed: null });
        expect(second).toMatchObject({ status: 200, replayed: "true", body: first.body });
        expect(await state()).toEqual(once(kind));
    });

    it("rolls back fully and lets the same key try again", async () => {
        injectFaults({ "documentIdempotency.updateMany": () => Promise.reject(new Error("INJECTED")) });
        const key = randomUUID();
        expect(await send(kind, key)).toMatchObject({ status: 500, outcome: "IDEMPOTENCY_FAILED" });
        expect(await state()).toEqual(once(kind, 0));
        vi.mocked(prisma.$transaction).mockRestore();
        expect(await send(kind, key)).toMatchObject({ status: 200, replayed: null });
        expect(await state()).toEqual(once(kind));
    });

    it("keeps an intentional identical submission independent", async () => {
        expect((await send(kind)).status).toBe(200);
        expect((await send(kind)).status).toBe(200);
        expect(await state()).toEqual(once(kind, 2));
    });

    it("reports recovery instead of a rollback when the record needs an administrator", async () => {
        const key = randomUUID();
        await send(kind, key);
        await prisma.documentIdempotency.updateMany({ where: { userId: owner }, data: { status: "recovery_required" } });
        expect(await send(kind, key)).toMatchObject({
            status: 503, outcome: "IDEMPOTENCY_RECOVERY_REQUIRED", body: { recoveryRequired: true },
        });
        expect((await state()).files).toBe(1);
    });

    it("refuses another authorized account's retry, then replays for the original account", async () => {
        const key = randomUUID();
        const original = await send(kind, key, PDF, expecting(owner));
        expect(original.status).toBe(200);
        const before = await everything();

        session.userId = member;
        expect(await send(kind, key, PDF, expecting(owner))).toMatchObject({
            status: 403, outcome: "OPERATION_ACCOUNT_MISMATCH", body: { code: "OPERATION_ACCOUNT_MISMATCH" },
        });
        expect(await everything()).toEqual(before);

        session.userId = owner;
        expect(await send(kind, key, PDF, expecting(owner))).toMatchObject({
            status: 200, replayed: "true", body: original.body,
        });
    });

    it.each([
        ["malformed", 400, () => ({ "x-expected-user-id": `${member}abc` })],
        ["decimal", 400, () => ({ "x-expected-user-id": `${member}.0` })],
        ["zero-padded", 400, () => ({ "x-expected-user-id": `0${member}` })],
        ["negative", 400, () => ({ "x-expected-user-id": `-${member}` })],
        ["empty", 400, () => ({ "x-expected-user-id": "" })],
        ["repeated", 400, () => ({ "x-expected-user-id": `${member}, ${member}` })],
        ["unsafe", 400, () => ({ "x-expected-user-id": "9007199254740993" })],
        ["conflicting", 403, () => expecting(member), () => String(owner)],
        ["form-only mismatched", 403, () => ({}), () => String(owner)],
    ] as [string, number, () => Record<string, string>, (() => string)?][])(
        "refuses a %s identity without side effects", async (_name, status, headers, formUserId) => {
            session.userId = member;
            const before = await everything();
            expect(await send(kind, undefined, PDF, headers(), formUserId?.())).toMatchObject({ status });
            expect(await everything()).toEqual(before);
        },
    );

    it("accepts a co-owner acting as themselves and clients without the header", async () => {
        session.userId = member;
        expect((await send(kind, undefined, PDF, expecting(member))).status).toBe(200);
        expect((await send(kind)).status).toBe(200);
        expect(await prisma.userFile.count({ where: { projectId, userId: member } })).toBe(2);
    });

    it("lets a request that began without the header finish with it, under the same hash", async () => {
        const key = randomUUID();
        expect((await send(kind, key)).status).toBe(200);
        expect(await send(kind, key, PDF, expecting(owner))).toMatchObject({ status: 200, replayed: "true" });
        expect(await state()).toEqual(once(kind));
    });
});

it.each([["another account", () => member], ["the owner, for another account's cleanup", () => owner]])(
    "does not delete an attachment for %s", async (_name, actor) => {
        const { body } = await send("upload");
        const { fileId } = body as { fileId: string };
        const before = await everything();
        session.userId = actor();
        const expected = actor() === owner ? member : owner;
        const response = await deleteRoute(
            new NextRequest("http://localhost/api", { method: "DELETE", headers: expecting(expected) }),
            { params: Promise.resolve({ id: fileId }) },
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: "OPERATION_ACCOUNT_MISMATCH" });
        expect(await everything()).toEqual(before);
    },
);
