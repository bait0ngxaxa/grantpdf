import { deletionTime, type DeletionClock, DeletionBlocked, REVIEW, RETRY, admitted } from "./deletionState";
import { prisma } from "@/lib/server/db";
import { FILE_DELETION_STATUS } from "@/lib/shared/constants";

const BASE_RETRY_DELAY_MS = 60 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

function getRetryDelayMs(completedAttempts: number): number {
    const exponent = Math.min(Math.max(0, completedAttempts), 10);
    return Math.min(
        BASE_RETRY_DELAY_MS * 2 ** exponent,
        MAX_RETRY_DELAY_MS,
    );
}

export async function scheduleFileDeletionRetry(
    id: number,
    userId: number,
    error: unknown,
    clock?: DeletionClock,
    selectedAt?: Date,
): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
        const file = await tx.userFile.findFirst({
            where: {
                id,
                userId,
                deletionStatus: FILE_DELETION_STATUS.DELETING,
            },
            select: { deletionAttempts: true, deletionLastError: true, deletionNextAttemptAt: true },
        });
        const now = deletionTime(clock);
        // A late failure cannot supersede a schedule newer than its batch.
        const cutoff = selectedAt && selectedAt < now ? selectedAt : now;
        if (!file || file.deletionLastError?.startsWith(REVIEW) ||
            (file.deletionNextAttemptAt && file.deletionNextAttemptAt > cutoff)) return false;

        const blocked = error instanceof DeletionBlocked;
        const nextAttemptAt = blocked ? null : new Date(
            now.getTime() + getRetryDelayMs(file.deletionAttempts),
        );
        const result = await tx.userFile.updateMany({
            where: {
                id,
                userId,
                deletionStatus: FILE_DELETION_STATUS.DELETING,
                deletionAttempts: file.deletionAttempts,
                deletionLastError: file.deletionLastError,
                OR: [{ deletionNextAttemptAt: null }, { deletionNextAttemptAt: { lte: cutoff } }],
            },
            data: {
                deletionAttempts: { increment: 1 },
                deletionNextAttemptAt: nextAttemptAt,
                deletionLastError: blocked ? REVIEW + error.message :
                    admitted(file.deletionLastError) ? RETRY : "UNVERIFIED_RETRY",
            },
        });

        return result.count === 1;
    });
}
