import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/db", () => ({
    prisma: {
        user: {
            updateMany: vi.fn(),
        },
    },
}));

import { prisma } from "@/lib/server/db";
import { STORAGE_QUOTA } from "@/lib/shared/constants";
import {
    releaseStorageQuota,
    reserveStorageQuota,
} from "@/lib/services/storageQuotaService";

const mockedUpdateMany = vi.mocked(prisma.user.updateMany);

describe("storage quota reservation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("atomically rejects a reservation that would exceed the quota", async () => {
        mockedUpdateMany.mockResolvedValue({ count: 0 });

        const reserved = await reserveStorageQuota(7, 128, prisma);

        expect(reserved).toBe(false);
        expect(mockedUpdateMany).toHaveBeenCalledWith({
            where: {
                id: 7,
                status: "active",
                deletedAt: null,
                storageUsedBytes: {
                    lte: STORAGE_QUOTA.MAX_BYTES - BigInt(128),
                },
            },
            data: {
                storageUsedBytes: {
                    increment: BigInt(128),
                },
            },
        });
    });

    it("releases a reservation when persistence fails", async () => {
        mockedUpdateMany.mockResolvedValue({ count: 1 });

        await releaseStorageQuota(7, 128, prisma);

        expect(mockedUpdateMany).toHaveBeenCalledWith({
            where: {
                id: 7,
                storageUsedBytes: {
                    gte: BigInt(128),
                },
            },
            data: {
                storageUsedBytes: {
                    decrement: BigInt(128),
                },
            },
        });
    });

    it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, BigInt(0), BigInt(-1)])(
        "rejects invalid release %s instead of reporting success",
        async (bytes) => {
            await expect(releaseStorageQuota(7, bytes, prisma)).rejects.toThrow("INVALID_STORAGE_BYTES");
            expect(mockedUpdateMany).not.toHaveBeenCalled();
        },
    );

    it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
        "does not disguise invalid reservation %s as a full quota",
        async (bytes) => {
            await expect(reserveStorageQuota(7, bytes, prisma)).rejects.toThrow("INVALID_STORAGE_BYTES");
            expect(mockedUpdateMany).not.toHaveBeenCalled();
        },
    );

    it("refuses one file larger than the whole quota without touching the balance", async () => {
        const bytes = Number(STORAGE_QUOTA.MAX_BYTES) + 1;
        await expect(reserveStorageQuota(7, bytes, prisma)).resolves.toBe(false);
        expect(mockedUpdateMany).not.toHaveBeenCalled();
    });

    it("keeps aggregate releases exact beyond the safe integer range", async () => {
        mockedUpdateMany.mockResolvedValue({ count: 1 });
        const bytes = BigInt("9007199254740993");
        await releaseStorageQuota(7, bytes, prisma);
        expect(mockedUpdateMany).toHaveBeenCalledWith({
            where: { id: 7, storageUsedBytes: { gte: bytes } },
            data: { storageUsedBytes: { decrement: bytes } },
        });
    });

    it("fails instead of clamping when the balance cannot cover a release", async () => {
        mockedUpdateMany.mockResolvedValue({ count: 0 });
        await expect(releaseStorageQuota(7, 70, prisma)).rejects.toMatchObject({
            reason: "STORAGE_QUOTA_RELEASE_FAILED",
        });
    });
});
