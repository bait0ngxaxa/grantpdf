import { prisma } from "@/lib/server/db";
import {
    buildProjectAccessWhere,
    buildProjectMemberAccessWhere,
} from "./projectAccess";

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

export async function findProjectByIdAndUser(
    projectId: number,
    userId: number,
): Promise<ProjectLookupResult | null> {
    return await prisma.project.findFirst({
        where: buildProjectAccessWhere(projectId, userId),
        select: { id: true, name: true, description: true, programId: true },
    });
}
