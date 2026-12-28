import type { AdminProject, AdminDocumentFile } from "@/type/models";
import type { RawFile } from "@/lib/domain/files/types";

export type { RawAttachment, RawFile } from "@/lib/domain/files/types";

/** JSON-safe project returned by user create and update mutations. */
export interface ProjectMutationResult {
    id: string;
    name: string;
    description: string | null;
    status: string;
    statusNote: string | null;
    allowCoOwners: boolean;
    programId: number | null;
    version: number;
    created_at: string;
    updated_at: string | null;
    userId: number;
    _count: { files: number };
}

export interface RawProject {
    id: bigint;
    userId: bigint;
    programId: bigint | null;
    program?: {
        id: bigint | number;
        name: string;
    } | null;
    name: string;
    description: string | null;
    status: string;
    statusNote: string | null;
    version: number;
    created_at: Date;
    updated_at: Date;
    user: {
        id: bigint;
        name: string | null;
        email: string;
    } | null;
    files?: RawFile[];
    reports?: RawProjectReportSummary[];
    allowCoOwners?: boolean;
    coOwners?: RawProjectCoOwner[];
    _count: {
        files: number;
    };
}

export interface RawProjectCoOwner {
    id: bigint;
    coOwnerUser: {
        id: bigint;
        name: string | null;
        email: string;
    };
}

export interface RawProjectReportSummary {
    id: bigint;
    status: string;
    reviewedAt: Date | null;
    adminNote: string | null;
}

export interface ProjectsResult {
    projects: RawProject[];
    orphanFiles?: RawFile[];
}

export interface StatusCounts {
    pending: number;
    approved: number;
    rejected: number;
    editing: number;
    closed: number;
}

export interface PaginatedProjectsResult {
    projects: AdminProject[];
    totalFiles: number;
    total: number;
    page: number;
    totalPages: number;
    statusCounts?: StatusCounts;
}

export interface PaginatedFilesResult {
    files: AdminDocumentFile[];
    total: number;
    page: number;
    totalPages: number;
}

export interface GetUserFilesPaginatedParams {
    userId: number;
    page: number;
    limit: number;
    projectId?: number;
}

export interface GetAllFilesPaginatedParams {
    page: number;
    limit: number;
    projectId?: number;
    search?: string;
    status?: string;
    fileType?: string;
}

/** Fields left undefined keep their current value. */
export interface UpdateAdminProjectParams {
    projectId: number;
    expectedVersion: number;
    status?: string;
    /** An empty string clears the note. */
    statusNote?: string;
    /** Null clears the program. */
    programId?: number | null;
    allowCoOwners?: boolean;
    /** Replaces the active members. */
    coOwnerUserIds?: number[];
}

export interface AdminProjectMutationResult {
    /** False when the request matched the current state and wrote nothing. */
    changed: boolean;
    project: AdminProject;
}

export interface ProjectAuditContext {
    actorUserId: string;
    actorEmail?: string;
    ip?: string;
    userAgent?: string;
    requestId?: string;
}
