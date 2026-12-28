import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import {
    PROJECT_VERSION_CONFLICT_CODE,
    PROJECT_VERSION_CONFLICT_MESSAGE,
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

/** Whether each locked user is active. A missing key was never locked. */
export type LockedUsers = ReadonlyMap<number, boolean>;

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
 * and only decides lock order, never the outcome of a mutation.
 */
export async function findProjectUserIds(
    projectId: number,
): Promise<number[] | null> {
    const project = await prisma.project.findUnique({
        where: { id: projectId },
        select: { userId: true, coOwners: { select: { coOwnerUserId: true } } },
    });
    if (!project) return null;
    return [
        project.userId,
        ...project.coOwners.map((coOwner) => coOwner.coOwnerUserId),
    ];
}

/**
 * Takes shared User locks one primary key at a time in ascending order. Shared
 * locks stop deactivation and purge. They stay compatible with the foreign key
 * checks other transactions run on these users while holding a project lock.
 */
export async function lockProjectUsers(
    tx: Prisma.TransactionClient,
    userIds: readonly number[],
): Promise<LockedUsers> {
    const users = new Map<number, boolean>();
    for (const id of [...new Set(userIds)].sort((a, b) => a - b)) {
        const rows = await tx.$queryRaw<{ status: string; deletedAt: Date | null }[]>`
            SELECT status, deleted_at AS deletedAt FROM User WHERE id = ${id} FOR SHARE`;
        users.set(
            id,
            rows[0]?.status === USER_LIFECYCLE_STATUS.ACTIVE &&
                rows[0].deletedAt === null,
        );
    }
    return users;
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
        const active = users.get(id);
        if (active === undefined) throw new ProjectMembersChanged();
        return active;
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
