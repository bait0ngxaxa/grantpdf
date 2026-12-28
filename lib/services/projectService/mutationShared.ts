import { FILE_DELETION_STATUS } from "@/lib/shared/constants";
import { prisma } from "@/lib/server/db";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import { Prisma } from "@prisma/client";
import type { ProjectMutationResult } from "./types";

export const PROJECT_MUTATION_SELECT = {
    id: true,
    name: true,
    description: true,
    status: true,
    statusNote: true,
    allowCoOwners: true,
    programId: true,
    version: true,
    created_at: true,
    updated_at: true,
    userId: true,
    _count: {
        select: {
            files: { where: { deletionStatus: FILE_DELETION_STATUS.ACTIVE } },
        },
    },
} satisfies Prisma.ProjectSelect;

type ProjectMutationRow = Prisma.ProjectGetPayload<{
    select: typeof PROJECT_MUTATION_SELECT;
}>;

export function getProjectDashboardUserIds(project: {
    userId: number;
    coOwners?: Array<{ coOwnerUserId: number }>;
}): number[] {
    return [
        project.userId,
        ...(project.coOwners?.map((coOwner) => coOwner.coOwnerUserId) ?? []),
    ];
}

export function isUniqueConstraintError(error: unknown): boolean {
    return (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
    );
}

export function toProjectMutationResult(
    project: ProjectMutationRow,
): ProjectMutationResult {
    return {
        id: project.id.toString(),
        name: project.name,
        description: project.description,
        status: project.status,
        statusNote: project.statusNote,
        allowCoOwners: project.allowCoOwners,
        programId: project.programId,
        version: project.version,
        created_at: project.created_at.toISOString(),
        updated_at: project.updated_at?.toISOString() ?? null,
        userId: project.userId,
        _count: { files: project._count.files },
    };
}

/** Runs after commit, so a cache failure must never look like a failed save. */
export async function invalidateProjectDashboards(
    userIds: readonly number[],
): Promise<void> {
    try {
        await invalidateDashboardStats(userIds);
    } catch (error) {
        console.error("Failed to invalidate project dashboard stats:", error);
    }
}

export async function findProjectForCreate(
    userId: number,
    name: string,
): Promise<{
    id: number;
    programId: number | null;
    deletedAt: Date | null;
} | null> {
    return prisma.project.findUnique({
        where: { userId_name: { userId, name } },
        select: { id: true, programId: true, deletedAt: true },
    });
}
