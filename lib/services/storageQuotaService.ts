import type { Prisma } from "@prisma/client";
import {
    STORAGE_QUOTA,
    USER_LIFECYCLE_STATUS,
} from "@/lib/shared/constants";
import { DeletionBlocked } from "./fileService/deletionState";

/**
 * Required on purpose: a balance may only change in the transaction that also
 * writes the file metadata it accounts for.
 */
type StorageQuotaClient = Pick<Prisma.TransactionClient, "user">;

/**
 * Callers skip the balance update for an empty set of bytes. Reaching this with
 * zero or a malformed size is a programming error, never a full quota.
 */
function toStorageBytes(bytes: number | bigint): bigint {
    if (
        (typeof bytes === "number" && !Number.isSafeInteger(bytes)) ||
        bytes <= 0
    ) {
        throw new RangeError("INVALID_STORAGE_BYTES");
    }
    return BigInt(bytes);
}

/** Returns false only when the account is unavailable or the quota is full. */
export async function reserveStorageQuota(
    userId: number,
    bytes: number,
    client: StorageQuotaClient,
): Promise<boolean> {
    const requestedBytes = toStorageBytes(bytes);
    if (requestedBytes > STORAGE_QUOTA.MAX_BYTES) return false;

    const result = await client.user.updateMany({
        where: {
            id: userId,
            status: USER_LIFECYCLE_STATUS.ACTIVE,
            deletedAt: null,
            storageUsedBytes: {
                lte: STORAGE_QUOTA.MAX_BYTES - requestedBytes,
            },
        },
        data: {
            storageUsedBytes: {
                increment: requestedBytes,
            },
        },
    });

    return result.count === 1;
}

/**
 * Throws instead of clamping when the balance cannot cover the release, so the
 * surrounding transaction rolls back and the drift stays visible for review.
 */
export async function releaseStorageQuota(
    userId: number,
    bytes: number | bigint,
    client: StorageQuotaClient,
): Promise<void> {
    const requestedBytes = toStorageBytes(bytes);

    const result = await client.user.updateMany({
        where: {
            id: userId,
            storageUsedBytes: {
                gte: requestedBytes,
            },
        },
        data: {
            storageUsedBytes: {
                decrement: requestedBytes,
            },
        },
    });

    if (result.count !== 1) {
        throw new DeletionBlocked("STORAGE_QUOTA_RELEASE_FAILED");
    }
}
