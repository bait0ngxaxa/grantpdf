import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Storage from "@/lib/server/storage";
import { POST as uploadRoute } from "@/app/api/(file)/file-upload/route";
import { POST as reportRoute } from "@/app/api/(user)/projects/[id]/reports/route";
import { prisma } from "@/lib/server/db";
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

beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    owner = await createUser();
    session.userId = owner;
    projectId = (await prisma.project.create({ data: { userId: owner, name: randomUUID(), allowCoOwners: true } })).id;
    // Someone else has to be interested, or no notification event is stored.
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: await createUser({ role: "admin" }) } });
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

async function send(kind: Kind, key: string = randomUUID(), content = PDF) {
    const body = new FormData();
    body.set("file", new File([content], "รายงาน.pdf", { type: "application/pdf" }));
    if (kind === "upload") body.set("projectId", String(projectId));
    else body.set("reportType", REPORT_TYPES.PROGRESS);
    const request = new NextRequest("http://localhost/api", { method: "POST", headers: { "idempotency-key": key }, body });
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
const once = (kind: Kind, times = 1) => ({
    files: times, reports: kind === "report" ? times : 0, bytes: PDF.length * times, events: times, records: times, stored: times,
});

describe.each(KINDS)("%s", (kind) => {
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
});
