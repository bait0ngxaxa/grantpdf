import { beforeEach, describe, expect, it, vi } from "vitest";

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

describe("purgeDeletedUsers", () => {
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

    it("reconciles due user files before hard-deleting the user", async () => {
        const now = new Date("2026-08-29T00:00:00.000Z");
        mocks.projectFindMany.mockResolvedValue([
            {
                id: 10,
                coOwners: [],
                files: [],
                reports: [],
            },
        ]);

        await expect(purgeDeletedUsers({ now, limit: 10 })).resolves.toEqual({
            scanned: 1,
            purged: 1,
            waitingForFiles: 0,
            blockedBySharedProjects: 0,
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
            now,
            limit: 500,
        });
        expect(mocks.userDeleteMany).toHaveBeenCalledWith({
            where: {
                id: 7,
                status: "deleted",
                deletedAt: { not: null },
                purgeAfter: { lte: now },
                files: {
                    none: {
                        deletionStatus: { not: "deleted" },
                    },
                },
                storageUsedBytes: BigInt(0),
                AND: { coOwnedProjects: { none: {} }, projectReports: { none: {} },
                    files: { none: { OR: [{ project: { userId: { not: 7 } } }, { projectReports: { some: {} } }] } },
                projects: {
                    none: {
                        OR: [
                            { coOwners: { some: {} } },
                            {
                                files: {
                                    some: { userId: { not: 7 } },
                                },
                            },
                            {
                                reports: {
                                    some: { userId: { not: 7 } },
                                },
                            },
                        ],
                    },
                } },
            },
        });
        expect(mocks.auditCreate).toHaveBeenCalledWith({
            data: {
                action: "USER_PURGE",
                outcome: "success",
                actorUserId: null,
                actorEmail: null,
                targetType: "user",
                targetId: "7",
                details: {
                    reason: "retention_expired",
                },
            },
        });
        expect(mocks.invalidateDashboardStats).toHaveBeenCalledWith([7]);
    });

    it("defers a user while a file is still pending deletion", async () => {
        mocks.userDeleteMany.mockResolvedValue({ count: 0 });

        await expect(
            purgeDeletedUsers({ now: new Date("2026-08-29T00:00:00.000Z") }),
        ).resolves.toMatchObject({
            scanned: 1,
            purged: 0,
            waitingForFiles: 1,
            blockedBySharedProjects: 0,
            failed: 0,
        });
    });

    it("adds up file results without raising the account failures", async () => {
        mocks.candidates.mockReset().mockResolvedValue([]).mockResolvedValueOnce(
            [7, 8, 9].map((id) => ({ id, position: "1.000000" })),
        );
        mocks.reconcileDeletingFiles
            .mockResolvedValueOnce({ scanned: 5, completed: 3, failed: 2 })
            .mockRejectedValueOnce(new Error("DB_DOWN"))
            .mockResolvedValueOnce({ scanned: 1, completed: 1, failed: 0 });
        mocks.userDeleteMany.mockResolvedValueOnce({ count: 0 });
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await expect(purgeDeletedUsers()).resolves.toMatchObject({
            scanned: 3,
            waitingForFiles: 1,
            failed: 1,
            purged: 1,
            fileReconciliation: { scanned: 6, completed: 4, failed: 2 },
        });
        errorSpy.mockRestore();
    });
});
