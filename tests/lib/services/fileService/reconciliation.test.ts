import { beforeEach, describe, expect, it, vi } from "vitest";
import { FILE_DELETION_STATUS } from "@/lib/shared/constants";

const mocks = vi.hoisted(() => ({
    findMany: vi.fn(),
    unlink: vi.fn(),
    markFileDeleted: vi.fn(),
    scheduleFileDeletionRetry: vi.fn(),
}));

vi.mock("@/lib/server/db", () => ({
    prisma: {
        userFile: {
            findMany: mocks.findMany,
        },
    },
}));

vi.mock("fs/promises", () => ({
    default: {
        lstat: async () => ({ isFile: () => true, isDirectory: () => true, nlink: 1 }),
        unlink: mocks.unlink,
    },
    unlink: mocks.unlink,
    lstat: async () => ({ isFile: () => true, isDirectory: () => true, nlink: 1 }),
}));

vi.mock("@/lib/server/storage", () => ({
    STORAGE_ROOT: "/storage",
    getFullPathFromStoragePath: (raw: string) => "/" + raw,
}));

vi.mock("@/lib/services/fileService/admission", () => ({
    markFileDeleted: mocks.markFileDeleted,
    loadAdmittedFile: async () => (await mocks.findMany())[0],
}));

vi.mock("@/lib/services/fileService/deletionRetry", () => ({
    scheduleFileDeletionRetry: mocks.scheduleFileDeletionRetry,
}));

import { prisma } from "@/lib/server/db";
import { markFileDeleted } from "@/lib/services/fileService/admission";
import { reconcileDeletingFiles } from "@/lib/services/fileService/reconciliation";

const mockedFindMany = vi.mocked(prisma.userFile.findMany);
const mockedUnlink = vi.mocked(mocks.unlink);
const mockedMarkFileDeleted = vi.mocked(markFileDeleted);

describe("file deletion reconciliation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockedFindMany.mockResolvedValue([]);
        mockedUnlink.mockResolvedValue(undefined);
        mockedMarkFileDeleted.mockResolvedValue(true);
        mocks.scheduleFileDeletionRetry.mockResolvedValue(true);
    });

    it("retries stale deleting files and finalizes them after storage cleanup", async () => {
        mockedFindMany.mockResolvedValue([
            {
                id: 11,
                userId: 7,
                storagePath: "storage/documents/doc.pdf",
                updated_at: new Date("2026-07-20T00:00:00.000Z"),
                attachmentFiles: [
                    {
                        filePath: "storage/attachments/copied.pdf",
                        fileSize: 128,
                    },
                ],
            },
        ] as never);

        const result = await reconcileDeletingFiles({
            now: new Date("2026-07-20T01:00:00.000Z"),
            staleAfterMs: 5 * 60 * 1000,
            limit: 10,
        });

        expect(result).toEqual({ scanned: 1, completed: 1, failed: 0 });
        expect(mockedFindMany).toHaveBeenCalledWith({
            where: {
                deletionStatus: FILE_DELETION_STATUS.DELETING,
                AND: { OR: [{ deletionLastError: null }, { deletionLastError: { not: { startsWith: "REVIEW:" } } }] },
                OR: [
                    {
                        deletionNextAttemptAt: {
                            lte: new Date("2026-07-20T01:00:00.000Z"),
                        },
                    },
                    {
                        deletionNextAttemptAt: null,
                        OR: [
                            {
                                updated_at: {
                                    lte: new Date("2026-07-20T00:55:00.000Z"),
                                },
                            },
                            { updated_at: null },
                        ],
                    },
                ],
            },
            orderBy: { updated_at: "asc" },
            take: 10,
            select: {
                id: true,
                userId: true,
            },
        });
        expect(mockedUnlink).toHaveBeenNthCalledWith(
            1,
            "/storage/documents/doc.pdf",
        );
        expect(mockedUnlink).toHaveBeenNthCalledWith(
            2,
            "/storage/attachments/copied.pdf",
        );
        expect(mockedMarkFileDeleted).toHaveBeenCalledWith(11, 7, new Date("2026-07-20T01:00:00.000Z"));
        expect(mocks.scheduleFileDeletionRetry).not.toHaveBeenCalled();
    });

    it("can reconcile only files owned by a purging user", async () => {
        await reconcileDeletingFiles({ userId: 7 });

        expect(mockedFindMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ userId: 7 }),
            }),
        );
    });

    it("keeps failed deletions retryable without finalizing them", async () => {
        mockedFindMany.mockResolvedValue([
            {
                id: 12,
                userId: 8,
                storagePath: "storage/documents/blocked.pdf",
                updated_at: new Date("2026-07-20T00:00:00.000Z"),
                attachmentFiles: [],
            },
        ] as never);
        mockedUnlink.mockRejectedValueOnce(
            Object.assign(new Error("EACCES"), { code: "EACCES" }),
        );

        const result = await reconcileDeletingFiles({
            now: new Date("2026-07-20T01:00:00.000Z"),
        });

        expect(result).toEqual({ scanned: 1, completed: 0, failed: 1 });
        expect(mockedMarkFileDeleted).not.toHaveBeenCalled();
        expect(mocks.scheduleFileDeletionRetry).toHaveBeenCalledWith(
            12,
            8,
            expect.objectContaining({ code: "EACCES" }),
            new Date("2026-07-20T01:00:00.000Z"),
            new Date("2026-07-20T01:00:00.000Z"),
        );
    });

    it("finalizes when storage was already removed by an interrupted attempt", async () => {
        mockedFindMany.mockResolvedValue([
            {
                id: 13,
                userId: 9,
                storagePath: "storage/documents/already-removed.pdf",
                updated_at: new Date("2026-07-20T00:00:00.000Z"),
                attachmentFiles: [],
            },
        ] as never);
        mockedUnlink.mockRejectedValueOnce(
            Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
        );

        const result = await reconcileDeletingFiles({
            now: new Date("2026-07-20T01:00:00.000Z"),
        });

        expect(result).toEqual({ scanned: 1, completed: 1, failed: 0 });
        expect(mockedMarkFileDeleted).toHaveBeenCalledWith(13, 9, new Date("2026-07-20T01:00:00.000Z"));
    });

    it("retries later when quota or final database transition fails", async () => {
        mockedFindMany.mockResolvedValue([
            {
                id: 14,
                userId: 10,
                storagePath: "storage/documents/finalize-failed.pdf",
                updated_at: new Date("2026-07-20T00:00:00.000Z"),
                attachmentFiles: [],
            },
        ] as never);
        mockedMarkFileDeleted.mockRejectedValueOnce(
            new Error("STORAGE_QUOTA_RELEASE_FAILED"),
        );

        const result = await reconcileDeletingFiles({
            now: new Date("2026-07-20T01:00:00.000Z"),
        });

        expect(result).toEqual({ scanned: 1, completed: 0, failed: 1 });
        expect(mockedUnlink).toHaveBeenCalledOnce();
        expect(mockedMarkFileDeleted).toHaveBeenCalledWith(14, 10, new Date("2026-07-20T01:00:00.000Z"));
        expect(mocks.scheduleFileDeletionRetry).toHaveBeenCalledWith(
            14,
            10,
            expect.any(Error),
            new Date("2026-07-20T01:00:00.000Z"),
            new Date("2026-07-20T01:00:00.000Z"),
        );
    });

    it("records retry scheduling failure after a partial unlink", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        mockedFindMany.mockResolvedValue([{
            id: 15, userId: 1, storagePath: "storage/documents/a",
            attachmentFiles: [{ filePath: "storage/attachments/b", fileSize: 5 }],
        }] as never);
        mockedUnlink.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("IO"));
        mocks.scheduleFileDeletionRetry.mockRejectedValueOnce(new Error("DB"));
        expect((await reconcileDeletingFiles()).failed).toBe(1);
        expect(mockedUnlink).toHaveBeenCalledTimes(2);
        expect(mockedMarkFileDeleted).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith("Failed to schedule file deletion retry:", { fileId: 15 });
        log.mockRestore();
    });
});
