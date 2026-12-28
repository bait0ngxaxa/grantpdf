import { deletionTime, DeletionBlocked, REVIEW } from "./deletionState";
import { prisma } from "@/lib/server/db";
import { FILE_DELETION_STATUS } from "@/lib/shared/constants";
import { loadAdmittedFile, markFileDeleted } from "./admission";
import { removeStoredFilePaths } from "./deletionStorage";
import { scheduleFileDeletionRetry } from "./deletionRetry";

const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;
const DEFAULT_BATCH_LIMIT = 100;
const MAX_BATCH_LIMIT = 500;

export interface FileDeletionReconciliationOptions {
    // now freezes time unless clock supplies advancing decisions after selection.
    now?: Date;
    clock?: () => Date;
    staleAfterMs?: number;
    limit?: number;
    userId?: number;
}

export interface FileDeletionReconciliationResult {
    scanned: number;
    completed: number;
    failed: number;
}

interface DeletingFileCandidate {
    id: number;
    userId: number;
}

function normalizeBatchLimit(limit?: number): number {
    if (limit === undefined) return DEFAULT_BATCH_LIMIT;
    return Math.min(Math.max(1, Math.trunc(limit)), MAX_BATCH_LIMIT);
}

function getStaleCutoff(now: Date, staleAfterMs?: number): Date {
    const age =
        staleAfterMs === undefined || !Number.isFinite(staleAfterMs)
            ? DEFAULT_STALE_AFTER_MS
            : Math.max(0, staleAfterMs);
    return new Date(now.getTime() - age);
}

async function findDeletingFiles(
    now: Date,
    cutoff: Date,
    limit: number,
    userId?: number,
): Promise<DeletingFileCandidate[]> {
    return prisma.userFile.findMany({
        where: {
            ...(userId === undefined ? {} : { userId }),
            deletionStatus: FILE_DELETION_STATUS.DELETING,
            AND: { OR: [{ deletionLastError: null }, { deletionLastError: { not: { startsWith: REVIEW } } }] },
            OR: [
                { deletionNextAttemptAt: { lte: now } },
                {
                    deletionNextAttemptAt: null,
                    OR: [
                        { updated_at: { lte: cutoff } },
                        { updated_at: null },
                    ],
                },
            ],
        },
        orderBy: { updated_at: "asc" },
        take: limit,
        select: {
            id: true,
            userId: true,
        },
    });
}

export async function reconcileDeletingFiles(
    options: FileDeletionReconciliationOptions = {},
): Promise<FileDeletionReconciliationResult> {
    const now = deletionTime(options.now ?? options.clock);
    const clock = options.clock ?? options.now;
    const cutoff = getStaleCutoff(now, options.staleAfterMs);
    const candidates = await findDeletingFiles(
        now,
        cutoff,
        normalizeBatchLimit(options.limit),
        options.userId,
    );
    let completed = 0;
    let failed = 0;

    for (const candidate of candidates) {
        try {
            const file = await loadAdmittedFile(candidate.id, candidate.userId, clock);
            if (!file) continue;
            await removeStoredFilePaths(file);
            const result = await markFileDeleted(candidate.id, candidate.userId, clock);
            if (result === null) continue;
            if (result) {
                completed += 1;
            } else {
                failed += 1;
            }
        } catch (error: unknown) {
            failed += 1;
            await scheduleFileDeletionRetry(
                candidate.id,
                error,
                clock,
                now,
            ).catch(() => {
                console.error("Failed to schedule file deletion retry:", {
                    fileId: candidate.id,
                });
            });
            console.error("File deletion reconciliation failed:", {
                fileId: candidate.id,
                reason: error instanceof DeletionBlocked ? error.message : "TRANSIENT",
            });
        }
    }

    return { scanned: candidates.length, completed, failed };
}
