import { loadAdmittedFile } from "@/lib/services/fileService/admission";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_DELETION_STATUS } from "@/lib/shared/constants";

vi.mock("fs/promises", () => ({ default: { lstat: async () => ({ isDirectory: () => true, isFile: () => true, nlink: 1, size: BigInt(0) }) }, lstat: async () => ({ isDirectory: () => true, isFile: () => true, nlink: 1, size: BigInt(0) }) }));

vi.mock("@/lib/server/db", () => ({
    prisma: {
        userFile: {
            findFirst: vi.fn(),
            updateMany: vi.fn(),
        },
        user: {
            updateMany: vi.fn(),
        },
        $transaction: vi.fn(),
    },
}));

vi.mock("@/lib/services/dashboardStatsCache", () => ({
    invalidateDashboardStats: vi.fn().mockResolvedValue(undefined),
}));

import { prisma } from "@/lib/server/db";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import {
    getFileForDeletion,
    markFileDeleting,
    markUserFilesDeleting,
    markFileDeleted,
} from "@/lib/services/fileService";

const mockedFindFirst = vi.mocked(prisma.userFile.findFirst);
const mockedUpdateMany = vi.mocked(prisma.userFile.updateMany);
const mockedUserUpdateMany = vi.mocked(prisma.user.updateMany);
const mockedTransaction = vi.mocked(prisma.$transaction);
const mockedInvalidateDashboardStats = vi.mocked(invalidateDashboardStats);

describe("file deletion lifecycle", () => {

    const aggregate = vi.fn();
    const file = {
        id: 11, userId: 7, projectId: null, projectReports: [], fileSize: BigInt(0),
        attachmentFiles: [], storagePath: "documents/a", deletionStatus: "active", deletionAttempts: 0,
        deletionLastError: "V1:ADMITTED",
    };
    interface Lifecycle { status?: string; deletedAt: Date | null; purgeAfter: Date | null }
    const lifecycle = vi.fn<() => Lifecycle>();
    /** Answers the lifecycle query the way MySQL does. Every other raw query is a lock. */
    const queryRaw = async (sql: TemplateStringsArray, now: Date): Promise<unknown[]> => {
        if (!sql.join("?").includes("deleted_at <= purge_after")) return [{ id: 7 }];
        const { status = "deleted", deletedAt, purgeAfter } = lifecycle();
        return [{
            status, purgeAfter, storageUsedBytes: BigInt(0), fractional: 0,
            unscheduled: Number(deletedAt === null && purgeAfter === null),
            ordered: Number(deletedAt !== null && purgeAfter !== null && deletedAt <= purgeAfter),
            due: Number(deletedAt !== null && purgeAfter !== null && purgeAfter <= now),
        }];
    };
    const tx = {
        $queryRaw: vi.fn(queryRaw),
        userFile: {
            findFirst: mockedFindFirst, updateMany: mockedUpdateMany,
            findMany: vi.fn(), aggregate,
        },
        attachmentFile: {
            findMany: vi.fn().mockResolvedValue([]),
            aggregate: vi.fn().mockResolvedValue({ _sum: { fileSize: null }, _min: { fileSize: null } }),
        },
        user: {
            updateMany: mockedUserUpdateMany, findFirst: vi.fn().mockResolvedValue({ id: 7 }),
            findUniqueOrThrow: vi.fn().mockResolvedValue({ storageUsedBytes: BigInt(0) }),
        },
    };

    beforeEach(() => {
        vi.clearAllMocks();
        lifecycle.mockReset().mockReturnValue({ status: "active", deletedAt: null, purgeAfter: null });
        mockedTransaction.mockImplementation(async callback => callback(tx as never));
        aggregate.mockResolvedValue({ _sum: { fileSize: BigInt(0) } });
        mockedUpdateMany.mockResolvedValue({ count: 1 });
        mockedUserUpdateMany.mockResolvedValue({ count: 1 });
        mockedFindFirst.mockResolvedValue(file as never);
        tx.userFile.findMany.mockResolvedValue([file]);
    });

    it.each(["V1:ADMITTED", "V1:RETRY"])("defers %s without consuming an attempt", async marker => {
        const deletedAt = new Date("2031-01-01Z");
        const purgeAfter = new Date("2031-01-31Z");
        mockedFindFirst.mockResolvedValue({ ...file, deletionStatus: "deleting", deletionLastError: marker,
            deletionAttempts: marker === "V1:RETRY" ? 1 : 0, deletionNextAttemptAt: null } as never);
        const now = new Date("2031-01-02Z");
        lifecycle.mockReturnValueOnce({ status: "deleted", deletedAt, purgeAfter });
        expect(await loadAdmittedFile(11, 7, now)).toBeNull();
        expect(mockedUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: { deletionLastError: "V1:RETENTION", deletionNextAttemptAt: purgeAfter },
        }));
        expect(mockedUserUpdateMany).not.toHaveBeenCalled();
    });

    it.each(["V1:ADMITTED", "V1:RETRY"])("preserves %s across a 1ms clock difference at both boundaries", async marker => {
        const cutoff = new Date("2030-01-01T00:00:00.000Z");
        const deletedAt = new Date("2030-01-01T00:00:00.001Z");
        const purgeAfter = new Date("2030-01-31T00:00:00.001Z");
        mockedFindFirst.mockResolvedValue({ ...file, deletionStatus: "deleting", deletionLastError: marker,
            deletionAttempts: marker === "V1:RETRY" ? 1 : 0, deletionNextAttemptAt: marker === "V1:RETRY" ? cutoff : null } as never);
        for (const decide of [loadAdmittedFile, markFileDeleted]) {
            const locks = tx.$queryRaw.mock.calls.length;
            const clock = vi.fn(() => {
                expect(tx.$queryRaw).toHaveBeenCalledTimes(locks + 2);
                return deletedAt;
            });
            lifecycle.mockReturnValueOnce({ status: "deleted", deletedAt, purgeAfter });
            expect(await decide(11, 7, clock)).toBeNull();
            expect(clock).toHaveBeenCalledOnce();
            expect(mockedUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
                data: { deletionLastError: "V1:RETENTION", deletionNextAttemptAt: purgeAfter },
            }));
        }
        expect(mockedUpdateMany).toHaveBeenCalledTimes(2);
        expect(mockedUserUpdateMany).not.toHaveBeenCalled();
    });

    it("defers an ordered future pair under clock skew without granting deletion", async () => {
        lifecycle.mockReturnValueOnce({ status: "deleted", deletedAt: new Date(2), purgeAfter: new Date(5) });
        expect(await markFileDeleted(11, 7, new Date(1))).toBeNull();
        expect(mockedUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
            data: { deletionLastError: "V1:RETENTION", deletionNextAttemptAt: new Date(5) },
        }));
        expect(mockedUserUpdateMany).not.toHaveBeenCalled();
    });

    it.each([
        { status: "deleted", deletedAt: new Date(NaN), purgeAfter: new Date(5) },
        { status: "deleted", deletedAt: null, purgeAfter: new Date(5) },
        { status: "deleted", deletedAt: new Date(1), purgeAfter: null },
        { status: "deleted", deletedAt: new Date(2), purgeAfter: new Date(1) },
        { status: "deleted", deletedAt: new Date(1), purgeAfter: new Date(NaN) },
        { status: "active", deletedAt: null, purgeAfter: new Date(5) },
        { status: "unknown", deletedAt: null, purgeAfter: null },
    ])("blocks malformed lifecycle %j", async malformed => {
        lifecycle.mockReturnValueOnce(malformed);
        await expect(loadAdmittedFile(11, 7, new Date(3))).rejects.toThrow("USER_STATE_OR_RELATIONSHIP");
        expect(mockedUpdateMany).not.toHaveBeenCalled();
    });

    it("claims only active files for the authenticated owner", async () => {
        await expect(markFileDeleting(11, 7)).resolves.toEqual(file);
        expect(mockedUpdateMany).toHaveBeenCalledWith({
            where: { id: { in: [11] }, userId: 7, deletionStatus: "active" },
            data: { deletionStatus: "deleting", deletionNextAttemptAt: null, deletionLastError: "V1:ADMITTED" },
        });
    });

    it("claims the entire checked purge set", async () => {
        lifecycle.mockReturnValueOnce({ deletedAt: new Date(0), purgeAfter: new Date(1) });
        await expect(markUserFilesDeleting(7, new Date())).resolves.toBe(1);
        expect(mockedUpdateMany).toHaveBeenCalledOnce();
    });

    it("rejects a shared final path before admission", async () => {
        tx.userFile.findMany.mockResolvedValue([file, { ...file, id: 12, storagePath: "storage/documents/a" }]);
        await expect(markFileDeleting(11, 7)).rejects.toThrow("FILE_SHARED_REFERENCE");
        expect(mockedUpdateMany).not.toHaveBeenCalled();
    });

    it("finalizes without decrement for uncharged primary and invalidates stats", async () => {
        const now = new Date("2031-02-01Z");
        await expect(markFileDeleted(11, 7, now)).resolves.toBe(true);
        expect(mockedUpdateMany).toHaveBeenCalledWith({
            where: {
                id: 11, userId: 7, deletionStatus: "deleting", deletionAttempts: 0,
                deletionLastError: { in: ["V1:ADMITTED", "V1:RETRY", "V1:RETENTION"] },
                OR: [{ deletionNextAttemptAt: null }, { deletionNextAttemptAt: { lte: now } }],
                projectReports: { none: {} },
            },
            data: { deletionStatus: "deleted", deletionNextAttemptAt: null, deletionLastError: null },
        });
        expect(mockedUserUpdateMany).not.toHaveBeenCalled();
        expect(mockedInvalidateDashboardStats).toHaveBeenCalledWith([7]);
    });

    it("decrements exactly once including independent attachments", async () => {
        mockedFindFirst.mockResolvedValue({ ...file, fileSize: BigInt(128), attachmentFiles: [{ fileSize: 32 }, { fileSize: 64 }] } as never);
        await markFileDeleted(11, 7);
        expect(mockedUserUpdateMany).toHaveBeenCalledWith({
            where: { id: 7, storageUsedBytes: { gte: BigInt(224) } },
            data: { storageUsedBytes: { decrement: BigInt(224) } },
        });
    });

    it("aborts on either lost finalization guard", async () => {
        mockedUpdateMany.mockResolvedValueOnce({ count: 0 });
        await expect(markFileDeleted(11, 7)).rejects.toThrow("FINAL_STATE_CHANGED");
        expect(mockedUserUpdateMany).not.toHaveBeenCalled();
        mockedFindFirst.mockResolvedValue({ ...file, fileSize: BigInt(1) } as never);
        mockedUserUpdateMany.mockResolvedValueOnce({ count: 0 });
        await expect(markFileDeleted(11, 7)).rejects.toThrow("STORAGE_QUOTA_RELEASE_FAILED");
    });

    it("loads active and deleting records for idempotent retries", async () => {
        mockedFindFirst.mockResolvedValue({
            id: 11,
            originalFileName: "doc.pdf",
            storagePath: "storage/documents/doc.pdf",
            userId: 7,
            deletionStatus: FILE_DELETION_STATUS.DELETING,
            attachmentFiles: [],
        } as never);

        await expect(getFileForDeletion(11)).resolves.toEqual({
            id: "11",
            originalFileName: "doc.pdf",
            storagePath: "storage/documents/doc.pdf",
            userId: "7",
            deletionStatus: FILE_DELETION_STATUS.DELETING,
            attachmentFiles: [],
        });

        expect(mockedFindFirst).toHaveBeenCalledWith({
            where: {
                id: 11,
                deletionStatus: {
                    in: [
                        FILE_DELETION_STATUS.ACTIVE,
                        FILE_DELETION_STATUS.DELETING,
                    ],
                },
            },
            select: {
                id: true,
                originalFileName: true,
                storagePath: true,
                userId: true,
                deletionStatus: true,
                attachmentFiles: {
                    take: 101,
                    select: {
                        filePath: true,
                        fileSize: true,
                    },
                },
            },
        });
    });

    it.each([-1, NaN, 0.5])("rejects invalid attachment size %s", async fileSize => {
        mockedFindFirst.mockResolvedValue({ ...file, fileSize: BigInt(1), attachmentFiles: [{ fileSize }] } as never);
        await expect(markFileDeleting(11, 7)).rejects.toThrow("INVALID_ATTACHMENT_SIZE");
        expect(mockedUpdateMany).not.toHaveBeenCalled();
    });
});
