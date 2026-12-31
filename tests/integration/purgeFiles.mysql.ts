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
import * as admission from "@/lib/services/fileService/admission";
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
    return result.purged + result.waitingForFiles + result.blockedBySharedProjects +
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
        expect((await prisma.user.findUniqueOrThrow({ where: { id: partial } })).storageUsedBytes).toBe(BigInt(6 * files.length));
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

describe("candidates that changed after selection", () => {
    const load = admission.loadAdmittedFile;
    /** Runs a change after the batch was selected and before its first file is loaded. */
    const beforeLoad = (change: () => Promise<unknown>) =>
        vi.spyOn(admission, "loadAdmittedFile").mockImplementationOnce(async (...args) => {
            await change();
            return load(...args);
        });
    const run = (userId: number) => reconcileDeletingFiles({ userId, now });
    const balance = async (id: number) =>
        (await prisma.user.findUniqueOrThrow({ where: { id } })).storageUsedBytes;
    const loggedReason = (fileId: number, reason: string) => expect(console.error).toHaveBeenCalledWith(
        "File deletion reconciliation failed:", { fileId, reason },
    );
    const isStateCheck = ([sql]: readonly unknown[]) => Array.isArray(sql) && sql.join("?").includes("AS ownerExists");
    const nothingHandled = { scanned: 1, completed: 0, failed: 0 };
    const unresolved = { scanned: 1, completed: 0, failed: 1 };

    it.each([6, 0])("reports a record that vanished while its owner still records %i bytes", async (recorded) => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await prisma.user.update({ where: { id }, data: { storageUsedBytes: recorded } });
        beforeLoad(() => prisma.userFile.delete({ where: { id: file.id } }));
        const unlink = vi.spyOn(storage, "removeStoredFilePaths");
        expect(await run(id)).toEqual(unresolved);
        loggedReason(file.id, "FILE_RECORD_MISSING");
        expect(unlink).not.toHaveBeenCalled();
        expect(await readFile(join(root, file.storagePath))).toHaveLength(6);
        expect(await balance(id)).toBe(BigInt(recorded));
        expect(await prisma.userFile.count({ where: { id: file.id } })).toBe(0);
    });

    it("accepts a missing record once another worker purged the account", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        await due(id);
        beforeLoad(async () => expect(await purge()).toMatchObject({ purged: 1 }));
        expect(await run(id)).toEqual(nothingHandled);
        expect(await prisma.userFile.count({ where: { id: file.id } })).toBe(0);
        expect(await audits(id)).toBe(1);
    });

    it("leaves the file and both balances alone when the owner changed", async () => {
        const [id, other] = [await createUser(), await createUser({ storageUsedBytes: BigInt(9) })];
        const file = await addAdmitted(id);
        beforeLoad(() => prisma.userFile.update({ where: { id: file.id }, data: { userId: other } }));
        expect(await run(id)).toEqual(unresolved);
        loggedReason(file.id, "FILE_OWNER_CHANGED");
        expect(await fileRow(file.id)).toMatchObject({
            userId: other, deletionStatus: "deleting", deletionLastError: "V1:ADMITTED",
            deletionAttempts: 0, deletionNextAttemptAt: null,
        });
        expect([await balance(id), await balance(other)]).toEqual([BigInt(6), BigInt(9)]);
        expect(await readFile(join(root, file.storagePath))).toHaveLength(6);
    });

    it("never schedules a retry on the replacement owner's file after an I/O failure", async () => {
        const [id, other] = [await createUser(), await createUser()];
        const file = await addAdmitted(id);
        vi.spyOn(storage, "removeStoredFilePaths").mockImplementationOnce(async () => {
            await prisma.userFile.update({ where: { id: file.id }, data: { userId: other } });
            throw new Error("EIO");
        });
        expect(await run(id)).toEqual(unresolved);
        loggedReason(file.id, "TRANSIENT");
        expect(await fileRow(file.id)).toMatchObject({
            userId: other, deletionLastError: "V1:ADMITTED", deletionAttempts: 0, deletionNextAttemptAt: null,
        });
    });

    // The batch cutoff is 00:00:01.000000. Later than that means scheduled after selection.
    it.each([
        ["a later retry", "V1:RETRY", "2026-01-01 01:00:00.000000", nothingHandled],
        ["a later retention check", "V1:RETENTION", "2026-01-01 01:00:00.000000", nothingHandled],
        ["a retry half a millisecond later", "V1:RETRY", "2026-01-01 00:00:01.000500", nothingHandled],
        ["an admission with an unexpected schedule", "V1:ADMITTED", "2026-01-01 01:00:00.000000", unresolved],
    ])("classifies %s without touching it", async (_name, marker, next, expected) => {
        const id = await createUser();
        const file = await addAdmitted(id);
        beforeLoad(() => prisma.$executeRaw`UPDATE UserFile SET deletion_last_error = ${marker},
            deletion_next_attempt_at = ${next}, deletion_attempts = 1 WHERE id = ${file.id}`);
        expect(await run(id)).toEqual(expected);
        const [stored] = await prisma.$queryRaw<Record<string, unknown>[]>`
            SELECT CAST(deletion_next_attempt_at AS CHAR) AS next, deletion_last_error AS marker,
            deletion_attempts AS attempts FROM UserFile WHERE id = ${file.id}`;
        expect(stored).toEqual({ next, marker, attempts: 1 });
        await untouched(id, file, "deleting");
    });

    it.each([
        ["equal to", "2026-01-01 00:00:01.000000"],
        ["half a millisecond before", "2026-01-01 00:00:00.999500"],
        ["long before", "2025-01-01 00:00:00.000000"],
    ])("does not take a schedule %s the cutoff for a handoff", async (_name, next) => {
        const id = await createUser();
        const file = await addAdmitted(id);
        beforeLoad(() => prisma.$executeRaw`UPDATE UserFile SET deletion_last_error = 'V1:RETRY',
            deletion_next_attempt_at = ${next} WHERE id = ${file.id}`);
        // An update that fails without explanation, so only the stored state can answer.
        vi.spyOn(admission, "markFileDeleted").mockResolvedValueOnce(false);
        expect(await run(id)).toEqual(unresolved);
        loggedReason(file.id, "FINAL_STATE_CHANGED");
        expect(await fileRow(file.id)).toMatchObject({
            deletionStatus: "deleting", deletionLastError: "V1:RETRY", deletionAttempts: 0,
        });
        expect(await balance(id)).toBe(BigInt(6));
    });

    it("recognizes a retry that another worker set during a long batch, even once it is due", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        let time = now;
        vi.spyOn(storage, "removeStoredFilePaths").mockImplementationOnce(async () => {
            await prisma.userFile.update({ where: { id: file.id }, data: {
                deletionLastError: "V1:RETRY", deletionAttempts: 1, deletionNextAttemptAt: new Date(now.getTime() + 60_000),
            } });
        });
        vi.spyOn(admission, "markFileDeleted").mockImplementationOnce(async () => {
            time = new Date(now.getTime() + 120_000);
            return false;
        });
        expect(await reconcileDeletingFiles({ userId: id, clock: () => time })).toEqual(nothingHandled);
        expect(await fileRow(file.id)).toMatchObject({ deletionLastError: "V1:RETRY", deletionAttempts: 1 });
    });

    it.each([
        ["active", null, "FINAL_STATE_CHANGED"],
        ["deleting", "REVIEW:UNSAFE_QUOTA_RELEASE", "UNVERIFIED_ADMISSION"],
        ["deleting", "REVIEW:STORAGE_QUOTA_RELEASE_FAILED", "UNVERIFIED_ADMISSION"],
        ["deleting", "REVIEW:FILE_SHARED_REFERENCE", "UNVERIFIED_ADMISSION"],
    ])("preserves a file that became %s with marker %s", async (deletionStatus, deletionLastError, reason) => {
        const id = await createUser();
        const file = await addAdmitted(id);
        beforeLoad(() => prisma.userFile.update({ where: { id: file.id }, data: { deletionStatus, deletionLastError } }));
        expect(await run(id)).toEqual(unresolved);
        loggedReason(file.id, reason);
        await untouched(id, file, deletionStatus);
        expect(await fileRow(file.id)).toMatchObject({ deletionLastError, deletionAttempts: 0 });
    });

    it("counts a failed state check as a failure", async () => {
        const id = await createUser();
        const file = await addAdmitted(id);
        beforeLoad(() => prisma.userFile.update({ where: { id: file.id }, data: { deletionStatus: "deleted" } }));
        // Transactions share this method, so only the state check may fail.
        const query = prisma.$queryRaw;
        const spy = vi.spyOn(prisma, "$queryRaw").mockImplementation(function (this: typeof prisma, ...args) {
            if (isStateCheck(args)) throw new Error("private connection detail");
            return Reflect.apply(query, this, args);
        } as typeof query);
        expect(await run(id)).toEqual(unresolved);
        expect(spy.mock.calls.filter(isStateCheck)).toHaveLength(1);
        loggedReason(file.id, "TRANSIENT");
        expect((await fileRow(file.id)).deletionStatus).toBe("deleted");
    });

    it("checks the state only for uncertain files and keeps the rest of the batch going", async () => {
        const id = await createUser();
        const [lost, healthy] = [await addAdmitted(id), await addAdmitted(id)];
        await prisma.userFile.update({ where: { id: lost.id }, data: { updated_at: new Date("2019-01-01Z") } });
        beforeLoad(() => prisma.userFile.delete({ where: { id: lost.id } }));
        await prisma.user.update({ where: { id }, data: { storageUsedBytes: 6 } });
        const query = vi.spyOn(prisma, "$queryRaw");
        expect(await run(id)).toEqual({ scanned: 2, completed: 1, failed: 1 });
        expect(query.mock.calls.filter(isStateCheck)).toHaveLength(1);
        expect((await fileRow(healthy.id)).deletionStatus).toBe("deleted");
    });

    it("shows the lost record in the purge summary and still purges other accounts", async () => {
        const [id, other] = [await createUser(), await createUser()];
        const file = await addAdmitted(id);
        await due(id);
        await due(other);
        beforeLoad(() => prisma.userFile.delete({ where: { id: file.id } }));
        const result = await purge();
        // Failed reconciliation prevents purge even when the record vanished.
        expect(result).toMatchObject({
            scanned: 2, purged: 1, waitingForFiles: 1, failed: 0, fileReconciliation: unresolved,
        });
        expect(outcomes(result)).toBe(result.scanned);
        expect(await balance(id)).toBe(BigInt(6));
        expect([await audits(id), await audits(other)]).toEqual([0, 1]);
    });
});
