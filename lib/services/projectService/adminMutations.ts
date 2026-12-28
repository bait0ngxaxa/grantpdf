import type { Prisma } from "@prisma/client";
import { parseActorUserId, toPrismaJsonValue } from "@/lib/server/audit/auditUtils";
import { prisma } from "@/lib/server/db";
import {
    notifyProjectCoOwnersAssigned,
    notifyProjectStatusUpdated,
} from "@/lib/services/notificationEventService";
import { VALID_STATUSES_SET } from "@/lib/shared/constants";
import { publicApiError } from "@/lib/shared/http/apiError";
import { isPositiveIntId } from "@/lib/shared/http/id";
import { PROJECT_CO_OWNER_MAX_COUNT } from "@/lib/validation/constants";
import type { AdminProject } from "@/type/models";
import { findAdminProject } from "./adminProjectLookup";
import {
    getProjectDashboardUserIds,
    invalidateProjectDashboards,
} from "./mutationShared";
import {
    assertActiveAdmin,
    findProjectUserIds,
    getProjectAudience,
    lockProject,
    lockProjectUsers,
    ProjectMembersChanged,
    projectVersionConflict,
    updateProjectVersion,
    type LockedProject,
    type LockedUsers,
} from "./projectLocks";
import type {
    AdminProjectMutationResult,
    ProjectAuditContext,
    UpdateAdminProjectParams,
} from "./types";

type MetadataChanges = Partial<
    Pick<LockedProject, "status" | "statusNote" | "programId">
>;

interface MembershipPlan {
    allowCoOwners: boolean;
    addedUserIds: number[];
    removed: LockedProject["coOwners"];
    coOwners: { coOwnerUserId: number }[];
    changed: boolean;
}

const SELECT_CO_OWNER_MESSAGE = "กรุณาเลือกเจ้าของร่วมอย่างน้อย 1 คน";

function assertValidParams(params: UpdateAdminProjectParams): void {
    const { projectId, expectedVersion, status, programId, coOwnerUserIds } =
        params;
    if (!isPositiveIntId(projectId)) throw new Error("Invalid projectId");
    if (!isPositiveIntId(expectedVersion)) {
        throw new Error("Invalid expectedVersion");
    }
    if (status !== undefined && !VALID_STATUSES_SET.has(status)) {
        throw new Error("Invalid status");
    }
    if (
        programId !== undefined &&
        programId !== null &&
        !isPositiveIntId(programId)
    ) {
        throw new Error("Invalid programId");
    }
    if (coOwnerUserIds && !coOwnerUserIds.every(isPositiveIntId)) {
        throw new Error("Invalid coOwnerUserIds");
    }
}

function planMetadata(
    project: LockedProject,
    params: UpdateAdminProjectParams,
): MetadataChanges {
    const statusNote =
        params.statusNote === undefined ? undefined : params.statusNote || null;
    // An empty note stored by older code means the same as no note.
    const noteChanged =
        statusNote !== undefined && statusNote !== (project.statusNote || null);
    return {
        ...(params.status !== undefined && params.status !== project.status
            ? { status: params.status }
            : {}),
        ...(noteChanged ? { statusNote } : {}),
        ...(params.programId !== undefined &&
        params.programId !== project.programId
            ? { programId: params.programId }
            : {}),
    };
}

/** Programs may be inactive here, as admins could always choose them. */
async function assertProgramExists(
    tx: Prisma.TransactionClient,
    programId: number,
): Promise<void> {
    const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM Program WHERE id = ${programId} FOR SHARE`;
    if (rows.length === 0) {
        throw publicApiError(400, "โครงการหลักที่เลือกไม่ถูกต้อง");
    }
}

function assertAssignable(
    project: LockedProject,
    requested: ReadonlySet<number>,
    currentIds: ReadonlySet<number>,
    users: LockedUsers,
): void {
    if (requested.size > PROJECT_CO_OWNER_MAX_COUNT) {
        throw publicApiError(
            400,
            `เลือกเจ้าของร่วมได้สูงสุด ${PROJECT_CO_OWNER_MAX_COUNT} คน`,
        );
    }
    if (requested.has(project.userId)) {
        throw publicApiError(
            400,
            "ไม่สามารถกำหนดเจ้าของโครงการเป็นเจ้าของร่วมได้",
        );
    }
    for (const id of requested) {
        if (!currentIds.has(id) && !users.get(id)?.isActive) {
            throw publicApiError(
                400,
                "เลือกได้เฉพาะผู้ใช้ที่มีอยู่ในระบบเท่านั้น",
            );
        }
    }
}

/**
 * Omitting both membership fields leaves every row alone. A replacement list
 * covers the members an admin can see. Members with inactive accounts are
 * hidden from the form, so they stay until co-owners are disabled.
 */
function planMembership(
    project: LockedProject,
    params: UpdateAdminProjectParams,
    users: LockedUsers,
): MembershipPlan {
    const allowCoOwners = params.allowCoOwners ?? project.allowCoOwners;
    if (
        params.allowCoOwners === undefined &&
        params.coOwnerUserIds === undefined
    ) {
        return {
            allowCoOwners,
            addedUserIds: [],
            removed: [],
            coOwners: project.coOwners,
            changed: false,
        };
    }

    const currentIds = new Set(
        project.coOwners.map((coOwner) => coOwner.coOwnerUserId),
    );
    const requested = new Set(params.coOwnerUserIds ?? []);
    if (!allowCoOwners && requested.size > 0) {
        throw publicApiError(
            400,
            "ไม่สามารถระบุรายชื่อเจ้าของร่วมเมื่อปิดใช้งานเจ้าของร่วม",
        );
    }
    assertAssignable(project, requested, currentIds, users);

    const replacesMembers = params.coOwnerUserIds !== undefined;
    const removed = project.coOwners.filter(({ coOwnerUserId }) => {
        if (!allowCoOwners) return true;
        if (!replacesMembers || requested.has(coOwnerUserId)) return false;
        return (
            coOwnerUserId === project.userId ||
            users.get(coOwnerUserId)?.isActive !== false
        );
    });
    const addedUserIds = [...requested].filter((id) => !currentIds.has(id));
    const removedRowIds = new Set(removed.map((coOwner) => coOwner.id));
    const coOwners = [
        ...project.coOwners.filter((coOwner) => !removedRowIds.has(coOwner.id)),
        ...addedUserIds.map((coOwnerUserId) => ({ coOwnerUserId })),
    ];

    if (
        allowCoOwners &&
        !coOwners.some(
            ({ coOwnerUserId }) =>
                coOwnerUserId !== project.userId &&
                users.get(coOwnerUserId)?.isActive === true,
        )
    ) {
        throw publicApiError(400, SELECT_CO_OWNER_MESSAGE);
    }

    return {
        allowCoOwners,
        addedUserIds,
        removed,
        coOwners,
        changed:
            allowCoOwners !== project.allowCoOwners ||
            addedUserIds.length > 0 ||
            removed.length > 0,
    };
}

async function applyMembership(
    tx: Prisma.TransactionClient,
    projectId: number,
    assignedById: number,
    plan: MembershipPlan,
): Promise<void> {
    if (plan.removed.length > 0) {
        const { count } = await tx.projectCoOwner.deleteMany({
            where: { id: { in: plan.removed.map((coOwner) => coOwner.id) } },
        });
        if (count !== plan.removed.length) throw new ProjectMembersChanged();
    }
    if (plan.addedUserIds.length > 0) {
        await tx.projectCoOwner.createMany({
            data: plan.addedUserIds.map((coOwnerUserId) => ({
                projectId,
                coOwnerUserId,
                assignedById,
            })),
        });
    }
}

interface AuditInput {
    before: LockedProject;
    after: AdminProject;
    newVersion: number;
    metadata: MetadataChanges;
    membership: MembershipPlan;
    users: LockedUsers;
}

async function createAdminAudits(
    tx: Prisma.TransactionClient,
    { before, after, newVersion, metadata, membership, users }: AuditInput,
    audit: ProjectAuditContext,
): Promise<void> {
    const record = {
        outcome: "success",
        actorUserId: parseActorUserId(audit.actorUserId),
        actorEmail: audit.actorEmail ?? null,
        targetType: "project",
        targetId: before.id.toString(),
        ip: audit.ip ?? null,
        userAgent: audit.userAgent ?? null,
        requestId: audit.requestId ?? null,
    };
    const common = {
        projectId: before.id,
        projectName: before.name,
        previousVersion: before.version,
        newVersion,
    };

    if (Object.keys(metadata).length > 0) {
        await tx.auditLog.create({
            data: {
                ...record,
                action: "ADMIN_PROJECT_UPDATE",
                details: toPrismaJsonValue({
                    ...common,
                    previousStatus: before.status,
                    previousStatusNote: before.statusNote,
                    previousProgramId: before.programId,
                    newStatus: metadata.status ?? before.status,
                    statusNote:
                        metadata.statusNote === undefined
                            ? before.statusNote
                            : metadata.statusNote,
                    programId:
                        metadata.programId === undefined
                            ? before.programId
                            : metadata.programId,
                    programName: after.programName ?? null,
                    projectOwnerEmail: after.userEmail,
                }),
            },
        });
    }
    if (membership.changed) {
        const nextIds = membership.coOwners.map((item) => item.coOwnerUserId);
        await tx.auditLog.create({
            data: {
                ...record,
                action: "ADMIN_PROJECT_CO_OWNER_UPDATE",
                details: toPrismaJsonValue({
                    ...common,
                    previousAllowCoOwners: before.allowCoOwners,
                    allowCoOwners: membership.allowCoOwners,
                    coOwnerUserIds: nextIds,
                    addedCoOwnerUserIds: membership.addedUserIds,
                    removedCoOwnerUserIds: membership.removed.map(
                        (item) => item.coOwnerUserId,
                    ),
                    inactiveCoOwnerUserIds: nextIds.filter(
                        (id) => users.get(id)?.isActive === false,
                    ),
                }),
            },
        });
    }
}

async function saveAdminProject(
    tx: Prisma.TransactionClient,
    params: UpdateAdminProjectParams,
    actorUserId: number,
    hintedUserIds: readonly number[],
    audit: ProjectAuditContext,
): Promise<{ result: AdminProjectMutationResult; affectedUserIds: number[] }> {
    const users = await lockProjectUsers(tx, [
        actorUserId,
        ...hintedUserIds,
        ...(params.coOwnerUserIds ?? []),
    ]);
    assertActiveAdmin(users, actorUserId);
    const project = await lockProject(tx, params.projectId);
    if (!project || project.deletedAt !== null) {
        throw new Error("PROJECT_NOT_FOUND");
    }
    if (project.version !== params.expectedVersion) {
        throw projectVersionConflict();
    }

    const metadata = planMetadata(project, params);
    if (metadata.programId !== undefined && metadata.programId !== null) {
        await assertProgramExists(tx, metadata.programId);
    }
    const previousAudience = getProjectAudience(project, users);
    const membership = planMembership(project, params, users);
    const metadataChanged = Object.keys(metadata).length > 0;

    if (!metadataChanged && !membership.changed) {
        const current = await findAdminProject(tx, project.id);
        if (!current) throw new Error("PROJECT_NOT_FOUND");
        return {
            result: { changed: false, project: current },
            affectedUserIds: [],
        };
    }

    const newVersion = await updateProjectVersion(tx, project, {
        ...metadata,
        ...(membership.allowCoOwners !== project.allowCoOwners
            ? { allowCoOwners: membership.allowCoOwners }
            : {}),
    });
    await applyMembership(tx, project.id, actorUserId, membership);

    const updated = await findAdminProject(tx, project.id);
    if (!updated) throw new Error("PROJECT_NOT_FOUND");
    await createAdminAudits(
        tx,
        {
            before: project,
            after: updated,
            newVersion,
            metadata,
            membership,
            users,
        },
        audit,
    );

    const audience = getProjectAudience(
        {
            userId: project.userId,
            deletedAt: null,
            allowCoOwners: membership.allowCoOwners,
            coOwners: membership.coOwners,
        },
        users,
    );
    if (metadataChanged) {
        await notifyProjectStatusUpdated(tx, {
            projectId: project.id,
            projectName: project.name,
            recipientUserIds: audience,
            status: metadata.status ?? project.status,
            actorUserId,
            version: newVersion,
        });
    }
    const previousIds = new Set(previousAudience);
    await notifyProjectCoOwnersAssigned(tx, {
        projectId: project.id,
        projectName: project.name,
        assignedUserIds: audience.filter(
            (id) => id !== project.userId && !previousIds.has(id),
        ),
        actorUserId,
        version: newVersion,
    });

    return {
        result: { changed: true, project: updated },
        affectedUserIds: [
            ...getProjectDashboardUserIds(project),
            ...membership.addedUserIds,
        ],
    };
}

/**
 * Applies one admin save. Metadata, membership, version, audit and
 * notifications commit together or not at all.
 */
export async function updateAdminProjectWithAudit(
    params: UpdateAdminProjectParams,
    audit: ProjectAuditContext,
): Promise<AdminProjectMutationResult> {
    assertValidParams(params);
    const actorUserId = parseActorUserId(audit.actorUserId);
    if (actorUserId === null) throw new Error("Invalid actorUserId");

    const hintedUserIds = await findProjectUserIds(params.projectId);

    let saved: Awaited<ReturnType<typeof saveAdminProject>>;
    try {
        saved = await prisma.$transaction((tx) =>
            saveAdminProject(tx, params, actorUserId, hintedUserIds, audit),
        );
    } catch (error) {
        if (error instanceof ProjectMembersChanged) {
            throw projectVersionConflict();
        }
        throw error;
    }

    if (saved.result.changed) {
        await invalidateProjectDashboards(saved.affectedUserIds);
    }
    return saved.result;
}
