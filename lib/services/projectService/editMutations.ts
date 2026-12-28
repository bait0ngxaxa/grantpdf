import { parseActorUserId, toPrismaJsonValue } from "@/lib/server/audit/auditUtils";
import { prisma } from "@/lib/server/db";
import { isPositiveIntId } from "@/lib/shared/http/id";
import { PROJECT_NAME_MAX_LENGTH } from "@/lib/validation/constants";
import type { Prisma } from "@prisma/client";
import {
    getProjectDashboardUserIds,
    invalidateProjectDashboards,
    isUniqueConstraintError,
    PROJECT_MUTATION_SELECT,
    toProjectMutationResult,
} from "./mutationShared";
import {
    lockProject,
    lockProjectUsers,
    projectVersionConflict,
    updateProjectVersion,
    type LockedProject,
} from "./projectLocks";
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

function getArchivedProjectName(name: string, projectId: number): string {
    const suffix = `__deleted_${projectId}`;
    return `${name.slice(0, PROJECT_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}

/**
 * Locks the actor and the project, then repeats the access rule of
 * buildProjectAccessWhere on current rows. The actor must still be active,
 * the owner included. Revoked access reads as not found and is checked before
 * the version, so it never reveals project state.
 */
async function lockAccessibleProject(
    tx: Prisma.TransactionClient,
    projectId: number,
    userId: number,
): Promise<LockedProject> {
    const users = await lockProjectUsers(tx, [userId]);
    if (!users.get(userId)?.isActive) throw new Error("PROJECT_NOT_FOUND");
    const project = await lockProject(tx, projectId);
    if (!project || project.deletedAt !== null) {
        throw new Error("PROJECT_NOT_FOUND");
    }
    const isMember =
        project.allowCoOwners &&
        project.coOwners.some((coOwner) => coOwner.coOwnerUserId === userId);
    if (project.userId !== userId && !isMember) {
        throw new Error("PROJECT_NOT_FOUND");
    }
    return project;
}

function assertExpectedVersion(
    project: LockedProject,
    expectedVersion: number,
): void {
    if (
        !isPositiveIntId(expectedVersion) ||
        project.version !== expectedVersion
    ) {
        throw projectVersionConflict();
    }
}

export async function updateProjectWithAudit(
    projectId: number,
    userId: number,
    expectedVersion: number,
    name: string,
    description: string | undefined,
    audit: ProjectAuditContext,
): Promise<ProjectMutationResult> {
    const normalized = normalizeProjectText(name, description);

    let saved: { project: ProjectMutationResult; affectedUserIds: number[] };
    try {
        saved = await prisma.$transaction(async (tx) => {
            const existing = await lockAccessibleProject(tx, projectId, userId);
            assertExpectedVersion(existing, expectedVersion);

            const changed =
                normalized.name !== existing.name ||
                normalized.description !== (existing.description || null);
            const newVersion = changed
                ? await updateProjectVersion(tx, existing, normalized)
                : existing.version;
            const updated = await tx.project.findUniqueOrThrow({
                where: { id: projectId },
                select: PROJECT_MUTATION_SELECT,
            });

            if (changed) {
                await tx.auditLog.create({
                    data: {
                        action: "PROJECT_UPDATE",
                        outcome: "success",
                        actorUserId: parseActorUserId(audit.actorUserId),
                        actorEmail: audit.actorEmail ?? null,
                        targetType: "project",
                        targetId: updated.id.toString(),
                        ip: audit.ip ?? null,
                        userAgent: audit.userAgent ?? null,
                        requestId: audit.requestId ?? null,
                        details: toPrismaJsonValue({
                            projectId: updated.id,
                            previousVersion: existing.version,
                            newVersion,
                            previousName: existing.name,
                            previousDescription: existing.description,
                            nextName: updated.name,
                            nextDescription: updated.description,
                        }),
                    },
                });
            }

            return {
                project: toProjectMutationResult(updated),
                affectedUserIds: changed
                    ? getProjectDashboardUserIds(existing)
                    : [],
            };
        });
    } catch (error) {
        if (isUniqueConstraintError(error)) {
            throw new Error("PROJECT_NAME_CONFLICT");
        }
        throw error;
    }

    if (saved.affectedUserIds.length > 0) {
        await invalidateProjectDashboards(saved.affectedUserIds);
    }
    return saved.project;
}

export async function deleteProjectWithAudit(
    projectId: number,
    userId: number,
    expectedVersion: number,
    audit: ProjectAuditContext,
): Promise<void> {
    const affectedUserIds = await prisma.$transaction(async (tx) => {
        const existing = await lockAccessibleProject(tx, projectId, userId);
        if (existing.userId !== userId) {
            throw new Error("PROJECT_DELETE_FORBIDDEN");
        }
        assertExpectedVersion(existing, expectedVersion);

        const newVersion = await updateProjectVersion(tx, existing, {
            name: getArchivedProjectName(existing.name, existing.id),
            deletedAt: new Date(),
        });

        await tx.auditLog.create({
            data: {
                action: "PROJECT_DELETE",
                outcome: "success",
                actorUserId: parseActorUserId(audit.actorUserId),
                actorEmail: audit.actorEmail ?? null,
                targetType: "project",
                targetId: existing.id.toString(),
                ip: audit.ip ?? null,
                userAgent: audit.userAgent ?? null,
                requestId: audit.requestId ?? null,
                details: toPrismaJsonValue({
                    projectId: existing.id,
                    projectName: existing.name,
                    description: existing.description,
                    previousVersion: existing.version,
                    newVersion,
                }),
            },
        });

        return getProjectDashboardUserIds(existing);
    });

    await invalidateProjectDashboards(affectedUserIds);
}
