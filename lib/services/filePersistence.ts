import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { publicApiError } from "@/lib/shared/http/apiError";
import { IDEMPOTENCY_CODES, USER_LIFECYCLE_STATUS } from "@/lib/shared/constants";

export function fileSizeBytes(size: number): bigint {
    if (!Number.isSafeInteger(size) || size <= 0) throw Error("INVALID_FILE_SIZE");
    return BigInt(size);
}

export class StorageCommitUnknown extends Error {
    readonly kind = "public_api_error";
    readonly status = 503;
    readonly code = IDEMPOTENCY_CODES.COMMIT_UNKNOWN;
    readonly publicMessage = "ยังยืนยันผลการบันทึกไม่ได้ กรุณาตรวจสอบรายการก่อนลองอีกครั้ง";
}

export async function persistStorage<T>(
    operation: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
    let readyToCommit = false;
    try {
        return await prisma.$transaction(async tx => {
            const result = await operation(tx);
            readyToCommit = true;
            return result;
        });
    } catch (error) {
        if (!readyToCommit) throw error;
        console.error("STORAGE_COMMIT_OUTCOME_UNKNOWN");
        throw new StorageCommitUnknown("STORAGE_COMMIT_OUTCOME_UNKNOWN");
    }
}

// The preliminary read only determines lock order. Even a pre-existing RR
// snapshot (contract allocation) cannot authorize a write.
export async function lockFileAccess(
    tx: Prisma.TransactionClient, userId: number, projectId: number | null,
    ownerHint?: number,
): Promise<void> {
    const denied = publicApiError(409, "สิทธิ์หรือสถานะโครงการเปลี่ยนแปลง กรุณาตรวจสอบอีกครั้ง");
    const project = ownerHint !== undefined ? { userId: ownerHint } : projectId === null ? null : await tx.project.findUnique({
        where: { id: projectId }, select: { userId: true },
    });
    const owner = project?.userId ?? userId;
    for (const id of [...new Set([userId, owner])].sort((a, b) => a - b)) {
        const users = await tx.$queryRaw<{ id: number }[]>`
            SELECT id FROM User WHERE id = ${id} AND deleted_at IS NULL
            AND status = ${USER_LIFECYCLE_STATUS.ACTIVE} FOR UPDATE`;
        if (users.length !== 1) throw denied;
    }
    if (projectId === null) return;
    if (!project) throw denied;
    const current = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM Project WHERE id = ${projectId} AND deleted_at IS NULL
        AND userId = ${owner} AND (userId = ${userId} OR allowCoOwners = 1) FOR UPDATE`;
    if (!current.length) throw denied;
    if (owner !== userId) {
        const membership = await tx.$queryRaw<{ id: number }[]>`
            SELECT id FROM ProjectCoOwner WHERE projectId = ${projectId}
            AND coOwnerUserId = ${userId} FOR UPDATE`;
        if (!membership.length) throw denied;
    }
}
