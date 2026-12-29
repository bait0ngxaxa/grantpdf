import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { USER_LIFECYCLE_STATUS } from "@/lib/shared/constants";
import { DeletionBlocked } from "../fileService/deletionState";
import { readAccountLifecycle } from "./accountLifecycle";

export interface UserPurgeBlockers {
    blocked: boolean;
    projectIds: number[];
    hasCoOwners: boolean;
    hasForeignFiles: boolean;
    hasForeignReports: boolean;
}

export interface PurgeAccount {
    storageUsedBytes: bigint;
}

/**
 * Rechecks the lifecycle inside a deletion transaction, at the full precision
 * stored by MySQL. The caller already holds the user row lock.
 */
export async function assertPurgeDue(
    tx: Prisma.TransactionClient,
    userId: number,
    now: Date,
): Promise<PurgeAccount> {
    const account = await readAccountLifecycle(tx, userId, now);
    if (account?.status !== USER_LIFECYCLE_STATUS.DELETED || !account.due) {
        throw new DeletionBlocked("PURGE_NOT_ELIGIBLE");
    }
    if (!account.ordered) throw new DeletionBlocked("PURGE_LIFECYCLE_INVALID");
    return { storageUsedBytes: account.storageUsedBytes };
}

export function buildNoSharedProjectDataWhere(
    userId: number,
): Prisma.UserWhereInput {
    return {
        coOwnedProjects: { none: {} },
        projectReports: { none: {} },
        files: { none: { OR: [
            { project: { userId: { not: userId } } },
            { projectReports: { some: {} } },
        ] } },
        projects: {
            none: {
                OR: [
                    { coOwners: { some: {} } },
                    {
                        files: {
                            some: {
                                userId: { not: userId },
                            },
                        },
                    },
                    {
                        reports: {
                            some: {
                                userId: { not: userId },
                            },
                        },
                    },
                ],
            },
        },
    };
}

export async function findUserPurgeBlockers(
    userId: number,
): Promise<UserPurgeBlockers> {
    const projects = await prisma.project.findMany({
        where: { userId },
        select: {
            id: true,
            coOwners: {
                select: { id: true },
                take: 1,
            },
            files: {
                where: { userId: { not: userId } },
                select: { id: true },
                take: 1,
            },
            reports: {
                where: { userId: { not: userId } },
                select: { id: true },
                take: 1,
            },
        },
    });

    const blockedProjects = projects.filter(
        (project) =>
            project.coOwners.length > 0 ||
            project.files.length > 0 ||
            project.reports.length > 0,
    );

    return {
        blocked: blockedProjects.length > 0,
        projectIds: blockedProjects.map((project) => project.id),
        hasCoOwners: projects.some((project) => project.coOwners.length > 0),
        hasForeignFiles: projects.some((project) => project.files.length > 0),
        hasForeignReports: projects.some(
            (project) => project.reports.length > 0,
        ),
    };
}
