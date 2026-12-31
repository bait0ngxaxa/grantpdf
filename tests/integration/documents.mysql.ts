import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ExcelJS from "exceljs";
import PizZip from "pizzip";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import { getCurrentBuddhistYear } from "@/lib/document/handlers/contractNumber";
import { createDocumentRequestHash } from "@/lib/services/documentRequestFingerprint";
import { PUT } from "@/app/api/(user)/projects/[id]/route";
import { POST as createProjectRoute } from "@/app/api/(user)/projects/route";
import { POST as generateRoute } from "@/app/api/(document)/generate/[type]/route";
import { injectFaults, waitForStatement } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);

const session = vi.hoisted(() => ({ userId: 0, email: "fixture@example.invalid" }));
vi.mock("@/lib/server/auth/session", () => ({
    auth: async () => ({ user: { id: String(session.userId), email: session.email } }),
}));
vi.mock("@/lib/server/rate-limit/rateLimit", () => ({
    applyRateLimit: async () => ({ success: true, headers: {} }),
}));
const root = await mkdtemp(join(tmpdir(), "grant-documents-"));
vi.mock("@/lib/server/storage", () => ({
    ensureStorageDir: (type: string) => mkdir(join(root, type), { recursive: true }),
    getStoragePath: (type: string, name: string) => join(root, type, name),
    getRelativeStoragePath: (type: string, name: string) => `storage/${type}/${name}`,
    getFullPathFromStoragePath: (path: string) => resolve(root, path.replace(/^storage\//, "")),
}));

const TYPES = ["tor", "approval", "contract", "formproject", "summary"] as const;
type DocumentType = (typeof TYPES)[number];
type Fields = Record<string, string>;
const workbookWriter: Pick<ExcelJS.Xlsx, "writeBuffer"> = Object.getPrototypeOf(new ExcelJS.Workbook().xlsx);
const writeBuffer = workbookWriter.writeBuffer;

const users: number[] = [];
const programs: number[] = [];
let programId = 0;
let owner = 0;
let counters: { id: number; currentNumber: number }[] = [];

beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    counters = await prisma.contractCounter.findMany({ select: { id: true, currentNumber: true } });
    programId = await program();
    owner = await user();
    session.userId = owner;
});
afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.notificationEvent.deleteMany({ where: { actorUserId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users.splice(0) } } });
    await prisma.program.deleteMany({ where: { id: { in: programs.splice(0) } } });
    // Migrations seed current-year counters that other suites read.
    await prisma.contractCounter.deleteMany({ where: { id: { notIn: counters.map(({ id }) => id) } } });
    for (const { id, currentNumber } of counters) {
        await prisma.contractCounter.update({ where: { id }, data: { currentNumber } });
    }
    await rm(join(root, "documents"), { recursive: true, force: true });
    await rm(join(root, "attachments"), { recursive: true, force: true });
    await rm(join(root, "tmp"), { recursive: true, force: true });
});
afterAll(async () => {
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
});

async function user(): Promise<number> {
    const { id } = await prisma.user.create({
        data: { name: "fixture", email: `${randomUUID()}@example.invalid`, password: "disabled" },
    });
    users.push(id);
    return id;
}
async function program(isActive = true): Promise<number> {
    const { id } = await prisma.program.create({ data: { name: randomUUID(), isActive } });
    programs.push(id);
    return id;
}
function project(name: string, data: { userId?: number; programId?: number | null; deletedAt?: Date } = {}) {
    return prisma.project.create({ data: { userId: owner, programId, name, ...data } });
}
async function share(projectId: number, member: number): Promise<void> {
    await prisma.project.update({ where: { id: projectId }, data: { allowCoOwners: true } });
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: member } });
}

const TEXT: Record<DocumentType, string[]> = {
    tor: ["owner", "address", "timeline", "contractnumber", "topic1", "objective1", "target", "zone", "plan", "projectmanage", "partner", "date"],
    approval: ["head", "date", "topicdetail", "todetail", "detail", "name", "depart", "coor", "accept"],
    contract: ["projectOffer", "projectCo", "owner", "acceptNum", "projectCode", "timelineMonth", "timelineText", "section", "date", "name", "address", "citizenexpire", "witness"],
    formproject: ["person", "address", "timeline", "rationale", "objective", "goal", "target", "product", "scope", "result", "author"],
    summary: ["contractNumber", "organize", "projectOwner", "projectReview", "coordinator", "projectCode", "projectActivity", "projectNhf", "projectCo", "month", "timeline", "funds"],
};
function form(type: DocumentType, fields: Fields): FormData {
    const values: Fields = {
        ...Object.fromEntries(TEXT[type].map((key) => [key, "ข้อมูลทดสอบ"])),
        fileName: "เอกสารทดสอบ",
        email: "fixture@example.invalid",
        tel: "0812345678",
        cost: "1000",
        ...(type === "contract" ? { contractnumber: "ABS", citizenid: "1234567890123" } : {}),
        ...(type === "summary" ? { sec1: "100,000", sec2: "150000", sec3: "50000", sum: " 300,000 " } : {}),
        activities: "[]",
        attachments: "[]",
        attachmentFileIds: "[]",
        ...fields,
    };
    const data = new FormData();
    for (const [key, value] of Object.entries(values)) data.set(key, value);
    return data;
}
async function generate(
    type: DocumentType, fields: Fields, key: string = randomUUID(), repeated: [string, string][] = [],
    headers: Record<string, string> = {},
) {
    const body = form(type, fields);
    for (const [name, value] of repeated) body.append(name, value);
    const response = await generateRoute(
        new Request(`http://localhost/api/generate/${type}`, {
            method: "POST",
            headers: { "idempotency-key": key, ...headers },
            body,
        }),
        { params: Promise.resolve({ type }) },
    );
    const text = await response.text();
    return { status: response.status, text, headers: response.headers };
}

async function files(): Promise<string[]> {
    const lists = await Promise.all(["documents", "tmp"].map((type) => readdir(join(root, type)).catch(() => [])));
    return lists.flat();
}
async function state() {
    const [projects, stored, account, completed, contracts, notifications] = await Promise.all([
        prisma.project.findMany({ where: { userId: { in: users } }, orderBy: { id: "asc" } }),
        prisma.userFile.count({ where: { userId: { in: users } } }),
        prisma.user.findMany({ where: { id: { in: users } }, orderBy: { id: "asc" }, select: { storageUsedBytes: true } }),
        prisma.documentIdempotency.count({ where: { userId: { in: users }, status: "completed" } }),
        prisma.contractCounter.findMany({ where: { contractType: "ABS", buddhistYear: getCurrentBuddhistYear() }, select: { currentNumber: true } }),
        prisma.notificationEvent.count({ where: { actorUserId: { in: users } } }),
    ]);
    return { projects, stored, account, completed, contracts, notifications, files: await files() };
}
async function expectRejectedWithoutChange(status: number, run: () => ReturnType<typeof generate>) {
    const before = await state();
    const result = await run();
    expect(result.status, result.text).toBe(status);
    expect(await state()).toEqual(before);
    return result;
}
/** Runs a change after validation and rendering but before persistence. */
function beforePersistence(change: () => Promise<unknown>): void {
    vi.spyOn(workbookWriter, "writeBuffer").mockImplementation(async function (this: ExcelJS.Xlsx, options) {
        const output = await writeBuffer.call(this, options);
        await change();
        return output;
    });
}

async function put(id: number, name: string) {
    const { version } = await prisma.project.findUniqueOrThrow({ where: { id } });
    const { NextRequest } = await import("next/server");
    return PUT(
        new NextRequest(`http://localhost/api/projects/${id}`, {
            method: "PUT",
            body: JSON.stringify({ expectedVersion: version, name, description: "รายละเอียดใหม่" }),
        }),
        { params: Promise.resolve({ id: String(id) }) },
    );
}
const audits = (id: number, action: string) =>
    prisma.auditLog.count({ where: { targetType: "project", targetId: String(id), action, outcome: "success" } });

it.each([[[]], [[big("0")]], [[big("2048")]], [[big("9007199254740993"), big("0")]]])(
    "returns valid JSON after updating a project with file sizes %s",
    async (sizes) => {
        const { id } = await project("เดิม");
        for (const [index, fileSize] of [...sizes, big("5")].entries()) {
            await prisma.userFile.create({
                data: {
                    userId: owner, projectId: id, fileSize, originalFileName: "a.pdf", fileExtension: "pdf",
                    storagePath: `storage/documents/${randomUUID()}`,
                    deletionStatus: index === sizes.length ? "deleting" : "active",
                },
            });
        }
        const response = await put(id, " โครงการป่าน้ำ ");
        expect(response.status).toBe(200);
        const body: unknown = await response.json();
        const row = await prisma.project.findUniqueOrThrow({ where: { id } });
        expect(body).toEqual({
            id: String(id), name: "โครงการป่าน้ำ", description: "รายละเอียดใหม่", status: "กำลังดำเนินการ",
            statusNote: null, allowCoOwners: false, programId, version: 2, userId: owner,
            created_at: row.created_at.toISOString(), updated_at: row.updated_at?.toISOString(),
            _count: { files: sizes.length },
        });
        expect(row).toMatchObject({ name: "โครงการป่าน้ำ", description: "รายละเอียดใหม่", deletedAt: null });
        expect(await audits(id, "PROJECT_UPDATE")).toBe(1);
    },
);
function big(value: string): bigint {
    return BigInt(value);
}

it("creates a project with a safe body and one audit record", async () => {
    const response = await createProjectRoute(
        new Request("http://localhost/api/projects", {
            method: "POST",
            body: JSON.stringify({ name: "โครงการใหม่", programId }),
        }),
    );
    expect(response.status).toBe(200);
    const body: { id: string } = await response.json();
    expect(body).toMatchObject({ name: "โครงการใหม่", programId, _count: { files: 0 } });
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(["files"]));
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(["deletedAt"]));
    expect(await audits(Number(body.id), "PROJECT_CREATE")).toBe(1);
});

it("rolls back the project update when its audit record cannot be stored", async () => {
    const { id } = await project("เดิม");
    const email = session.email;
    session.email = "a".repeat(300);
    try {
        expect((await put(id, "ใหม่")).status).toBeGreaterThanOrEqual(400);
    } finally {
        session.email = email;
    }
    expect((await prisma.project.findUniqueOrThrow({ where: { id } })).name).toBe("เดิม");
    expect(await audits(id, "PROJECT_UPDATE")).toBe(0);
});

it("rejects name conflicts and strangers without an audit record", async () => {
    const { id } = await project("ก");
    await project("ข");
    expect((await put(id, "ข")).status).toBe(409);
    session.userId = await user();
    expect((await put(id, "ค")).status).toBe(404);
    expect((await prisma.project.findUniqueOrThrow({ where: { id } })).name).toBe("ก");
    expect(await audits(id, "PROJECT_UPDATE")).toBe(0);
});

it("writes the validated amounts into the workbook and replays without a second file", async () => {
    const key = randomUUID();
    const projectName = "โครงการ $& $1 {{sum}} {{projectOwner}} {{ไทย}} {ใหม่}";
    const fields = { projectName, programId: String(programId), sec1: "0.10", sec2: "0.20", sec3: "1,000", sum: "1000.30" };
    const first = await generate("summary", fields, key);
    expect(first.status, first.text).toBe(200);
    const [name] = await files();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(join(root, "documents", name));
    const sheet = workbook.getWorksheet(1);
    expect(["J9", "M16", "M17", "M18", "M21"].map((cell) => sheet?.getCell(cell).value)).toEqual([
        projectName, 0.1, 0.2, 1000, 1000.3,
    ]);
    expect(sheet?.getCell("M21").numFmt).toContain("#,##0.00");
    expect(sheet?.getCell("M21").type).toBe(ExcelJS.ValueType.Number);
    expect(sheet?.getCell("Z21").value).toEqual({
        formula: "BAHTTEXT(M21)", result: "หนึ่งพันบาทสามสิบสตางค์",
    });
    const before = await state();
    expect(before).toMatchObject({ stored: 1, completed: 1 });
    expect(before.projects).toHaveLength(1);
    const replay = await generate("summary", fields, key);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    expect(JSON.parse(replay.text)).toEqual(JSON.parse(first.text));
    expect(await state()).toEqual(before);
});

it.each(["350000", "300000.01", "-300000", "3e5", "300,00"])("rejects total %s without side effects", async (sum) => {
    const result = await expectRejectedWithoutChange(400, () =>
        generate("summary", { projectName: "ใหม่", programId: String(programId), sum }),
    );
    expect(result.text).toContain("รวม");
});

it("still replays a request completed before the stricter amount rules", async () => {
    const fields = { projectName: "เก่า", programId: String(programId), sum: "1" };
    const idempotencyKey = randomUUID();
    const repeated: [string, string][] = [["sum", "300000"]];
    const original = form("summary", fields);
    for (const [name, value] of repeated) original.append(name, value);
    await prisma.documentIdempotency.create({
        data: {
            userId: owner, documentType: "summary", idempotencyKey, status: "completed", responseStatus: 200,
            requestHash: await createDocumentRequestHash(original),
            responseBody: { success: true, fileId: "77" },
        },
    });
    const result = await expectRejectedWithoutChange(200, () => generate("summary", fields, idempotencyKey, repeated));
    expect(JSON.parse(result.text)).toEqual({ success: true, fileId: "77" });
});

it.each([
    ["summary", "sum", "350000"], ["summary", "projectOwner", "อื่น"], ["tor", "projectName", "อื่น"],
    ["tor", "activities", "[ ]"], ["approval", "attachmentFileIds", "[ ]"], ["contract", "cost", "2"], ["formproject", "goal", "อื่น"],
] as const)("rejects conflicting %s values for %s", async (type, field, value) => {
    const fields = { projectName: "ใหม่", programId: String(programId) };
    const result = await expectRejectedWithoutChange(400, () => generate(type, fields, randomUUID(), [[field, value]]));
    expect(result.text).toContain("ซ้ำและไม่ตรงกัน");
});

it("accepts identical repeats and repeated contract numbers", async () => {
    const fields = { projectName: "ใหม่", programId: String(programId) };
    expect((await generate("summary", fields, randomUUID(), [["sec1", "100,000"]])).status).toBe(200);
    expect((await generate("contract", fields, randomUUID(), [["contractnumber", "DMR"]])).status).toBe(200);
    expect((await state()).contracts).toEqual([{ currentNumber: 2 }]);
});

it.each(TYPES)("enforces the selected project identity for %s", async (type) => {
    const { id } = await project("โครงการเอ");
    const projectId = String(id);
    const projectName = "โครงการเอ";
    const other = String(await program());
    for (const [status, fields] of [
        [409, { projectId, projectName: "โครงการบี" }],
        [409, { projectId, projectName, programId: other }],
        [400, { projectId, projectName, programId: "abc" }],
        [400, { projectId, projectName, programId: "1e1" }],
        [400, { projectId: "9999999999", projectName }],
        [409, { projectName, programId: other }],
        [400, { projectName: "ใหม่" }],
    ] as const) {
        await expectRejectedWithoutChange(status, () => generate(type, fields));
    }
    const accepted: Fields[] = [
        { projectId, projectName },
        { projectId, projectName: ` ${projectName} `, programId: String(programId) },
        { projectName, programId: String(programId) },
    ];
    for (const fields of accepted) {
        const result = await generate(type, fields);
        expect(result.status, result.text).toBe(200);
        expect(JSON.parse(result.text).project).toMatchObject({ id: projectId, name: projectName });
    }
    expect((await state()).projects).toHaveLength(1);
});

it("accepts the approval form, whose project name field mirrors the file name", async () => {
    const { id } = await project("โครงการเอ");
    const result = await generate("approval", { projectId: String(id), projectName: "หนังสือ", fileName: "หนังสือ" });
    expect(result.status, result.text).toBe(200);
});

it("allows co-owners, refuses strangers and never guesses between shared names", async () => {
    const member = await user();
    const { id } = await project("ชื่อร่วม");
    await share(id, member);
    session.userId = member;
    await expectRejectedWithoutChange(409, () => generate("summary", { projectName: "ชื่อร่วม", programId: String(programId) }));
    const fields = { projectId: String(id), projectName: "ชื่อร่วม" };
    expect((await generate("summary", fields)).status).toBe(200);
    session.userId = await user();
    await expectRejectedWithoutChange(400, () => generate("summary", fields));
});

it("restores only an archived project of the same program and refuses unassigned ones", async () => {
    const deletedAt = new Date("2026-01-01T00:00:00Z");
    const { id } = await project("เก็บถาวร", { deletedAt });
    await project("ไม่มีโครงการหลัก", { deletedAt, programId: null });
    const projectName = "เก็บถาวร";
    await expectRejectedWithoutChange(400, () => generate("summary", { projectId: String(id), projectName }));
    await expectRejectedWithoutChange(409, async () => generate("summary", { projectName, programId: String(await program()) }));
    await expectRejectedWithoutChange(400, () => generate("summary", { projectName: "ไม่มีโครงการหลัก", programId: String(programId) }));
    expect((await generate("summary", { projectName, programId: String(programId) })).status).toBe(200);
    expect(await prisma.project.findUniqueOrThrow({ where: { id } })).toMatchObject({ deletedAt: null, programId });
});

it("does not merge Thai names that only the database collation considers equal", async () => {
    await project("โครงการป่า");
    expect(await prisma.project.count({ where: { userId: owner, name: "โครงการป้า" } })).toBe(1);
    await expectRejectedWithoutChange(409, () => generate("tor", { projectName: "โครงการป้า", programId: String(programId) }));
});

it("requires an active program for new projects but keeps existing projects usable", async () => {
    const inactive = await program(false);
    await expectRejectedWithoutChange(400, () => generate("summary", { projectName: "ใหม่", programId: String(inactive) }));
    const { id } = await project("เดิม", { programId: inactive });
    expect((await generate("summary", { projectId: String(id), projectName: "เดิม" })).status).toBe(200);
});

const failures: Record<string, () => void | Promise<unknown>> = {
    workbook: () => { vi.spyOn(workbookWriter, "writeBuffer").mockRejectedValue(new Error("WRITE_FAILED")); },
    completion: () => beforePersistence(() => prisma.documentIdempotency.updateMany({ where: { userId: owner }, data: { leaseToken: "stolen" } })),
};
it.each(Object.keys(failures).flatMap((kind) => ["new", "archived", "existing"].map((origin) => [kind, origin])))(
    "leaves nothing behind when %s fails for a %s project",
    async (kind, origin) => {
        if (origin !== "new") await project("เป้าหมาย", origin === "archived" ? { deletedAt: new Date("2026-01-01T00:00:00Z") } : {});
        await failures[kind]();
        await expectRejectedWithoutChange(500, () => generate("summary", { projectName: "เป้าหมาย", programId: String(programId) }));
    },
);

it.each(["rename", "program", "archive", "revoke"])("rejects a stale document after a concurrent %s", async (kind) => {
    const { id } = await project("เดิม");
    const member = await user();
    await share(id, member);
    session.userId = member;
    const other = await program();
    const where = { id };
    const changes: Record<string, () => Promise<unknown>> = {
        rename: () => prisma.project.update({ where, data: { name: "เปลี่ยนแล้ว" } }),
        program: () => prisma.project.update({ where, data: { programId: other } }),
        archive: () => prisma.project.update({ where, data: { deletedAt: new Date() } }),
        revoke: () => prisma.projectCoOwner.deleteMany({ where: { projectId: id } }),
    };
    beforePersistence(changes[kind]);
    const result = await generate("summary", { projectId: String(id), projectName: "เดิม" });
    expect(result.status, result.text).toBe(409);
    expect(await state()).toMatchObject({ stored: 0, completed: 0, files: [], account: [{ storageUsedBytes: big("0") }, { storageUsedBytes: big("0") }] });
});

it("creates one project for concurrent requests", async () => {
    const fields = { projectName: "พร้อมกัน", programId: String(programId) };
    const results = await Promise.all([
        generate("summary", fields), generate("contract", fields), generate("tor", fields),
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(await state()).toMatchObject({ projects: [{ name: "พร้อมกัน", deletedAt: null }], contracts: [{ currentNumber: 2 }] });
});

it("keeps a project that another request adopted when the first request fails", async () => {
    const fields = { projectName: "รับช่วง", programId: String(programId) };
    let adopted = 0;
    beforePersistence(async () => {
        vi.mocked(workbookWriter.writeBuffer).mockImplementation(writeBuffer);
        adopted = (await generate("tor", fields)).status;
        await prisma.documentIdempotency.updateMany({ where: { userId: owner, documentType: "summary" }, data: { leaseToken: "stolen" } });
    });
    expect((await generate("summary", fields)).status).toBe(500);
    expect(adopted).toBe(200);
    expect(await state()).toMatchObject({ projects: [{ name: "รับช่วง", deletedAt: null }], stored: 1, completed: 1 });
    expect(await files()).toHaveLength(1);
});

it("lets only one program win a concurrent race for the same new name", async () => {
    const other = await program();
    const results = await Promise.all(
        [programId, other].map((id) => generate("summary", { projectName: "ชิงกัน", programId: String(id) })),
    );
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await state()).toMatchObject({ projects: [{ name: "ชิงกัน" }], stored: 1, completed: 1 });
});

it("keeps committed data when the commit outcome is unknown, then replays it", async () => {
    const run = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(async (operation: Parameters<typeof run>[0]) => {
        await run(operation);
        throw new Error("CONNECTION_LOST");
    });
    const key = randomUUID();
    const fields = { projectName: "ไม่ทราบผล", programId: String(programId) };
    expect((await generate("summary", fields, key)).status).toBe(503);
    const before = await state();
    expect(before).toMatchObject({ projects: [{ name: "ไม่ทราบผล" }], stored: 1, completed: 1 });
    expect(before.files).toHaveLength(1);
    expect((await generate("summary", fields, key)).headers.get("Idempotent-Replayed")).toBe("true");
    expect(await state()).toEqual(before);
});

/** Commits the next transaction, then reports a lost connection to the caller. */
function loseCommitResponse(): void {
    const run = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce(async (operation: Parameters<typeof run>[0]) => {
        await run(operation);
        throw new Error("CONNECTION_LOST");
    });
}
const outcome = (result: { headers: Headers }): string | null => result.headers.get("Idempotency-Outcome");
/** Contract numbers printed in the stored documents, not only the counter. */
async function printedNumbers(): Promise<string[]> {
    const names = await files();
    const texts = await Promise.all(names.map(async (name) =>
        new PizZip(await readFile(join(root, "documents", name))).file("word/document.xml")?.asText() ?? ""));
    return texts.map((text) => /ABS \d+\/\d{4}/.exec(text)?.[0] ?? "missing").sort();
}
const contractFields = () => ({ projectName: "สัญญา", programId: String(programId) });

it.each(TYPES)("replays a committed %s document whose response was lost", async (type) => {
    const key = randomUUID();
    const fields = { projectName: "ผลหาย", programId: String(programId) };
    loseCommitResponse();
    const lost = await generate(type, fields, key);
    expect([lost.status, outcome(lost)]).toEqual([503, "STORAGE_COMMIT_UNKNOWN"]);
    const before = await state();
    expect(before).toMatchObject({ stored: 1, completed: 1 });

    const replay = await generate(type, fields, key);
    expect(replay.headers.get("Idempotent-Replayed")).toBe("true");
    const { id } = await prisma.userFile.findFirstOrThrow({ where: { userId: owner } });
    expect(JSON.parse(replay.text)).toMatchObject({ success: true, fileId: String(id) });
    const changed = await generate(type, { ...fields, fileName: "อื่น" }, key);
    expect([changed.status, outcome(changed)]).toEqual([409, "IDEMPOTENCY_PAYLOAD_MISMATCH"]);
    expect(await state()).toEqual(before);
});

it.each(TYPES)("never moves a lost %s to another account of the same project", async (type) => {
    const { id } = await project("โครงการร่วม");
    const member = await user();
    await share(id, member);
    const key = randomUUID();
    const fields = { projectId: String(id), projectName: "โครงการร่วม" };
    const send = (expected: string, extra: Fields = {}) =>
        generate(type, { ...fields, ...extra }, key, [], { "x-expected-user-id": expected });
    loseCommitResponse();
    expect((await send(String(owner))).status).toBe(503);

    session.userId = member;
    const refused = await expectRejectedWithoutChange(403, () => send(String(owner)));
    expect(outcome(refused)).toBe("OPERATION_ACCOUNT_MISMATCH");
    expect(JSON.parse(refused.text)).toMatchObject({ code: "OPERATION_ACCOUNT_MISMATCH" });
    await expectRejectedWithoutChange(403, () => send(String(member), { userId: String(owner) }));
    await expectRejectedWithoutChange(403, () => generate(type, { ...fields, userId: String(member) }, key, [["userId", String(owner)]]));
    await expectRejectedWithoutChange(400, () => send(`${member}.5`));
    expect(await prisma.documentIdempotency.count({ where: { userId: member } })).toBe(0);

    session.userId = owner;
    expect((await send(String(owner))).headers.get("Idempotent-Replayed")).toBe("true");
    session.userId = member;
    expect((await generate(type, fields, randomUUID(), [], { "x-expected-user-id": String(member) })).status).toBe(200);
});

it("gives independent contracts with identical content their own numbers", async () => {
    const year = getCurrentBuddhistYear();
    const results = await Promise.all([generate("contract", contractFields()), generate("contract", contractFields())]);
    expect(results.map(({ status }) => status)).toEqual([200, 200]);
    expect(await printedNumbers()).toEqual([`ABS 01/${year}`, `ABS 02/${year}`]);
    expect(await state()).toMatchObject({ contracts: [{ currentNumber: 3 }], stored: 2, completed: 2 });
});

it("allocates one number while requests with the same key overlap", async () => {
    const { id } = await project("สัญญา");
    const fields = { projectId: String(id), projectName: "สัญญา" };
    const key = randomUUID();
    const running: ReturnType<typeof generate>[] = [];
    await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM Project WHERE id = ${id} FOR UPDATE`;
        running.push(generate("contract", fields, key));
        await waitForStatement("Project", "FOR UPDATE");
        // The key check waits here for the owner row that the first request locked.
        running.push(generate("contract", fields, key));
        await waitForStatement("INSERT", "document_idempotency");
    }, { timeout: 15_000 });
    const [first, second] = await Promise.all(running);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect([first, second].map(({ headers }) => headers.get("Idempotent-Replayed"))).toEqual([null, "true"]);
    expect(JSON.parse(second.text)).toEqual(JSON.parse(first.text));
    expect(await printedNumbers()).toEqual([`ABS 01/${getCurrentBuddhistYear()}`]);
    expect(await state()).toMatchObject({ contracts: [{ currentNumber: 2 }], stored: 1, completed: 1 });
});

it("refuses a retry while the original request still renders", async () => {
    const key = randomUUID();
    const fields = { projectName: "กำลังทำ", programId: String(programId) };
    beforePersistence(async () => {
        const retry = await generate("summary", fields, key);
        expect([retry.status, outcome(retry)]).toEqual([409, "IDEMPOTENCY_IN_PROGRESS"]);
    });
    expect((await generate("summary", fields, key)).status).toBe(200);
    expect(await state()).toMatchObject({ stored: 1, completed: 1 });
});

it.each([
    ["before the file record", "userFile.create", false],
    ["after the file record", "userFile.create", true],
    ["during completion", "documentIdempotency.updateMany", false],
] as const)("returns the contract number when persistence fails %s", async (_name, call, runFirst) => {
    injectFaults({
        [call]: async (run, args) => {
            if (runFirst) await run(args);
            throw new Error("INJECTED");
        },
    });
    const key = randomUUID();
    const failed = await expectRejectedWithoutChange(500, () => generate("contract", contractFields(), key));
    expect(outcome(failed)).toBe("IDEMPOTENCY_FAILED");
    vi.mocked(prisma.$transaction).mockRestore();
    const repeated = await expectRejectedWithoutChange(409, () => generate("contract", contractFields(), key));
    expect(outcome(repeated)).toBe("IDEMPOTENCY_FAILED");
    expect((await generate("contract", contractFields())).status).toBe(200);
    expect(await printedNumbers()).toEqual([`ABS 01/${getCurrentBuddhistYear()}`]);
});

it("replays the original contract after the Bangkok year changes", async () => {
    const counts = () => prisma.contractCounter.findMany({
        where: { contractType: "ABS", buddhistYear: { in: [2579, 2580] } },
        orderBy: { buddhistYear: "asc" }, select: { buddhistYear: true, currentNumber: true },
    });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2036-12-31T16:59:59Z") });
    try {
        const key = randomUUID();
        loseCommitResponse();
        expect((await generate("contract", contractFields(), key)).status).toBe(503);
        vi.setSystemTime(new Date("2036-12-31T17:00:01Z"));
        expect((await generate("contract", contractFields(), key)).headers.get("Idempotent-Replayed")).toBe("true");
        expect(await counts()).toEqual([{ buddhistYear: 2579, currentNumber: 2 }]);
        expect((await generate("contract", contractFields())).status).toBe(200);
        expect(await counts()).toEqual([{ buddhistYear: 2579, currentNumber: 2 }, { buddhistYear: 2580, currentNumber: 2 }]);
        expect(await printedNumbers()).toEqual(["ABS 01/2579", "ABS 01/2580"]);
    } finally {
        vi.useRealTimers();
    }
});

it("replays an approval without duplicating attachments or changing historical usage", async () => {
    await prisma.user.update({ where: { id: owner }, data: { storageUsedBytes: 1073741825 } });
    const { id: projectId } = await project("โครงการเอ");
    await mkdir(join(root, "attachments"), { recursive: true });
    const attachmentIds: number[] = [];
    for (const text of ["หนึ่ง", "สอง"]) {
        const name = randomUUID();
        await writeFile(join(root, "attachments", name), text);
        const file = await prisma.userFile.create({
            data: { userId: owner, projectId, fileSize: big("15"), originalFileName: "ชื่อเดียวกัน.pdf", fileExtension: "pdf", storagePath: `storage/attachments/${name}` },
        });
        attachmentIds.push(file.id);
    }
    const fields = {
        projectId: String(projectId), projectName: "โครงการเอ",
        attachments: JSON.stringify(["หนึ่ง", "สอง"]), attachmentFileIds: JSON.stringify(attachmentIds),
    };
    const copies = async () => [
        await prisma.attachmentFile.count({ where: { userFile: { userId: owner } } }),
        (await readdir(join(root, "attachments"))).length,
    ];
    const key = randomUUID();
    loseCommitResponse();
    expect((await generate("approval", fields, key)).status).toBe(503);
    const before = [await state(), await copies()];
    expect(before[1]).toEqual([2, 4]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner } })).storageUsedBytes).toBe(big("1073741825"));
    expect((await generate("approval", fields, key)).headers.get("Idempotent-Replayed")).toBe("true");
    expect([await state(), await copies()]).toEqual(before);
    expect(await prisma.userFile.count({ where: { id: { in: attachmentIds }, deletionStatus: "active" } })).toBe(2);

    await prisma.userFile.update({ where: { id: attachmentIds[1] }, data: { deletionStatus: "deleted" } });
    const missing = await generate("approval", fields);
    expect([missing.status, outcome(missing), JSON.parse(missing.text).code]).toEqual([403, "IDEMPOTENCY_FAILED", "ATTACHMENT_UNAVAILABLE"]);
});
