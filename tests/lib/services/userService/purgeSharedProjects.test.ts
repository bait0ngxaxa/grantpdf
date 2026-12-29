import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    transaction: vi.fn(),
    candidates: vi.fn(),
    userFindFirst: vi.fn(),
    pendingFiles: vi.fn(),
    projectFindMany: vi.fn(),
    userDeleteMany: vi.fn(),
    auditCreate: vi.fn(),
    markUserFilesDeleting: vi.fn(),
    reconcileDeletingFiles: vi.fn(),
    invalidateDashboardStats: vi.fn(),
}));

vi.mock("@/lib/server/db", () => ({
    prisma: {
        $transaction: mocks.transaction,
        user: {
            findFirst: mocks.userFindFirst,
        },
        $queryRaw: mocks.candidates,
        project: {
            findMany: mocks.projectFindMany,
        },
    },
}));

vi.mock("@/lib/services/fileService", () => ({
    markUserFilesDeleting: mocks.markUserFilesDeleting,
    reconcileDeletingFiles: mocks.reconcileDeletingFiles,
}));

vi.mock("@/lib/services/dashboardStatsCache", () => ({
    invalidateDashboardStats: mocks.invalidateDashboardStats,
}));

import { prisma } from "@/lib/server/db";
import { purgeDeletedUsers } from "@/lib/services/userService/purge";

const mockedTransaction = vi.mocked(prisma.$transaction);

function createTransactionClient(): Record<string, unknown> {
    return {
        // Serves the row locks and the lifecycle, which MySQL evaluates.
        $queryRaw: vi.fn().mockResolvedValue([{
            id: 7, status: "deleted", storageUsedBytes: BigInt(0), purgeAfter: new Date(0),
            unscheduled: 0, ordered: 1, due: 1, fractional: 0,
        }]),
        user: {
            deleteMany: mocks.userDeleteMany,
        },
        userFile: { count: mocks.pendingFiles },
        auditLog: {
            create: mocks.auditCreate,
        },
    };
}

describe("purgeDeletedUsers shared-project safety", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // A repeated or wrapped page is empty, as each account is due only once here.
        mocks.candidates.mockReset().mockResolvedValue([]);
        mocks.candidates.mockResolvedValueOnce([{ id: 7, position: "1.000000" }]);
        mocks.userFindFirst.mockResolvedValue(null);
        mocks.pendingFiles.mockResolvedValue(1);
        mocks.projectFindMany.mockResolvedValue([]);
        mocks.markUserFilesDeleting.mockResolvedValue(2);
        mocks.reconcileDeletingFiles.mockResolvedValue({
            scanned: 2,
            completed: 2,
            failed: 0,
        });
        mocks.userDeleteMany.mockResolvedValue({ count: 1 });
        mocks.auditCreate.mockResolvedValue({ id: BigInt(1) });
        mocks.invalidateDashboardStats.mockResolvedValue(undefined);
        mockedTransaction.mockImplementation(async (callback) =>
            callback(createTransactionClient() as never),
        );
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("blocks a user with a co-owner before starting file deletion", async () => {
        const warnSpy = vi
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        mocks.projectFindMany.mockResolvedValue([
            { id: 10, coOwners: [{ id: 21 }], files: [], reports: [] },
        ]);

        await expect(purgeDeletedUsers()).resolves.toEqual({
            scanned: 1,
            purged: 0,
            waitingForFiles: 0,
            blockedBySharedProjects: 1,
            failed: 0,
            processed: 0,
            blockedByQuota: 0,
            blockedByStorageIntegrity: 0,
            blockedBySafetyLimit: 0,
            noLongerEligible: 0,
            alreadyPurged: 0,
            scanBudgetExhausted: false,
            moreCandidates: false,
            oldestDueAgeSeconds: null,
            fileReconciliation: { scanned: 0, completed: 0, failed: 0 },
        });

        expect(mocks.markUserFilesDeleting).not.toHaveBeenCalled();
        expect(mocks.reconcileDeletingFiles).not.toHaveBeenCalled();
        expect(mocks.userDeleteMany).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
            "User purge blocked by shared project data",
            {
                userId: 7,
                projectIds: [10],
                hasCoOwners: true,
                hasForeignFiles: false,
                hasForeignReports: false,
            },
        );
    });

    it("blocks a user when a foreign file remains after co-owner removal", async () => {
        mocks.projectFindMany.mockResolvedValue([
            { id: 10, coOwners: [], files: [{ id: 101 }], reports: [] },
        ]);

        await expect(purgeDeletedUsers()).resolves.toMatchObject({
            scanned: 1,
            purged: 0,
            waitingForFiles: 0,
            blockedBySharedProjects: 1,
            failed: 0,
        });

        expect(mocks.markUserFilesDeleting).not.toHaveBeenCalled();
        expect(mocks.reconcileDeletingFiles).not.toHaveBeenCalled();
        expect(mocks.userDeleteMany).not.toHaveBeenCalled();
    });

    it("blocks a user when a foreign report remains in the project", async () => {
        mocks.projectFindMany.mockResolvedValue([
            { id: 10, coOwners: [], files: [], reports: [{ id: 201 }] },
        ]);

        await expect(purgeDeletedUsers()).resolves.toMatchObject({
            scanned: 1,
            purged: 0,
            waitingForFiles: 0,
            blockedBySharedProjects: 1,
            failed: 0,
        });

        expect(mocks.markUserFilesDeleting).not.toHaveBeenCalled();
        expect(mocks.reconcileDeletingFiles).not.toHaveBeenCalled();
        expect(mocks.userDeleteMany).not.toHaveBeenCalled();
    });

    it("reclassifies a failed conditional delete when a shared project appears", async () => {
        const warnSpy = vi
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        mocks.projectFindMany
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([
                { id: 10, coOwners: [], files: [{ id: 101 }], reports: [] },
            ]);
        mocks.userDeleteMany.mockResolvedValue({ count: 0 });

        await expect(purgeDeletedUsers()).resolves.toEqual({
            scanned: 1,
            purged: 0,
            waitingForFiles: 0,
            blockedBySharedProjects: 1,
            failed: 0,
            processed: 1,
            blockedByQuota: 0,
            blockedByStorageIntegrity: 0,
            blockedBySafetyLimit: 0,
            noLongerEligible: 0,
            alreadyPurged: 0,
            scanBudgetExhausted: false,
            moreCandidates: false,
            oldestDueAgeSeconds: null,
            fileReconciliation: { scanned: 2, completed: 2, failed: 0 },
        });

        expect(mocks.markUserFilesDeleting).toHaveBeenCalledWith(7, expect.any(Date));
        expect(mocks.reconcileDeletingFiles).toHaveBeenCalledWith({
            userId: 7,
            // Production must not freeze reconciliation to the purge cutoff.
            now: undefined,
            limit: 500,
        });
        expect(mocks.userDeleteMany).toHaveBeenCalledOnce();
        expect(warnSpy).toHaveBeenCalledOnce();
    });

    it("continues a batch and keeps counters for each purge outcome", async () => {
        const errorSpy = vi
            .spyOn(console, "error")
            .mockImplementation(() => undefined);
        const warnSpy = vi
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);
        mocks.candidates.mockReset().mockResolvedValue([]);
        mocks.candidates.mockResolvedValueOnce(
            [7, 8, 9, 10].map((id) => ({ id, position: "1.000000" })),
        );
        mocks.projectFindMany
            .mockResolvedValueOnce([
                { id: 70, coOwners: [{ id: 21 }], files: [], reports: [] },
            ])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]);
        mocks.markUserFilesDeleting
            .mockResolvedValueOnce(2)
            .mockResolvedValueOnce(2)
            .mockRejectedValueOnce(new Error("FILE_MARK_FAILED"));
        mocks.userDeleteMany
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 });

        await expect(purgeDeletedUsers()).resolves.toEqual({
            scanned: 4,
            purged: 1,
            waitingForFiles: 1,
            blockedBySharedProjects: 1,
            failed: 1,
            processed: 3,
            blockedByQuota: 0,
            blockedByStorageIntegrity: 0,
            blockedBySafetyLimit: 0,
            noLongerEligible: 0,
            alreadyPurged: 0,
            scanBudgetExhausted: false,
            moreCandidates: false,
            oldestDueAgeSeconds: null,
            fileReconciliation: { scanned: 4, completed: 4, failed: 0 },
        });

        expect(mocks.markUserFilesDeleting).toHaveBeenCalledWith(8, expect.any(Date));
        expect(mocks.markUserFilesDeleting).toHaveBeenCalledWith(9, expect.any(Date));
        expect(mocks.markUserFilesDeleting).toHaveBeenCalledWith(10, expect.any(Date));
        expect(mocks.reconcileDeletingFiles).toHaveBeenCalledTimes(2);
        expect(mocks.userDeleteMany).toHaveBeenCalledTimes(2);
        expect(mocks.invalidateDashboardStats).toHaveBeenCalledWith([8]);
        expect(warnSpy).toHaveBeenCalledOnce();
        expect(errorSpy).toHaveBeenCalledWith("USER_PURGE_FAILED", {
            userId: 10,
        });
    });
});
