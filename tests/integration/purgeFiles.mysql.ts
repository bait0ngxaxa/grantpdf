import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectDatabase } from "../../scripts/diagnostics/database.mjs";
import { parse } from "../../scripts/diagnostics/data-integrity-check.mjs";
import { createChecks } from "../../scripts/diagnostics/report.mjs";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { loadAdmittedFile, markFileDeleted, markFileDeleting, markUserFilesDeleting } from "@/lib/services/fileService/admission";
import * as storage from "@/lib/services/fileService/deletionStorage";
import * as reconciliation from "@/lib/services/fileService/reconciliation";
import { purgeDeletedUsers } from "@/lib/services/userService/purge";
import type { UserPurgeResult } from "@/lib/services/userService/purgeOutcomes";
import { createUser, injectFaults, removeDeletedAccounts, removeFixtures, waitForStatement } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);
const root = await mkdtemp(join(tmpdir(), "grant-purge-"));
await mkdir(join(root, "documents"));
vi.mock("@/lib/server/storage", () => ({
    get STORAGE_ROOT() { return root; },
    getFullPathFromStoragePath: (raw: string) => resolve(root, raw.replace(/^storage\//, "")),
}));

const now = new Date("2026-01-01T00:00:01Z");
const { reconcileDeletingFiles } = reconciliation;
beforeAll(removeDeletedAccounts);
beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
    vi.restoreAllMocks();
    await removeFixtures();
});
afterAll(async () => {
    await prisma.$disconnect();
    await rm(root, { recursive: true, force: true });
});

/** One active 6 byte file, charged to the account. */
async function addFile(userId: number) {
    const storagePath = "documents/" + randomUUID();
    await writeFile(join(root, storagePath), Buffer.alloc(6, 37));
    await prisma.user.update({ where: { id: userId }, data: { storageUsedBytes: { increment: 6 } } });
    return prisma.userFile.create({
        data: { userId, storagePath, originalFileName: "fixture.pdf", fileExtension: "pdf", fileSize: 6 },
    });
}
/** Admitted while the account was active and old enough for a worker to select. */
async function addAdmitted(userId: number) {
    const file = await addFile(userId);
    expect(await markFileDeleting(file.id, userId)).toBeTruthy();
    await prisma.userFile.update({ where: { id: file.id }, data: { updated_at: new Date("2020-01-01Z") } });
    return file;
}
/** Writes and confirms all six digits. A Date would drop the last three. */
async function schedule(id: number, deletedAt: string | null, purgeAfter: string | null, db: Prisma.TransactionClient = prisma) {
    await db.$executeRaw`UPDATE User SET status = 'deleted', deleted_at = ${deletedAt}, purge_after = ${purgeAfter} WHERE id = ${id}`;
    const [stored] = await db.$queryRaw<Record<string, unknown>[]>`
        SELECT CAST(deleted_at AS CHAR) AS deletedAt, CAST(purge_after AS CHAR) AS purgeAfter FROM User WHERE id = ${id}`;
    expect(stored).toEqual({ deletedAt, purgeAfter });
}
const at = (micros: string) => `2026-01-01 00:00:00.${micros}`;
const due = (id: number) => schedule(id, at("000000"), at("000000"));
const audits = (id: number) => prisma.auditLog.count({ where: { action: "USER_PURGE", targetId: String(id) } });
const purge = (time = now, last = null) => purgeDeletedUsers({ now: time, schedule: { last } });
const fileRow = (id: number) => prisma.userFile.findUniqueOrThrow({ where: { id } });
async function untouched(userId: number, file: { id: number; storagePath: string }, state: string, bytes = 6) {
    const account = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    expect(account.storageUsedBytes).toBe(BigInt(bytes));
    expect((await fileRow(file.id)).deletionStatus).toBe(state);
    expect(await readFile(join(root, file.storagePath))).toHaveLength(6);
    expect(await audits(userId)).toBe(0);
}
function outcomes(result: UserPurgeResult): number {
    return result.purged + result.waitingForFiles + result.blockedBySharedProjects + result.blockedByQuota +
        result.blockedByStorageIntegrity + result.blockedBySafetyLimit + result.noLongerEligible +
        result.alreadyPurged + result.failed;
}

describe("microsecond lifecycle", () => {
    it("never purges an account deleted after its deadline within one millisecond", async () => {
        const empty = await createUser();
        const owner = await createUser();
        const file = await addFile(owner);
        for (const id of [empty, owner]) await schedule(id, at("123900"), at("123100"));
        await expect(markUserFilesDeleting(owner, now)).rejects.toThrow("PURGE_LIFECYCLE_INVALID");
        expect(await purge()).toMatchObject({ scanned: 2, purged: 0, noLongerEligible: 2, failed: 0 });
        expect(await prisma.user.count({ where: { id: empty } })).toBe(1);
        await untouched(owner, file, "active");
    });

    it.each([["123100", "123900"], ["123456", "123456"]])("purges deleted_at .%s with purge_after .%s", async (deletedAt, purgeAfter) => {
        const id = await createUser();
        await addAdmitted(id);
        await schedule(id, at(deletedAt), at(purgeAfter));
        expect(await purge()).toMatchObject({ purged: 1 });
        expect(await prisma.user.count({ where: { id } })).toBe(0);
        expect(await audits(id)).toBe(1);
    });

    it("protects a deadline that is less than a millisecond away", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await schedule(id, at("000100"), at("123400"));
        const cutoff = new Date("2026-01-01T00:00:00.123Z");
        await expect(markUserFilesDeleting(id, cutoff)).rejects.toThrow("PURGE_NOT_ELIGIBLE");
        expect((await purge(cutoff)).scanned).toBe(0);
        expect(await markFileDeleted(file.id, id, cutoff)).toBeNull();
        expect(await reconcileDeletingFiles({ userId: id, now: cutoff })).toEqual({ scanned: 0, completed: 0, failed: 0 });
        await untouched(id, file, "deleting");
        // Rounded up, so the file is not selected again before the deadline.
        const next = new Date("2026-01-01T00:00:00.124Z");
        expect(await fileRow(file.id)).toMatchObject({
            deletionLastError: "V1:RETENTION", deletionNextAttemptAt: next, deletionAttempts: 0,
        });
        expect(await purge(next)).toMatchObject({ purged: 1 });
    });

    it.each([[null, at("000000")], [at("000000"), null]])("never selects or admits deleted_at %s with purge_after %s", async (deletedAt, purgeAfter) => {
        const id = await createUser();
        const file = await addFile(id);
        await schedule(id, deletedAt, purgeAfter);
        expect((await purge()).scanned).toBe(0);
        await expect(markUserFilesDeleting(id, now)).rejects.toThrow("PURGE_NOT_ELIGIBLE");
        await untouched(id, file, "active");
    });

    it("rejects an order that breaks after selection and before the lock", async () => {
        const id = await createUser();
        const file = await addFile(id);
        await due(id);
        const { run } = await prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
            const run = purge();
            await waitForStatement("FROM User WHERE id", "FOR UPDATE");
            await schedule(id, at("123900"), at("123100"), tx);
            return { run };
        });
        expect(await run).toMatchObject({ scanned: 1, noLongerEligible: 1, purged: 0 });
        await untouched(id, file, "active");
    });

    it("rejects an order that breaks right before the hard delete", async () => {
        const id = await createUser();
        await due(id);
        vi.spyOn(reconciliation, "reconcileDeletingFiles").mockImplementationOnce(async (options) => {
            const result = await reconcileDeletingFiles(options);
            await schedule(id, at("123900"), at("123100"));
            return result;
        });
        expect(await purge()).toMatchObject({ scanned: 1, noLongerEligible: 1, purged: 0 });
        expect([await prisma.user.count({ where: { id } }), await audits(id)]).toEqual([1, 0]);
    });

    it("keeps an admitted file recoverable when the order is invalid", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await schedule(id, at("123900"), at("123100"));
        await expect(loadAdmittedFile(file.id, id, now)).rejects.toThrow("USER_STATE_OR_RELATIONSHIP");
        await expect(markFileDeleted(file.id, id, now)).rejects.toThrow("USER_STATE_OR_RELATIONSHIP");
        expect(await reconcileDeletingFiles({ userId: id, now })).toEqual({ scanned: 1, completed: 0, failed: 1 });
        await untouched(id, file, "deleting");
        expect((await fileRow(file.id)).deletionLastError).toBe("REVIEW:USER_STATE_OR_RELATIONSHIP");
    });

    it("still deletes an ordinary file of an active account", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        expect(await reconcileDeletingFiles({ userId: id, now })).toEqual({ scanned: 1, completed: 1, failed: 0 });
        expect(await fileRow(file.id)).toMatchObject({ deletionStatus: "deleted" });
        await expect(readFile(join(root, file.storagePath))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("agrees with D02 about every order", async () => {
        const purgeable: Record<string, boolean> = {};
        for (const [deletedAt, purgeAfter] of [["123900", "123100"], ["123100", "123900"], ["5", "5"].map((v) => v.padEnd(6, "0"))]) {
            await schedule(await createUser(), at(deletedAt), at(purgeAfter));
            const options = parse(["--sample-limit=100"]);
            const checks = createChecks(options);
            await inspectDatabase((query: Prisma.Sql) => prisma.$queryRaw(query), checks, options, new AbortController().signal);
            const { eligible = 0, missingOrInvalidDeletion = 0 } = checks.D02.metrics as Record<string, number>;
            const result = await purge();
            expect([eligible, missingOrInvalidDeletion]).toEqual([result.purged, result.noLongerEligible]);
            purgeable[`${deletedAt}/${purgeAfter}`] = result.purged === 1;
            await removeDeletedAccounts();
        }
        expect(purgeable).toEqual({ "123900/123100": false, "123100/123900": true, "500000/500000": true });
    }, 30000);
});

describe("file reconciliation in purge results", () => {
    const remove = storage.removeStoredFilePaths;
    const failUnlink = (id?: string) => vi.spyOn(storage, "removeStoredFilePaths").mockImplementation(async (file) => {
        if (id === undefined || file.storagePath === id) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        await remove(file);
    });
    /** Runs a competing change after the unlink and before finalization. */
    const afterUnlink = (change: () => Promise<unknown>) =>
        vi.spyOn(storage, "removeStoredFilePaths").mockImplementationOnce(async (file) => {
            await remove(file);
            await change();
        });

    it("shows a failed unlink, keeps the charge and purges once after the retry", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await due(id);
        const spy = failUnlink();
        expect(await purge()).toMatchObject({
            scanned: 1, waitingForFiles: 1, failed: 0, fileReconciliation: { scanned: 1, completed: 0, failed: 1 },
        });
        await untouched(id, file, "deleting");
        // Waiting for the retry is an ordinary backlog.
        expect(await purge()).toMatchObject({
            waitingForFiles: 1, failed: 0, fileReconciliation: { scanned: 0, completed: 0, failed: 0 },
        });
        spy.mockRestore();
        expect(await purge(new Date(now.getTime() + 120_000))).toMatchObject({
            purged: 1, fileReconciliation: { scanned: 1, completed: 1, failed: 0 },
        });
        expect(await audits(id)).toBe(1);
    });

    it("adds up partial results of several accounts without touching their outcomes", async () => {
        const [partial, healthy, empty] = [await createUser(), await createUser(), await createUser()];
        const files = [await addAdmitted(partial), await addAdmitted(partial), await addAdmitted(partial)];
        await addAdmitted(healthy);
        for (const id of [partial, healthy, empty]) await due(id);
        failUnlink(files[1].storagePath);
        const result = await purge();
        expect(result).toMatchObject({
            scanned: 3, waitingForFiles: 1, purged: 2, failed: 0,
            fileReconciliation: { scanned: 4, completed: 3, failed: 1 },
        });
        expect(outcomes(result)).toBe(result.scanned);
        expect((await prisma.user.findUniqueOrThrow({ where: { id: partial } })).storageUsedBytes).toBe(BigInt(6));
    });

    it("keeps the file results when the hard delete rolls back", async () => {
        const id = await createUser();
        await addAdmitted(id);
        await due(id);
        injectFaults({ "auditLog.create": async () => { throw new Error("AUDIT_DOWN"); } });
        expect(await purge()).toMatchObject({
            purged: 0, failed: 1, fileReconciliation: { scanned: 1, completed: 1, failed: 0 },
        });
        expect([await prisma.user.count({ where: { id } }), await audits(id)]).toEqual([1, 0]);
    });

    it("invents no file results when reconciliation throws and serves the next account", async () => {
        const [broken, next] = [await createUser(), await createUser()];
        await due(broken);
        await due(next);
        vi.spyOn(reconciliation, "reconcileDeletingFiles").mockRejectedValueOnce(new Error("DB_DOWN"));
        expect(await purge()).toMatchObject({
            scanned: 2, failed: 1, purged: 1, fileReconciliation: { scanned: 0, completed: 0, failed: 0 },
        });
        expect(await prisma.user.count({ where: { id: broken } })).toBe(1);
    });

    it("does not blame a run whose file was finalized by another worker", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await due(id);
        afterUnlink(async () => expect(await markFileDeleted(file.id, id, now)).toBe(true));
        expect(await purge()).toMatchObject({
            purged: 1, failed: 0, fileReconciliation: { scanned: 1, completed: 0, failed: 0 },
        });
        expect(await audits(id)).toBe(1);
    });

    it("does not blame a run whose account was purged by another worker", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await due(id);
        afterUnlink(async () => {
            await markFileDeleted(file.id, id, now);
            expect(await purge()).toMatchObject({ purged: 1 });
        });
        expect(await purge()).toMatchObject({
            scanned: 1, alreadyPurged: 1, failed: 0, fileReconciliation: { scanned: 1, completed: 0, failed: 0 },
        });
        expect(await audits(id)).toBe(1);
    });

    it("treats a deadline postponed during the unlink as a deferral", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await due(id);
        afterUnlink(() => schedule(id, at("000000"), "2026-02-01 00:00:00.000000"));
        expect(await purge()).toMatchObject({
            noLongerEligible: 1, failed: 0, fileReconciliation: { scanned: 1, completed: 0, failed: 0 },
        });
        expect(await fileRow(file.id)).toMatchObject({ deletionStatus: "deleting", deletionLastError: "V1:RETENTION" });
        expect((await prisma.user.findUniqueOrThrow({ where: { id } })).storageUsedBytes).toBe(BigInt(6));
    });

    it.each([
        ["leaves work that another worker rescheduled", "V1:RETRY", new Date("2026-01-01T01:00:00Z"), 0],
        ["reports work that needs a manual review", "REVIEW:FILE_SHARED_REFERENCE", null, 1],
    ])("%s", async (_name, deletionLastError, deletionNextAttemptAt, failed) => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await due(id);
        afterUnlink(() => prisma.userFile.update({
            where: { id: file.id }, data: { deletionLastError, deletionNextAttemptAt, deletionAttempts: 1 },
        }));
        expect(await purge()).toMatchObject({
            waitingForFiles: 1, failed: 0, fileReconciliation: { scanned: 1, completed: 0, failed },
        });
        expect(await fileRow(file.id)).toMatchObject({ deletionStatus: "deleting", deletionLastError, deletionAttempts: 1 });
    });

    it("reports nothing to reconcile while a fresh admission waits", async () => {
        const id = await createUser();
        await addFile(id);
        await due(id);
        expect(await purge()).toMatchObject({
            waitingForFiles: 1, failed: 0, fileReconciliation: { scanned: 0, completed: 0, failed: 0 },
        });
    });
});
