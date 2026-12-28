import type { AdminProject } from "@/type/models";

type EditableProject = Pick<
    AdminProject,
    | "status"
    | "statusNote"
    | "programId"
    | "allowCoOwners"
    | "coOwners"
    | "userId"
>;

export interface AdminProjectDraft {
    status: string;
    statusNote: string;
    /** Empty when no program is assigned. */
    programId: string;
    allowCoOwners: boolean;
    coOwnerUserIds: string[];
}

/** Only the fields the admin changed. The server keeps every omitted field. */
export interface AdminProjectChanges {
    status?: string;
    statusNote?: string;
    programId?: number | null;
    allowCoOwners?: boolean;
    coOwnerUserIds?: number[];
}

function hasSameIds(left: string[], right: string[]): boolean {
    const rightIds = new Set(right);
    return left.length === right.length && left.every((id) => rightIds.has(id));
}

export function toAdminProjectDraft(
    project: EditableProject,
): AdminProjectDraft {
    return {
        status: project.status,
        statusNote: project.statusNote ?? "",
        programId: project.programId ?? "",
        allowCoOwners: project.allowCoOwners ?? false,
        coOwnerUserIds: (project.coOwners ?? [])
            .map((coOwner) => coOwner.id)
            .filter((id) => id !== project.userId),
    };
}

export function getAdminProjectChanges(
    project: EditableProject,
    draft: AdminProjectDraft,
): AdminProjectChanges {
    const saved = toAdminProjectDraft(project);
    return {
        ...(draft.status !== saved.status ? { status: draft.status } : {}),
        ...(draft.statusNote.trim() !== saved.statusNote.trim()
            ? { statusNote: draft.statusNote }
            : {}),
        ...(draft.programId !== saved.programId
            ? { programId: draft.programId ? Number(draft.programId) : null }
            : {}),
        ...(draft.allowCoOwners !== saved.allowCoOwners
            ? { allowCoOwners: draft.allowCoOwners }
            : {}),
        ...(draft.allowCoOwners &&
        !hasSameIds(draft.coOwnerUserIds, saved.coOwnerUserIds)
            ? { coOwnerUserIds: draft.coOwnerUserIds.map(Number) }
            : {}),
    };
}

/**
 * Moves unsaved input onto a newer project. Fields the admin changed keep
 * their input, the others take the latest value. Co-owners count as one field.
 */
export function rebaseAdminProjectDraft(
    base: EditableProject,
    latest: EditableProject,
    draft: AdminProjectDraft,
): AdminProjectDraft {
    const changes = getAdminProjectChanges(base, draft);
    const saved = toAdminProjectDraft(latest);
    const keepsCoOwners =
        changes.allowCoOwners !== undefined ||
        changes.coOwnerUserIds !== undefined;
    return {
        status: changes.status ?? saved.status,
        statusNote: changes.statusNote ?? saved.statusNote,
        programId:
            changes.programId === undefined ? saved.programId : draft.programId,
        allowCoOwners: keepsCoOwners ? draft.allowCoOwners : saved.allowCoOwners,
        coOwnerUserIds: keepsCoOwners
            ? draft.coOwnerUserIds
            : saved.coOwnerUserIds,
    };
}
