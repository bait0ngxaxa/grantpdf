import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import {
    ADMIN_ACCESS_REQUIRED_MESSAGE,
    PROJECT_VERSION_CONFLICT_CODE,
    PROJECT_VERSION_CONFLICT_MESSAGE,
    ROLES,
    USER_LIFECYCLE_STATUS,
} from "@/lib/shared/constants";
import { publicApiError, type PublicApiError } from "@/lib/shared/http/apiError";

const LOCKED_PROJECT_SELECT = {
    id: true,
    name: true,
    description: true,
    status: true,
    statusNote: true,
    programId: true,
    allowCoOwners: true,
    userId: true,
    version: true,
    deletedAt: true,
    coOwners: {
        select: { id: true, coOwnerUserId: true },
        orderBy: { id: "asc" },
    },
} satisfies Prisma.ProjectSelect;

export type LockedProject = Prisma.ProjectGetPayload<{
    select: typeof LOCKED_PROJECT_SELECT;
}>;

interface LockedUser {
    /** False for an inactive, soft-deleted or missing account. */
    isActive: boolean;
    /** Null when the account does not exist. */
    role: string | null;
}

/** Account state read under the lock. A missing key was never locked. */
export type LockedUsers = ReadonlyMap<number, LockedUser>;

/** Membership gained a user between the lock hint and the project lock. */
export class ProjectMembersChanged extends Error {
    constructor() {
        super("PROJECT_MEMBERS_CHANGED");
    }
}

export function projectVersionConflict(): PublicApiError {
    return publicApiError(
        409,
        PROJECT_VERSION_CONFLICT_MESSAGE,
        PROJECT_VERSION_CONFLICT_CODE,
    );
}

/**
 * Owner and members to lock before the project. Runs outside the transaction
 * and only decides lock order, never the outcome of a mutation. An unknown
 * project has no users: the caller finds out after it has checked the actor.
 */
export async function findProjectUserIds(projectId: number): Promise<number[]> {
    const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { userId: true, coOwners: { select: { coOwnerUserId: true } } },
    });
    if (!project) return [];
    return [
        project.userId,
        ...project.coOwners.map((coOwner) => coOwner.coOwnerUserId),
    ];
}

/**
 * Takes shared User locks one primary key at a time in ascending order. Shared
 * locks stop deactivation, role changes and purge. They stay compatible with the foreign key
 * checks other transactions run on these users while holding a project lock.
 */
export async function lockProjectUsers(
    tx: Prisma.TransactionClient,
    userIds: readonly number[],
): Promise<LockedUsers> {
    const users = new Map<number, LockedUser>();
    for (const id of [...new Set(userIds)].sort((a, b) => a - b)) {
        const rows = await tx.$queryRaw<
            { role: string; status: string; deletedAt: Date | null }[]
        >`
            SELECT role, status, deleted_at AS deletedAt
            FROM User WHERE id = ${id} FOR SHARE`;
        users.set(id, {
            isActive:
                rows[0]?.status === USER_LIFECYCLE_STATUS.ACTIVE &&
                rows[0].deletedAt === null,
            role: rows[0]?.role ?? null,
        });
    }
    return users;
}

/**
 * Repeats the admin guard on the locked account, because the session was
 * checked before the transaction. Call it before looking at the project, so a
 * former admin learns nothing about it.
 */
export function assertActiveAdmin(users: LockedUsers, actorUserId: number): void {
    const actor = users.get(actorUserId);
    if (!actor?.isActive || actor.role !== ROLES.ADMIN) {
        throw publicApiError(403, ADMIN_ACCESS_REQUIRED_MESSAGE);
    }
}

/**
 * Locks the project, then reads it. The read is the first consistent read of
 * the transaction, so its snapshot starts after the lock is granted. Every
 * membership writer holds the same lock, so the members are current as well.
 * Must run after lockProjectUsers and before any other non-locking read.
 */
export async function lockProject(
    tx: Prisma.TransactionClient,
    projectId: number,
): Promise<LockedProject | null> {
    const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM Project WHERE id = ${projectId} FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.project.findUnique({
        where: { id: projectId },
        select: LOCKED_PROJECT_SELECT,
    });
}

interface ProjectAudience {
    userId: number;
    allowCoOwners: boolean;
    deletedAt: Date | null;
    coOwners: readonly { coOwnerUserId: number }[];
}

/** Active users who can open the project. Mirrors buildProjectMemberAccessWhere. */
export function getProjectAudience(
    project: ProjectAudience,
    users: LockedUsers,
): number[] {
    if (project.deletedAt !== null) return [];
    const candidates = new Set([
        project.userId,
        ...(project.allowCoOwners
            ? project.coOwners.map((coOwner) => coOwner.coOwnerUserId)
            : []),
    ]);
    return [...candidates].filter((id) => {
        const user = users.get(id);
        if (user === undefined) throw new ProjectMembersChanged();
        return user.isActive;
    });
}

/**
 * Compare-and-swap on the version the client edited. Adds exactly one version
 * and never treats zero affected rows as success.
 */
export async function updateProjectVersion(
    tx: Prisma.TransactionClient,
    project: Pick<LockedProject, "id" | "userId" | "version">,
    data: Omit<Prisma.ProjectUncheckedUpdateManyInput, "version">,
): Promise<number> {
    const result = await tx.project.updateMany({
        where: {
            id: project.id,
            userId: project.userId,
            deletedAt: null,
            version: project.version,
        },
        data: { ...data, version: { increment: 1 } },
    });
    if (result.count !== 1) throw projectVersionConflict();
    return project.version + 1;
}
