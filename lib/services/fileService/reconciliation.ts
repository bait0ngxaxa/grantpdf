import {
    deletionTime,
    type DeletionClock,
    DeletionBlocked,
    type DeletionBlockReason,
    RETENTION,
    RETRY,
    REVIEW,
} from "./deletionState";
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

type FileOutcome =
    | { kind: "completed" }
    /** Finished, purged or rescheduled by another worker, or deferred for retention. */
    | { kind: "handled" }
    | { kind: "unresolved"; reason: DeletionBlockReason };

interface CurrentState {
    ownerExists: bigint | number;
    /** Null when the file row is gone. */
    fileOwner: number | null;
    deletionStatus: string | null;
    marker: string | null;
    rescheduled: bigint | number;
}

/**
 * Explains a selected file that this run could not finalize. One statement
 * reads the file and its expected owner, so a concurrent purge is seen either
 * completely or not at all.
 *
 * Selection only takes files without a schedule or due by `selectedAt`. A later
 * schedule was therefore set by someone else during this batch, even if it has
 * become due since. MySQL compares it, as a Date would drop microseconds.
 */
async function explainUnfinished(
    { id, userId }: DeletingFileCandidate,
    selectedAt: Date,
): Promise<FileOutcome> {
    const [state] = await prisma.$queryRaw<CurrentState[]>`
        SELECT u.id IS NOT NULL AS ownerExists, f.userId AS fileOwner,
        f.deletion_status AS deletionStatus, f.deletion_last_error AS marker,
        COALESCE(f.deletion_next_attempt_at > ${selectedAt}, 0) AS rescheduled
        FROM (SELECT 1) AS candidate
        LEFT JOIN User u ON u.id = ${userId}
        LEFT JOIN UserFile f ON f.id = ${id}`;
    if (state.fileOwner === null) {
        // Finalized rows are kept. Only an account purge removes them.
        return state.ownerExists
            ? { kind: "unresolved", reason: "FILE_RECORD_MISSING" }
            : { kind: "handled" };
    }
    if (state.fileOwner !== userId) {
        return { kind: "unresolved", reason: "FILE_OWNER_CHANGED" };
    }
    const rescheduled =
        state.deletionStatus === FILE_DELETION_STATUS.DELETING &&
        (state.marker === RETRY || state.marker === RETENTION) &&
        Boolean(state.rescheduled);
    return state.deletionStatus === FILE_DELETION_STATUS.DELETED || rescheduled
        ? { kind: "handled" }
        : { kind: "unresolved", reason: "FINAL_STATE_CHANGED" };
}

async function reconcileFile(
    candidate: DeletingFileCandidate,
    clock: DeletionClock | undefined,
    selectedAt: Date,
): Promise<FileOutcome> {
    const { id, userId } = candidate;
    try {
        const file = await loadAdmittedFile(id, userId, clock);
        if (file) {
            await removeStoredFilePaths(file);
            const finalized = await markFileDeleted(id, userId, clock);
            if (finalized !== false) return { kind: finalized ? "completed" : "handled" };
        }
    } catch (error) {
        const accountGone =
            error instanceof DeletionBlocked && error.reason === "USER_UNAVAILABLE";
        if (!accountGone) throw error;
    }
    return explainUnfinished(candidate, selectedAt);
}

function logFailure(fileId: number, reason: DeletionBlockReason | "TRANSIENT"): void {
    console.error("File deletion reconciliation failed:", { fileId, reason });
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
            const outcome = await reconcileFile(candidate, clock, now);
            if (outcome.kind === "completed") completed += 1;
            if (outcome.kind === "unresolved") {
                // The row is gone, foreign or in a state nobody can explain. Report
                // it without a retry marker, which would alter the evidence.
                failed += 1;
                logFailure(candidate.id, outcome.reason);
            }
        } catch (error: unknown) {
            failed += 1;
            await scheduleFileDeletionRetry(
                candidate.id,
                candidate.userId,
                error,
                clock,
                now,
            ).catch(() => {
                console.error("Failed to schedule file deletion retry:", {
                    fileId: candidate.id,
                });
            });
            logFailure(candidate.id, error instanceof DeletionBlocked ? error.reason : "TRANSIENT");
        }
    }

    return { scanned: candidates.length, completed, failed };
}
