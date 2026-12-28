import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import type { AdminProject } from "@/type/models";
import { PROJECT_INCLUDE } from "./constants";
import { sanitizeProjects } from "./sanitizers";
import type { RawProject } from "./types";

/** Same shape as a row of the admin project list. */
export async function findAdminProject(
    client: Prisma.TransactionClient,
    projectId: number,
): Promise<AdminProject | null> {
    const project = await client.project.findFirst({
        where: { id: projectId, deletedAt: null },
        include: PROJECT_INCLUDE,
    });
    if (!project) return null;
    return sanitizeProjects([project as unknown as RawProject])[0] ?? null;
}

/** Current state of one project for an admin form, regardless of list filters. */
export async function getAdminProjectById(
    projectId: number,
): Promise<AdminProject | null> {
    return findAdminProject(prisma, projectId);
}
