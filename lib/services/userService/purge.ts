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
} from "@/lib/services/fileService";
import {
    buildNoSharedProjectDataWhere,
    findUserPurgeBlockers,
    type UserPurgeBlockers,
} from "./purgeBlockers";

const DEFAULT_PURGE_LIMIT = 100;
const MAX_PURGE_LIMIT = 500;
const PURGE_FILE_BATCH_LIMIT = 500;

const USER_PURGE_OUTCOME = {
    PURGED: "purged",
    WAITING_FOR_FILES: "waiting_for_files",
    BLOCKED_BY_SHARED_PROJECT: "blocked_by_shared_project",
} as const;

export type UserPurgeOutcome =
    (typeof USER_PURGE_OUTCOME)[keyof typeof USER_PURGE_OUTCOME];

export interface UserPurgeOptions {
    now?: Date;
    limit?: number;
}

export interface UserPurgeResult {
    scanned: number;
    purged: number;
    waitingForFiles: number;
    blockedBySharedProjects: number;
    failed: number;
}

function normalizeLimit(limit?: number): number {
    if (limit === undefined) return DEFAULT_PURGE_LIMIT;
    return Math.min(Math.max(1, Math.trunc(limit)), MAX_PURGE_LIMIT);
}

async function findDueDeletedUsers(
    now: Date,
    limit: number,
): Promise<Array<{ id: number }>> {
    return prisma.user.findMany({
        where: {
            status: USER_LIFECYCLE_STATUS.DELETED,
            deletedAt: { not: null },
            purgeAfter: { lte: now },
        },
        orderBy: { purgeAfter: "asc" },
        take: limit,
        select: { id: true },
    });
}

async function hardDeleteUserIfReady(
    userId: number,
    now: Date,
): Promise<boolean> {
    const deleted = await prisma.$transaction(async (tx) => {
        await lockStorageUser(tx, userId);
        await tx.$queryRaw`SELECT id FROM Project WHERE userId = ${userId} ORDER BY id FOR UPDATE`;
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
                storageUsedBytes: BigInt(0),
                AND: buildNoSharedProjectDataWhere(userId),
            },
        });
        if (result.count !== 1) return false;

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

        return true;
    });

    return deleted;
}

const lastWarning = new Map<number, { reason: string; at: number }>();

function shouldWarn(userId: number, reason: string): boolean {
    const previous = lastWarning.get(userId);
    const at = Date.now();
    if (previous?.reason === reason && at - previous.at < 3600000) return false;
    if (lastWarning.size >= MAX_PURGE_LIMIT) lastWarning.clear();
    lastWarning.set(userId, { reason, at });
    return true;
}

function logSharedProjectBlocker(
    userId: number,
    blockers: UserPurgeBlockers,
): void {
    if (!shouldWarn(userId, JSON.stringify(blockers))) return;
    console.warn("User purge blocked by shared project data", {
        userId,
        projectIds: blockers.projectIds,
        hasCoOwners: blockers.hasCoOwners,
        hasForeignFiles: blockers.hasForeignFiles,
        hasForeignReports: blockers.hasForeignReports,
    });
}

async function purgeOneUser(
    userId: number,
    frozenTime: Date | undefined,
    now: Date,
): Promise<UserPurgeOutcome> {
    const blockers = await findUserPurgeBlockers(userId);
    if (blockers.blocked) {
        logSharedProjectBlocker(userId, blockers);
        return USER_PURGE_OUTCOME.BLOCKED_BY_SHARED_PROJECT;
    }

    try {
        await markUserFilesDeleting(userId, now);
    } catch (error) {
        if (!(error instanceof DeletionBlocked)) throw error;
        if (shouldWarn(userId, error.message)) {
            console.warn("USER_PURGE_BLOCKED", { userId, reason: error.message });
        }
        return USER_PURGE_OUTCOME.BLOCKED_BY_SHARED_PROJECT;
    }
    await reconcileDeletingFiles({
        userId,
        now: frozenTime,
        limit: PURGE_FILE_BATCH_LIMIT,
    });

    if (await hardDeleteUserIfReady(userId, now)) {
        return USER_PURGE_OUTCOME.PURGED;
    }

    const remainingBlockers = await findUserPurgeBlockers(userId);
    if (remainingBlockers.blocked) {
        logSharedProjectBlocker(userId, remainingBlockers);
        return USER_PURGE_OUTCOME.BLOCKED_BY_SHARED_PROJECT;
    }

    return USER_PURGE_OUTCOME.WAITING_FOR_FILES;
}

export async function purgeDeletedUsers(
    options: UserPurgeOptions = {},
): Promise<UserPurgeResult> {
    const now = options.now ?? new Date();
    const users = await findDueDeletedUsers(now, normalizeLimit(options.limit));
    const purgedUserIds: number[] = [];
    let waitingForFiles = 0;
    let blockedBySharedProjects = 0;
    let failed = 0;

    for (const user of users) {
        try {
            const outcome = await purgeOneUser(user.id, options.now, now);
            if (outcome === USER_PURGE_OUTCOME.PURGED) {
                purgedUserIds.push(user.id);
            } else if (
                outcome === USER_PURGE_OUTCOME.BLOCKED_BY_SHARED_PROJECT
            ) {
                blockedBySharedProjects += 1;
            } else {
                waitingForFiles += 1;
            }
        } catch {
            failed += 1;
            console.error("USER_PURGE_FAILED", { userId: user.id });
        }
    }

    if (purgedUserIds.length > 0) {
        await invalidateDashboardStats(purgedUserIds);
    }

    return {
        scanned: users.length,
        purged: purgedUserIds.length,
        waitingForFiles,
        blockedBySharedProjects,
        failed,
    };
}
