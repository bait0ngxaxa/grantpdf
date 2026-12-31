import { lockStorageUser } from "../fileService/admission";
import { DeletionBlocked } from "../fileService/deletionState";
import { prisma } from "@/lib/server/db";
import { toPrismaJsonValue } from "@/lib/server/audit/auditUtils";
import {
    FILE_DELETION_STATUS,
    USER_LIFECYCLE_STATUS,
} from "@/lib/shared/constants";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import {
    markUserFilesDeleting,
    reconcileDeletingFiles,
    type FileDeletionReconciliationResult,
} from "@/lib/services/fileService";
import {
    assertPurgeDue,
    buildNoSharedProjectDataWhere,
    findUserPurgeBlockers,
    type UserPurgeBlockers,
} from "./purgeBlockers";
import { findPurgeCandidates, type PurgeSchedule } from "./purgeCandidates";
import { createPurgeLogBudget, purgeErrorCode } from "./purgeLog";
import {
    COUNTER_BY_OUTCOME,
    emptyPurgeCounts,
    OUTCOME_BY_REASON,
    USER_PURGE_OUTCOME,
    type UserPurgeOutcome,
    type UserPurgeResult,
} from "./purgeOutcomes";

const DEFAULT_PURGE_LIMIT = 100;
const MAX_PURGE_LIMIT = 500;
const PURGE_FILE_BATCH_LIMIT = 500;

export interface UserPurgeOptions {
    now?: Date;
    /** Scan budget: accounts examined per run, 100 by default and 500 at most. */
    limit?: number;
    /** Processing budget: accounts that reach file and account deletion. Defaults to `limit`. */
    processLimit?: number;
    /** Rotation state. Runs in one process share the default one. */
    schedule?: PurgeSchedule;
}

type ShouldLog = ReturnType<typeof createPurgeLogBudget>;

const processSchedule: PurgeSchedule = { last: null };

function normalizeLimit(limit: number | undefined, fallback: number): number {
    if (limit === undefined || Number.isNaN(limit)) return fallback;
    return Math.min(Math.max(1, Math.trunc(limit)), MAX_PURGE_LIMIT);
}

/** Locks User before Project, then decides everything again from current rows. */
async function hardDeleteUserIfReady(
    userId: number,
    now: Date,
): Promise<UserPurgeOutcome> {
    return prisma.$transaction(async (tx) => {
        await lockStorageUser(tx, userId);
        await tx.$queryRaw`SELECT id FROM Project WHERE userId = ${userId} ORDER BY id FOR UPDATE`;
        await assertPurgeDue(tx, userId, now);
        const result = await tx.user.deleteMany({
            where: {
                id: userId,
                status: USER_LIFECYCLE_STATUS.DELETED,
                deletedAt: { not: null },
                purgeAfter: { lte: now },
                files: {
                    none: {
                        deletionStatus: {
                            not: FILE_DELETION_STATUS.DELETED,
                        },
                    },
                },
                AND: buildNoSharedProjectDataWhere(userId),
            },
        });
        if (result.count !== 1) {
            const pendingFiles = await tx.userFile.count({
                where: {
                    userId,
                    deletionStatus: { not: FILE_DELETION_STATUS.DELETED },
                },
            });
            if (pendingFiles > 0) return USER_PURGE_OUTCOME.WAITING_FOR_FILES;
            throw new DeletionBlocked("PURGE_RELATIONSHIP_OR_STATE");
        }

        await tx.auditLog.create({
            data: {
                action: "USER_PURGE",
                outcome: "success",
                actorUserId: null,
                actorEmail: null,
                targetType: "user",
                targetId: userId.toString(),
                details: toPrismaJsonValue({ reason: "retention_expired" }),
            },
        });

        return USER_PURGE_OUTCOME.PURGED;
    });
}

function logSharedProjectBlocker(
    userId: number,
    blockers: UserPurgeBlockers,
    shouldLog: ShouldLog,
): void {
    if (!shouldLog(userId, JSON.stringify(blockers))) return;
    console.warn("User purge blocked by shared project data", {
        userId,
        projectIds: blockers.projectIds,
        hasCoOwners: blockers.hasCoOwners,
        hasForeignFiles: blockers.hasForeignFiles,
        hasForeignReports: blockers.hasForeignReports,
    });
}

async function isBlockedBySharedProject(
    userId: number,
    shouldLog: ShouldLog,
): Promise<boolean> {
    const blockers = await findUserPurgeBlockers(userId);
    if (blockers.blocked) logSharedProjectBlocker(userId, blockers, shouldLog);
    return blockers.blocked;
}

async function processUser(
    userId: number,
    frozenTime: Date | undefined,
    now: Date,
    shouldLog: ShouldLog,
    recordFiles: (result: FileDeletionReconciliationResult) => void,
): Promise<UserPurgeOutcome> {
    try {
        await markUserFilesDeleting(userId, now);
        // Recorded at once, so a later failure of this account cannot hide it.
        const reconciliation = await reconcileDeletingFiles({
            userId,
            now: frozenTime,
            limit: PURGE_FILE_BATCH_LIMIT,
        });
        recordFiles(reconciliation);
        // A failed reconciliation may have lost a row, even if no live row remains.
        if (reconciliation.failed) return USER_PURGE_OUTCOME.WAITING_FOR_FILES;

        const outcome = await hardDeleteUserIfReady(userId, now);
        if (outcome === USER_PURGE_OUTCOME.PURGED) return outcome;
        return (await isBlockedBySharedProject(userId, shouldLog))
            ? USER_PURGE_OUTCOME.BLOCKED_BY_SHARED_PROJECT
            : outcome;
    } catch (error) {
        if (!(error instanceof DeletionBlocked)) throw error;
        const outcome = OUTCOME_BY_REASON[error.reason];
        if (
            outcome !== USER_PURGE_OUTCOME.ALREADY_PURGED &&
            shouldLog(userId, error.reason)
        ) {
            console.warn("USER_PURGE_BLOCKED", {
                userId,
                outcome,
                reason: error.reason,
            });
        }
        return outcome;
    }
}

/** Reads one indexed row. Losing this hint must not fail a finished run. */
async function findOldestDueAge(now: Date): Promise<number | null> {
    try {
        const oldest = await prisma.user.findFirst({
            where: {
                status: USER_LIFECYCLE_STATUS.DELETED,
                deletedAt: { not: null },
                purgeAfter: { lte: now },
            },
            orderBy: { purgeAfter: "asc" },
            select: { purgeAfter: true },
        });
        if (!oldest?.purgeAfter) return null;
        return Math.floor((now.getTime() - oldest.purgeAfter.getTime()) / 1000);
    } catch (error) {
        console.error("USER_PURGE_BACKLOG_UNKNOWN", { code: purgeErrorCode(error) });
        return null;
    }
}

export async function purgeDeletedUsers(
    options: UserPurgeOptions = {},
): Promise<UserPurgeResult> {
    const now = options.now ?? new Date();
    const limit = normalizeLimit(options.limit, DEFAULT_PURGE_LIMIT);
    const processLimit = normalizeLimit(options.processLimit, limit);
    const schedule = options.schedule ?? processSchedule;
    const page = await findPurgeCandidates(now, limit, schedule.last);
    const shouldLog = createPurgeLogBudget();
    const counts = emptyPurgeCounts();
    const files: FileDeletionReconciliationResult = { scanned: 0, completed: 0, failed: 0 };
    const recordFiles = (result: FileDeletionReconciliationResult): void => {
        files.scanned += result.scanned;
        files.completed += result.completed;
        files.failed += result.failed;
    };
    const purgedUserIds: number[] = [];
    let scanned = 0;
    let processed = 0;

    for (const candidate of page.candidates) {
        if (processed >= processLimit) break;
        // Move on first, so no outcome of this account can hold back the next.
        schedule.last = candidate;
        scanned += 1;
        const { id: userId } = candidate;
        let outcome: UserPurgeOutcome;
        try {
            if (await isBlockedBySharedProject(userId, shouldLog)) {
                outcome = USER_PURGE_OUTCOME.BLOCKED_BY_SHARED_PROJECT;
            } else {
                processed += 1;
                outcome = await processUser(userId, options.now, now, shouldLog, recordFiles);
            }
        } catch (error) {
            outcome = USER_PURGE_OUTCOME.FAILED;
            const code = purgeErrorCode(error);
            if (shouldLog(userId, `failed:${code}`)) {
                console.error("USER_PURGE_FAILED", { userId, code });
            }
        }
        counts[COUNTER_BY_OUTCOME[outcome]] += 1;
        if (outcome === USER_PURGE_OUTCOME.PURGED) purgedUserIds.push(userId);
    }

    if (purgedUserIds.length > 0) {
        // The accounts are gone. A stale cache entry expires by itself.
        await invalidateDashboardStats(purgedUserIds).catch((error: unknown) => {
            console.error("USER_PURGE_CACHE_FAILED", { code: purgeErrorCode(error) });
        });
    }

    return {
        scanned,
        processed,
        ...counts,
        fileReconciliation: files,
        scanBudgetExhausted: page.more && scanned === limit,
        moreCandidates: page.more || scanned < page.candidates.length,
        oldestDueAgeSeconds: await findOldestDueAge(now),
    };
}
