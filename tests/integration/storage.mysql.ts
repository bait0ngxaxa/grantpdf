import * as storage from "@/lib/services/fileService/deletionStorage";
import { softDeleteUser } from "@/lib/services/userService/softDelete";
import { stageFile } from "@/lib/server/storage/ownedFile";
import { scheduleFileDeletionRetry } from "@/lib/services/fileService/deletionRetry";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, lstat, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import { REPORT_STATUS, REPORT_TYPES } from "@/lib/shared/constants";
import { markFileDeleted, markFileDeleting, markUserFilesDeleting } from "@/lib/services/fileService/admission";
import { reconcileDeletingFiles } from "@/lib/services/fileService/reconciliation";
import { removeStoredFilePaths } from "@/lib/services/fileService/deletionStorage";
import { purgeDeletedUsers } from "@/lib/services/userService/purge";
import { createUserFileRecord } from "@/lib/document/projectService";
import { createProjectReportWithFile } from "@/lib/services/projectReportService/mutations";
import { lockFileAccess } from "@/lib/services/filePersistence";
import { publishFile } from "@/lib/server/storage/publish";
import { removeDeletedAccounts } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);
const root = await mkdtemp(join(tmpdir(), "grant-integrity-"));
await mkdir(join(root, "documents"));
vi.mock("@/lib/server/storage", () => ({
    get STORAGE_ROOT() { return root; },
    getFullPathFromStoragePath: (raw: string) =>
        resolve(root, raw.replaceAll("\\", "/").replace(/^storage\//, "")),
}));
const ids: number[] = [];
beforeAll(removeDeletedAccounts);
afterEach(async () => {
    await prisma.notificationEvent.deleteMany({ where: { actorUserId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids.splice(0) } } });
});
afterAll(async () => {
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
});

async function user(balance = 0) {
    const { id } = await prisma.user.create({ data: {
        name: "fixture", email: randomUUID() + "@example.invalid", password: "disabled",
        storageUsedBytes: BigInt(balance),
    } });
    ids.push(id);
    return id;
}

async function project(userId: number) {
    const row = await prisma.project.create({ data: { userId, name: randomUUID(), allowCoOwners: true } });
    return row.id;
}

async function content(size: number) {
    const storagePath = "documents/" + randomUUID();
    await writeFile(join(root, storagePath), Buffer.alloc(size, 37));
    return storagePath;
}

async function file(userId: number, projectId: number | null, size: number, storagePath: string) {
    return prisma.userFile.create({ data: {
        userId, projectId, storagePath, originalFileName: "fixture.pdf", fileExtension: "pdf", fileSize: BigInt(size),
    } });
}

function attach(userFileId: number, filePath: string, fileSize: number) {
    return prisma.attachmentFile.create({ data: {
        userFileId, filePath, fileSize, fileName: "fixture.pdf", mimeType: "application/pdf",
    } });
}

const now = new Date("2026-01-01T00:00:00Z");
function expire(id: number) {
    return prisma.user.update({ where: { id }, data: { status: "deleted", deletedAt: now, purgeAfter: now } });
}

async function balance(id: number) {
    return (await prisma.user.findUniqueOrThrow({ where: { id } })).storageUsedBytes;
}

it("protects legacy mixed references before and after a new upload, purge and retry", async () => {
    const userId = await user();
    const projectId = await project(userId);
    const sizes = [20681, 169609, 1024, 30810];
    const paths = await Promise.all(sizes.map(content));
    const [a, b, c] = await Promise.all(paths.slice(0, 3).map(p => file(userId, projectId, 0, p)));
    await attach(c.id, "storage/" + paths[0], sizes[0]);
    await attach(c.id, paths[1].replace("/", "\\"), sizes[1]);
    const upload = (storagePath: string, fileSize: number) => createUserFileRecord({
        userId, projectId, storagePath, fileSize, originalFileName: "new.pdf", extension: "pdf",
    });
    await upload(paths[3], sizes[3]);
    async function intact(expected: number, state = "active") {
        expect(await balance(userId)).toBe(BigInt(expected));
        expect(await prisma.userFile.count({ where: { userId, deletionStatus: state } })).toBe(paths.length);
        expect(await prisma.attachmentFile.count({ where: { userFileId: c.id } })).toBe(2);
        for (const [i, p] of paths.entries()) {
            expect((await readFile(join(root, p))).equals(Buffer.alloc(sizes[i], 37))).toBe(true);
        }
    }
    for (const f of [a, b, c]) {
        await expect(markFileDeleting(f.id, userId)).rejects.toThrow(f === c ? "AMBIGUOUS_FILE_SIZE" : "FILE_SHARED_REFERENCE");
        await intact(0);
    }
    sizes.push(200000);
    paths.push(await content(200000));
    await upload(paths[4], 200000);
    await expect(markFileDeleting(c.id, userId)).rejects.toThrow("AMBIGUOUS_FILE_SIZE");
    await intact(0);
    await expire(userId);
    await expect(markUserFilesDeleting(userId, now)).rejects.toThrow();
    await intact(0);
    await prisma.userFile.updateMany({ where: { userId }, data: { deletionStatus: "deleting" } });
    const options = { userId, staleAfterMs: 0, now: new Date("2030-01-01") };
    expect(await reconcileDeletingFiles(options)).toEqual({ scanned: 5, completed: 0, failed: 5 });
    await intact(0, "deleting");
    expect((await reconcileDeletingFiles(options)).scanned).toBe(0);
});

it.each(Object.values(REPORT_STATUS))("preserves both report links and status %s", async status => {
    const userId = await user(9);
    const projectId = await project(userId);
    const f = await file(userId, projectId, 9, await content(9));
    const data = { projectId, userId, status, reportType: REPORT_TYPES.PROGRESS, fileId: f.id };
    await prisma.projectReport.createMany({ data: [data, data] });
    await expect(markFileDeleting(f.id, userId)).rejects.toThrow("FILE_REFERENCED_BY_REPORT");
    expect(await prisma.projectReport.count({ where: data })).toBe(2);
    expect(await readFile(join(root, f.storagePath))).toEqual(Buffer.alloc(9, 37));
    expect(await balance(userId)).toBe(BigInt(9));
});

it.each(["file", "report", "deleted", "owner", "member"])("blocks historical purge via %s and purges independent account", async kind => {
    const owner = await user();
    const member = await user();
    const projectId = await project(owner);
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: member } });
    if (kind !== "member") await prisma.projectCoOwner.deleteMany({ where: { projectId } });
    const f = await file(kind === "report" || kind === "member" ? owner : member, projectId, 0, await content(8));
    if (kind === "deleted" || kind === "report" || kind === "owner") {
        await prisma.projectReport.create({ data: {
            userId: kind === "deleted" ? owner : member, projectId, fileId: f.id, reportType: REPORT_TYPES.FINAL,
        } });
    }
    if (kind === "deleted") await prisma.userFile.update({ where: { id: f.id }, data: { deletionStatus: "deleted" } });
    await prisma.project.update({ where: { id: projectId }, data: { allowCoOwners: false, deletedAt: now } });
    const blocked = kind === "owner" ? owner : member;
    await expire(blocked);
    const independent = await user();
    await expire(independent);
    const result = await purgeDeletedUsers({ now });
    expect(result.blockedBySharedProjects).toBeGreaterThanOrEqual(1);
    expect(await prisma.user.findUnique({ where: { id: independent } })).toBeNull();
    expect(await balance(blocked)).toBe(BigInt(0));
    expect(await prisma.userFile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({
        deletionStatus: kind === "deleted" ? "deleted" : "active",
    });
    expect(await readFile(join(root, f.storagePath))).toEqual(Buffer.alloc(8, 37));
    if (["deleted", "report", "owner"].includes(kind)) {
        expect(await prisma.projectReport.count({ where: { fileId: f.id } })).toBe(1);
    }
});

// Start every contender behind an already-held InnoDB row lock.
async function contend<T>(id: number, operations: (() => Promise<T>)[]) {
    const contenders: Promise<T>[] = [];
    await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
        for (const start of operations) contenders.push(start());
    });
    return Promise.allSettled(contenders);
}

it("serializes duplicate admission and resumes after partial unlink exactly once", async () => {
    const userId = await user(11);
    const f = await file(userId, null, 7, await content(7));
    const attachment = await content(4);
    await attach(f.id, attachment, 4);
    const admit = () => markFileDeleting(f.id, userId);
    const results = await contend(userId, [admit, admit]);
    expect(results.filter(r => r.status === "fulfilled" && r.value)).toHaveLength(1);
    await unlink(join(root, f.storagePath));
    const temporary = await content(1);
    const path = join(root, temporary);
    const { dev, ino } = await lstat(path, { bigint: true });
    await expect(publishFile({ path, dev, ino }, join(root, f.storagePath))).rejects.toThrow("STORAGE_PATH_RESERVED");
    const retry = () => reconcileDeletingFiles({ userId, staleAfterMs: 0, now: new Date("2030-01-01") });
    const workers = await contend(userId, [retry, retry]);
    expect(workers.map(r => r.status === "fulfilled" && r.value.completed).sort()).toEqual([0, 1]);
    expect(await balance(userId)).toBe(BigInt(11));
    expect(await markFileDeleted(f.id, userId)).toBe(false);
    expect(await admit()).toBeNull();
    await expect(readFile(join(root, attachment))).rejects.toMatchObject({ code: "ENOENT" });
});

it("admits independent files concurrently despite legacy drift", async () => {
    const id = await user(100);
    const files = await Promise.all([60, 60].map(async n => file(id, null, n, await content(n))));
    const results = await contend(id, files.map(f => () => markFileDeleting(f.id, id)));
    for (const r of results) expect(r).toMatchObject({ status: "fulfilled", value: { deletionStatus: "active" } });
    expect(await balance(id)).toBe(BigInt(100));
    expect(await prisma.userFile.count({ where: { userId: id, deletionStatus: "deleting" } })).toBe(2);
    for (const f of files) expect(await readFile(join(root, f.storagePath))).toHaveLength(60);
});

it("allows independent deletion and survives competing API and worker finalization", async () => {
    const id = await user(8);
    const legacy = await file(id, null, 0, await content(3));
    const f = await file(id, null, 8, await content(8));
    expect(await markFileDeleting(f.id, await user())).toBeNull();
    const candidate = await markFileDeleting(f.id, id);
    if (!candidate) throw Error("missing admission");
    await removeStoredFilePaths(candidate);
    const results = await contend(id, [
        () => markFileDeleted(f.id, id),
        async () => (await reconcileDeletingFiles({ userId: id, now: new Date("2030-01-01") })).completed === 1,
    ]);
    expect(results.filter(r => r.status === "fulfilled" && r.value)).toHaveLength(1);
    expect(await balance(id)).toBe(BigInt(8));
    expect(await readFile(join(root, legacy.storagePath))).toHaveLength(3);
    expect(await prisma.userFile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({ deletionStatus: "deleted" });
});

it.each(["missing", "inactive", "soft-delete"])("rejects a %s uploader before file creation", async state => {
    const userId = await user();
    const where = { id: userId };
    if (state === "missing") await prisma.user.delete({ where });
    else if (state === "inactive") await prisma.user.update({ where, data: { status: "inactive" } });
    else await expire(userId);
    await expect(createUserFileRecord({
        userId, projectId: await project(await user()), storagePath: await content(2), fileSize: 2, originalFileName: "test.pdf",
    })).rejects.toMatchObject({ status: 409 });
    expect(await prisma.userFile.count({ where: { userId } })).toBe(0);
});

it.each(["archive", "disable", "remove", "soft-delete", "transfer"])("current reads reject %s despite an older snapshot", async action => {
    const owner = await user();
    const member = await user();
    const projectId = await project(owner);
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: member } });
    const data = { projectId, userId: member, fileSize: 2, fileExtension: "pdf", originalFileName: "test", storagePath: await content(2) };
    await expect(prisma.$transaction(async tx => {
        const isolation = await tx.$queryRaw<{ level: string }[]>`SELECT @@transaction_isolation AS level`;
        expect(isolation[0].level).toBe("REPEATABLE-READ");
        await tx.project.findUniqueOrThrow({ where: { id: projectId } });
        if (action === "soft-delete") await expire(member);
        else if (action === "transfer") {
            await prisma.project.update({ where: { id: projectId }, data: { userId: await user() } });
            await prisma.projectCoOwner.deleteMany({ where: { projectId } });
        }
        else if (action === "remove") await prisma.projectCoOwner.deleteMany({ where: { projectId } });
        else await prisma.project.update({ where: { id: projectId }, data: action === "archive" ? { deletedAt: now } : { allowCoOwners: false } });
        await createUserFileRecord({ ...data, transaction: tx });
    })).rejects.toMatchObject({ status: 409 });
    await expect(createProjectReportWithFile({ ...data, reportType: REPORT_TYPES.PROGRESS })).rejects.toMatchObject({ status: 409 });
    expect(await balance(member)).toBe(BigInt(0));
    expect(await prisma.userFile.count({ where: { userId: member } })).toBe(0);
    expect(await prisma.projectReport.count({ where: { projectId } })).toBe(0);
});

it("rolls back file and report together on completion failure", async () => {
    const userId = await user();
    const projectId = await project(userId);
    await expect(createProjectReportWithFile({
        projectId, userId, fileSize: 7, fileExtension: "pdf", originalFileName: "fixture.pdf",
        storagePath: await content(7), reportType: REPORT_TYPES.PROGRESS,
        idempotency: { recordId: BigInt(1), leaseToken: randomUUID(), complete: async () => { throw Error("ROLLBACK"); } },
    })).rejects.toThrow("ROLLBACK");
    expect(await balance(userId)).toBe(BigInt(0));
    expect(await prisma.userFile.count({ where: { userId } })).toBe(0);
    expect(await prisma.projectReport.count({ where: { projectId } })).toBe(0);
});

it("holds lifecycle and membership through persistence then blocks contributor purge", async () => {
    const owner = await user();
    const member = await user();
    const projectId = await project(owner);
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: member } });
    await prisma.$transaction(async tx => {
        await lockFileAccess(tx, member, projectId);
        await expect(prisma.$queryRaw`SELECT id FROM User WHERE id = ${member} FOR UPDATE NOWAIT`).rejects.toThrow();
        await createUserFileRecord({ projectId, userId: member, storagePath: await content(3),
            originalFileName: "contribution", fileSize: 3, transaction: tx });
    });
    await expect(prisma.$queryRaw`SELECT id FROM User WHERE id = ${member} FOR UPDATE NOWAIT`).resolves.toEqual([{ id: member }]);
    await expire(member);
    await prisma.projectCoOwner.deleteMany({ where: { projectId } });
    await expect(markUserFilesDeleting(member, now)).rejects.toThrow("PURGE_RELATIONSHIP_OR_STATE");
    expect(await balance(member)).toBe(BigInt(0));
});

it.each(["primary", "attachment", "repeated"])("blocks %s aliases before the first unlink", async kind => {
    const owner = await user(6);
    const other = await user(3);
    const primary = await content(3);
    const shared = await content(3);
    const candidate = await file(owner, await project(owner), 3, primary);
    await attach(candidate.id, shared, 3);
    const alias = "storage/" + shared.replace("/", "/./");
    if (kind === "repeated") await attach(candidate.id, alias, 3);
    else {
        const foreign = await file(other, await project(other), 3, kind === "primary" ? alias : await content(3));
        if (kind === "attachment") await attach(foreign.id, alias, 3);
    }
    await expect(markFileDeleting(candidate.id, owner)).rejects.toThrow("FILE_SHARED_REFERENCE");
    expect(await balance(owner)).toBe(BigInt(6));
    expect(await readFile(join(root, primary))).toHaveLength(3);
    expect(await readFile(join(root, shared))).toHaveLength(3);
});

it("commits a concurrent report with a distinct file while the earlier file is deleting", async () => {
    const userId = await user(7);
    const projectId = await project(userId);
    const old = await file(userId, projectId, 7, await content(7));
    const reportPath = await content(5);
    const candidate = await markFileDeleting(old.id, userId);
    if (!candidate) throw Error("admission failed");
    const report = await createProjectReportWithFile({
        userId, projectId, storagePath: reportPath, originalFileName: "progress.pdf",
        fileExtension: "pdf", fileSize: 5, reportType: REPORT_TYPES.PROGRESS,
    });
    await removeStoredFilePaths(candidate);
    expect(await markFileDeleted(old.id, userId)).toBe(true);
    const saved = await prisma.projectReport.findUniqueOrThrow({
        where: { id: Number(report.id) }, include: { file: true },
    });
    expect(saved.file).toMatchObject({ storagePath: reportPath, deletionStatus: "active" });
    expect(await readFile(join(root, reportPath))).toEqual(Buffer.alloc(5, 37));
    expect(await balance(userId)).toBe(BigInt(7));
});

it("purges independent admitted storage after reconciliation", async () => {
    const userId = await user(5);
    const f = await file(userId, null, 5, await content(5));
    await expire(userId);
    expect(await markUserFilesDeleting(userId, now)).toBe(1);
    expect((await reconcileDeletingFiles({ userId, now: new Date("2030-01-01") })).completed).toBe(1);
    await purgeDeletedUsers({ now });
    expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
    await expect(readFile(join(root, f.storagePath))).rejects.toMatchObject({ code: "ENOENT" });
});

const waiting = new Date("2031-02-02T00:00:00Z");
const due = new Date("2031-03-03T00:00:00Z");

async function retained(partial: boolean) {
    const userId = await user(9);
    const f = await file(userId, null, 6, await content(6));
    const extra = await content(3);
    await attach(f.id, extra, 3);
    expect(await markFileDeleting(f.id, userId)).toBeTruthy();
    if (partial) {
        await unlink(join(root, f.storagePath));
        expect(await scheduleFileDeletionRetry(f.id, userId, Error("IO"), now)).toBe(true);
    }
    await prisma.userFile.update({ where: { id: f.id }, data: { updated_at: now } });
    await prisma.user.update({ where: { id: userId }, data: {
        status: "deleted", deletedAt: new Date("2031-02-01Z"), purgeAfter: due,
    } });
    const row = () => prisma.userFile.findUniqueOrThrow({ where: { id: f.id } });
    expect((await row()).deletionLastError).toBe(partial ? "V1:RETRY" : "V1:ADMITTED");
    const run = (time: Date) => reconcileDeletingFiles({ userId, now: time });
    expect(await run(waiting)).toEqual({ scanned: 1, failed: 0, completed: 0 });
    expect((await run(waiting)).scanned).toBe(0);
    expect((await run(new Date(due.getTime() - 1))).scanned).toBe(0);
    expect(await row()).toMatchObject({ deletionStatus: "deleting", deletionAttempts: partial ? 1 : 0,
        deletionLastError: "V1:RETENTION", deletionNextAttemptAt: due });
    expect(await balance(userId)).toBe(BigInt(9));
    expect(await readFile(join(root, extra))).toEqual(Buffer.alloc(3, 37));
    if (!partial) expect(await readFile(join(root, f.storagePath))).toEqual(Buffer.alloc(6, 37));
    return { userId, f, extra, run, row };
}

it.each([false, true])("resumes retained work with partial unlink=%s exactly once", async partial => {
    const { userId, f, extra, row, run } = await retained(partial);
    const independent = await user();
    await expire(independent);
    await purgeDeletedUsers({ now: waiting });
    expect(await prisma.user.findUnique({ where: { id: independent } })).toBeNull();
    expect(await balance(userId)).toBe(BigInt(9));
    expect((await run(due)).completed).toBe(1);
    expect((await row()).deletionStatus).toBe("deleted");
    expect(await balance(userId)).toBe(BigInt(9));
    expect(await markFileDeleted(f.id, userId, due)).toBe(false);
    for (const p of [extra, f.storagePath]) await expect(readFile(join(root, p))).rejects.toMatchObject({ code: "ENOENT" });
    await purgeDeletedUsers({ now: due });
    expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
});

it("checks newly protected relationships at retention expiry", async () => {
    const { userId, f, row, run } = await retained(false);
    const projectId = await project(await user());
    await prisma.userFile.update({ where: { id: f.id }, data: { projectId } });
    expect((await run(due)).failed).toBe(1);
    await purgeDeletedUsers({ now: due });
    expect((await row()).deletionLastError).toBe("REVIEW:USER_STATE_OR_RELATIONSHIP");
    expect((await run(due)).scanned).toBe(0);
    expect(await balance(userId)).toBe(BigInt(9));
    expect(await readFile(join(root, f.storagePath))).toEqual(Buffer.alloc(6, 37));
});

it("serializes purge and recovery at the retention deadline", async () => {
    const { userId, f, run } = await retained(false);
    const results = await contend(userId, [
        async () => { await run(due); },
        async () => { await purgeDeletedUsers({ now: due }); },
    ]);
    expect(results.every(r => r.status === "fulfilled")).toBe(true);
    await purgeDeletedUsers({ now: due });
    expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
    await expect(readFile(join(root, f.storagePath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("a late retry cannot overwrite a completed deletion", async () => {
    const { userId, f, extra, row } = await retained(true);
    await unlink(join(root, extra));
    const results = await contend(userId, [
        () => markFileDeleted(f.id, userId, due),
        () => scheduleFileDeletionRetry(f.id, userId, Error("IO"), due),
    ]);
    expect(results.every(r => r.status === "fulfilled")).toBe(true);
    await reconcileDeletingFiles({ userId, now: new Date(due.getTime() + 3600000) });
    expect(await row()).toMatchObject({ deletionStatus: "deleted", deletionLastError: null, deletionNextAttemptAt: null });
    expect(await balance(userId)).toBe(BigInt(9));
});

it("publishes and deletes a real single-link document", async () => {
    const userId = await user();
    const projectId = await project(userId);
    const storagePath = "documents/" + randomUUID();
    const temp = await stageFile(join(root, randomUUID()), 5, handle => handle.writeFile("hello"));
    const published = await publishFile(temp, join(root, storagePath));
    expect((await lstat(published.path)).nlink).toBe(1);
    const { id } = await createUserFileRecord({
        userId, projectId, storagePath, fileSize: 5, originalFileName: "fixture",
    });
    expect(await balance(userId)).toBe(BigInt(0));
    const admitted = await markFileDeleting(id, userId);
    if (!admitted) throw Error("admission failed");
    await removeStoredFilePaths(admitted);
    expect(await markFileDeleted(id, userId)).toBe(true);
    expect(await balance(userId)).toBe(BigInt(0));
    await expect(readFile(published.path)).rejects.toMatchObject({ code: "ENOENT" });
});

const selected = new Date("2030-01-01T00:00:00.000Z");
const concurrentDelete = new Date("2030-01-01T00:00:00.001Z");
const deadline = new Date("2030-01-31T00:00:00.001Z");

async function admittedCandidate(age: number) {
    const userId = await user(6);
    const f = await file(userId, null, 6, await content(6));
    expect(await markFileDeleting(f.id, userId)).toBeTruthy();
    await prisma.userFile.update({ where: { id: f.id }, data: {
        updated_at: new Date(Date.UTC(2000, 0, 1) - age),
    } });
    return f;
}

it.each(["lock", "earlier candidate", "after unlink"])("recovers concurrent soft deletion during %s", async phase => {
    const first = phase === "earlier candidate" ? await admittedCandidate(900000) : null;
    const f = await admittedCandidate(600000);
    const { userId, id } = f;
    const row = () => prisma.userFile.findUniqueOrThrow({ where: { id } });
    let current = selected;
    const clock = vi.fn(() => current);
    const run = () => reconcileDeletingFiles({ userId: first ? undefined : userId, limit: 2, now: selected, clock });
    const remove = storage.removeStoredFilePaths;
    const spy = vi.spyOn(storage, "removeStoredFilePaths");
    try {
        if (phase === "lock") {
            const { worker } = await prisma.$transaction(async tx => {
                await tx.$queryRaw`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
                const worker = run();
                // PROCESSLIST exposes our own sessions. Wait for the other connection's locking read.
                await vi.waitFor(async () => {
                    const rows = await tx.$queryRaw<{ waiting: bigint }[]>`
                        SELECT COUNT(*) AS waiting FROM information_schema.PROCESSLIST
                        WHERE ID <> CONNECTION_ID() AND INFO LIKE '%FROM User WHERE id%FOR UPDATE%'`;
                    expect(Number(rows[0].waiting)).toBeGreaterThan(0);
                }, { timeout: 2500 });
                expect(clock).not.toHaveBeenCalled();
                current = concurrentDelete;
                vi.setSystemTime(current);
                await softDeleteUser(tx, userId, null);
                return { worker };
            });
            expect(await worker).toEqual({ scanned: 1, completed: 0, failed: 0 });
            expect(spy).not.toHaveBeenCalled();
        } else {
            spy.mockImplementationOnce(async candidate => {
                await remove(candidate);
                current = concurrentDelete;
                vi.setSystemTime(current);
                await prisma.$transaction(tx => softDeleteUser(tx, userId, null));
            });
            expect(await run()).toEqual({ scanned: first ? 2 : 1, completed: first ? 1 : 0, failed: 0 });
            expect(spy).toHaveBeenCalledOnce();
            if (first) {
                expect(await balance(first.userId)).toBe(BigInt(6));
                await expect(readFile(join(root, first.storagePath))).rejects.toMatchObject({ code: "ENOENT" });
            }
        }
        expect(clock).toHaveReturnedWith(concurrentDelete);
    } finally {
        spy.mockRestore();
        vi.useRealTimers();
    }
    expect(await prisma.user.findUniqueOrThrow({ where: { id: userId } })).toMatchObject({
        status: "deleted", deletedAt: concurrentDelete, purgeAfter: deadline,
    });
    expect(await scheduleFileDeletionRetry(id, userId, Error("late"), selected)).toBe(false);
    const resume = (time: Date) => reconcileDeletingFiles({ userId, now: time });
    expect((await resume(new Date(deadline.getTime() - 1))).scanned).toBe(0);
    expect(await row()).toMatchObject({
        deletionStatus: "deleting", deletionLastError: "V1:RETENTION",
        deletionAttempts: 0, deletionNextAttemptAt: deadline,
    });
    expect(await balance(userId)).toBe(BigInt(6));
    const path = join(root, f.storagePath);
    if (phase === "after unlink") await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(path)).toEqual(Buffer.alloc(6, 37));
    expect((await resume(deadline)).completed).toBe(1);
    expect((await resume(new Date(deadline.getTime() + 1))).scanned).toBe(0);
    expect((await row()).deletionStatus).toBe("deleted");
    expect(await balance(userId)).toBe(BigInt(6));
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await purgeDeletedUsers({ now: deadline })).purged).toBe(1);
    expect(await prisma.user.findUnique({ where: { id: userId } })).toBeNull();
});

it.each([
    ["a newer file", 100, 100, "AMBIGUOUS_FILE_SIZE"],
    ["too little recorded", 30, 0, "AMBIGUOUS_FILE_SIZE"],
    ["totals that happen to match", 70, 0, "AMBIGUOUS_FILE_SIZE"],
])("blocks ambiguous legacy attachments with %s", async (_name, recorded, newer, reason) => {
    const userId = await user(recorded);
    const legacy = await file(userId, null, 0, await content(8));
    const attachment = await content(70);
    await attach(legacy.id, attachment, 70);
    if (newer) await file(userId, null, newer, await content(newer));
    await expect(markFileDeleting(legacy.id, userId)).rejects.toThrow(reason);
    await expire(userId);
    expect(await purgeDeletedUsers({ now })).toMatchObject({ blockedByStorageIntegrity: 1, blockedBySharedProjects: 0 });
    expect(await balance(userId)).toBe(BigInt(recorded));
    expect(await prisma.userFile.count({ where: { userId, deletionStatus: { not: "active" } } })).toBe(0);
    expect(await readFile(join(root, legacy.storagePath))).toHaveLength(8);
    expect(await readFile(join(root, attachment))).toHaveLength(70);
});

it.each([
    ["legacy zero size with content", 0, 0, 6, "FILE_SIZE_MISMATCH", "blockedByStorageIntegrity"],
    ["a missing file", 6, 6, null, "MISSING_STORAGE_FILE", "blockedByStorageIntegrity"],
])("blocks %s and names the cause", async (_name, recorded, size, stored, reason, counter) => {
    const userId = await user(recorded);
    const path = stored === null ? "documents/" + randomUUID() : await content(stored);
    const f = await file(userId, null, size, path);
    await expect(markFileDeleting(f.id, userId)).rejects.toMatchObject({ reason });
    await expire(userId);
    expect(await purgeDeletedUsers({ now })).toMatchObject({ [counter]: 1, blockedBySharedProjects: 0, failed: 0 });
    expect(await balance(userId)).toBe(BigInt(recorded));
    expect(await prisma.userFile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({ deletionStatus: "active" });
});

it.each([0, 1073741824, 1073741825])("admits concurrent writes at frozen balance %i", async recorded => {
    const userId = await user(recorded);
    const projectId = await project(userId);
    const upload = () => createUserFileRecord({
        userId, projectId, storagePath: "documents/" + randomUUID(), fileSize: 5, originalFileName: "fixture.pdf",
    });
    const results = await contend(userId, [upload, upload, upload]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(3);
    expect(await balance(userId)).toBe(BigInt(recorded));
    expect(await prisma.userFile.count({ where: { userId } })).toBe(3);
});

it("preserves the balance across concurrent upload and deletion", async () => {
    const userId = await user(7);
    const projectId = await project(userId);
    const old = await file(userId, projectId, 7, await content(7));
    const candidate = await markFileDeleting(old.id, userId);
    if (!candidate) throw Error("admission failed");
    await removeStoredFilePaths(candidate);
    const results = await contend<unknown>(userId, [
        () => markFileDeleted(old.id, userId),
        () => createUserFileRecord({
            userId, projectId, storagePath: "documents/" + randomUUID(), fileSize: 5, originalFileName: "fixture.pdf",
        }),
    ]);
    expect(results.every(r => r.status === "fulfilled")).toBe(true);
    expect(await balance(userId)).toBe(BigInt(7));
});

it("purges the next account while an earlier one waits for its files", async () => {
    const waitingUser = await user(6);
    const f = await file(waitingUser, null, 6, await content(6));
    await expire(waitingUser);
    const next = await user();
    await expire(next);
    const schedule = { last: null };
    // A freshly admitted file is left alone for five minutes before it is removed.
    expect(await purgeDeletedUsers({ now, limit: 1, schedule })).toMatchObject({ waitingForFiles: 1 });
    expect(await purgeDeletedUsers({ now, limit: 1, schedule })).toMatchObject({ purged: 1 });
    expect(await prisma.user.findUnique({ where: { id: next } })).toBeNull();
    expect(await balance(waitingUser)).toBe(BigInt(6));
    expect(await prisma.userFile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({ deletionStatus: "deleting" });
});
