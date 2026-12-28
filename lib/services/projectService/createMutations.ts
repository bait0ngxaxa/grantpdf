import { parseActorUserId, toPrismaJsonValue } from "@/lib/server/audit/auditUtils";
import { prisma } from "@/lib/server/db";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import { notifyProjectCreated } from "@/lib/services/notificationEventService";
import {
    findProjectForCreate,
    isUniqueConstraintError,
    PROJECT_MUTATION_SELECT,
    toProjectMutationResult,
} from "./mutationShared";
import type { ProjectAuditContext, ProjectMutationResult } from "./types";

function normalizeProjectText(
    name: string,
    description?: string,
): {
    name: string;
    description: string | null;
} {
    return {
        name: name.trim(),
        description:
            description && description.trim() !== "" ? description.trim() : null,
    };
}

export async function createProjectWithAudit(
    userId: number,
    name: string,
    description: string | undefined,
    programId: number | undefined,
    audit: ProjectAuditContext,
): Promise<ProjectMutationResult> {
    const normalized = normalizeProjectText(name, description);

    try {
        const project = await prisma.$transaction(async (tx) => {
            const existing = await tx.project.findUnique({
                where: { userId_name: { userId, name: normalized.name } },
                select: { id: true, programId: true, deletedAt: true },
            });

            if (existing) {
                throw new Error("PROJECT_ALREADY_EXISTS");
            }

            const created = await tx.project.create({
                data: {
                    userId,
                    name: normalized.name,
                    description: normalized.description,
                    programId: programId ?? null,
                },
                select: PROJECT_MUTATION_SELECT,
            });

            await tx.auditLog.create({
                data: {
                    action: "PROJECT_CREATE",
                    outcome: "success",
                    actorUserId: parseActorUserId(audit.actorUserId),
                    actorEmail: audit.actorEmail ?? null,
                    targetType: "project",
                    targetId: created.id.toString(),
                    ip: audit.ip ?? null,
                    userAgent: audit.userAgent ?? null,
                    requestId: audit.requestId ?? null,
                    details: toPrismaJsonValue({
                        projectId: created.id,
                        projectName: created.name,
                        description: created.description,
                        programId: created.programId,
                        reusedExistingProject: false,
                        restoredArchivedProject: false,
                    }),
                },
            });

            await notifyProjectCreated(tx, {
                projectId: created.id,
                projectName: created.name,
                actorUserId: userId,
            });

            return toProjectMutationResult(created);
        });

        await invalidateDashboardStats([userId]);
        return project;
    } catch (error) {
        if (!isUniqueConstraintError(error)) throw error;

        const existing = await findProjectForCreate(userId, normalized.name);
        if (!existing) throw error;

        throw new Error("PROJECT_ALREADY_EXISTS");
    }
}
