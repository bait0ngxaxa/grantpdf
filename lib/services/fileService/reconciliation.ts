import { admitted, deletionTime, type DeletionClock, DeletionBlocked, REVIEW } from "./deletionState";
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

/**
 * `scanned - completed - failed` files needed nothing from this run: deferred
 * for retention, rescheduled, or already finalized by another worker.
 */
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

/**
 * Another worker finalized the file, its account is gone, or the admitted work
 * is scheduled for later. Anything else is still unresolved.
 */
async function isHandledElsewhere(id: number): Promise<boolean> {
    const file = await prisma.userFile.findUnique({
        where: { id },
        select: {
            deletionStatus: true,
            deletionLastError: true,
            deletionNextAttemptAt: true,
        },
    });
    if (!file || file.deletionStatus === FILE_DELETION_STATUS.DELETED) return true;
    return (
        file.deletionStatus === FILE_DELETION_STATUS.DELETING &&
        admitted(file.deletionLastError) &&
        file.deletionNextAttemptAt !== null
    );
}

/** Returns whether this run finalized the file. Throws when it stays unresolved. */
async function reconcileFile(
    { id, userId }: DeletingFileCandidate,
    clock: DeletionClock | undefined,
): Promise<boolean> {
    try {
        const file = await loadAdmittedFile(id, userId, clock);
        if (file) {
            await removeStoredFilePaths(file);
            const finalized = await markFileDeleted(id, userId, clock);
            if (finalized !== false) return finalized === true;
        }
    } catch (error) {
        const accountGone =
            error instanceof DeletionBlocked && error.reason === "USER_UNAVAILABLE";
        if (!accountGone) throw error;
    }
    if (await isHandledElsewhere(id)) return false;
    throw new DeletionBlocked("FINAL_STATE_CHANGED");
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
            if (await reconcileFile(candidate, clock)) completed += 1;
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
