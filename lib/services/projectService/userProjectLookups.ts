import { prisma } from "@/lib/server/db";
import { PROJECT_MUTATION_SELECT, toProjectMutationResult } from "./mutationShared";
import {
    buildProjectAccessWhere,
    buildProjectMemberAccessWhere,
} from "./projectAccess";
import type { ProjectMutationResult } from "./types";

interface ProjectLookupResult {
    id: number;
    name: string;
    description: string | null;
    programId: number | null;
}

/** Includes archived rows because the owner's name constraint covers them. */
export async function findOwnedProjectByName(
    name: string,
    userId: number,
): Promise<(ProjectLookupResult & { deletedAt: Date | null }) | null> {
    return prisma.project.findUnique({
        where: { userId_name: { userId, name } },
        select: {
            id: true,
            name: true,
            description: true,
            programId: true,
            deletedAt: true,
        },
    });
}

export async function findSharedProjectNames(
    name: string,
    userId: number,
): Promise<string[]> {
    const projects = await prisma.project.findMany({
        where: {
            ...buildProjectMemberAccessWhere(userId),
            name,
            userId: { not: userId },
        },
        select: { name: true },
    });
    return projects.map((project) => project.name);
}

/** Current state of one accessible project for the user edit form. */
export async function getEditableProject(
    projectId: number,
    userId: number,
): Promise<ProjectMutationResult | null> {
    const project = await prisma.project.findFirst({
        where: buildProjectAccessWhere(projectId, userId),
        select: PROJECT_MUTATION_SELECT,
    });
    return project ? toProjectMutationResult(project) : null;
}

export async function findProjectByIdAndUser(
    projectId: number,
    userId: number,
): Promise<ProjectLookupResult | null> {
    return await prisma.project.findFirst({
        where: buildProjectAccessWhere(projectId, userId),
        select: { id: true, name: true, description: true, programId: true },
    });
}
