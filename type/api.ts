import type { UserRole } from "@/lib/shared/constants";
import type {
    Project,
    ProjectSummary,
    AdminProject,
    AdminDocumentFile,
} from "./models";

// ============================================
// Generic API Response Wrapper
// ============================================

export interface ApiSuccessResponse<T> {
    data: T;
    metadata?: {
        total?: number;
        page?: number;
        limit?: number;
        totalPages?: number;
    };
}

export interface ApiErrorResponse {
    error: {
        code: string;
        message: string;
    };
}

export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;

// ============================================
// Projects API
// ============================================

export interface StatusCounts {
    pending: number;
    approved: number;
    rejected: number;
    editing: number;
    closed: number;
}

export interface ProjectsApiResponse {
    projects: Project[];
    totalFiles: number;
    total: number;
    page: number;
    totalPages: number;
    statusCounts?: StatusCounts;
}

export interface ProjectSummariesApiResponse {
    projects: ProjectSummary[];
}

export interface AdminProjectsApiResponse {
    projects: AdminProject[];
    totalFiles: number;
    total: number;
    page: number;
    totalPages: number;
}

// ============================================
// Users API
// ============================================

export interface UserApiData {
    id: string;
    name: string;
    email: string;
    role: UserRole;
    created_at: string;
}

export interface UsersApiResponse {
    users: UserApiData[];
    total: number;
    page: number;
    totalPages: number;
}

// ============================================
// Audit Logs API
// ============================================

export interface AuditLogApiData {
    id: string;
    action: string;
    outcome: "success" | "failure";
    actorUserId: string | null;
    actorEmail: string | null;
    targetType: string | null;
    targetId: string | null;
    ip: string | null;
    userAgent: string | null;
    requestId: string | null;
    details: Record<string, unknown> | null;
    created_at: string;
}

export interface AuditLogsApiResponse {
    logs: AuditLogApiData[];
    total: number;
    page: number;
    totalPages: number;
}

// ============================================
// Dashboard Stats API
// ============================================

export interface DashboardStatsApiResponse {
    totalProjects: number;
    totalDocuments: number;
    totalUsers: number;
    recentFiles: AdminDocumentFile[];
}

// ============================================
// File Upload API
// ============================================

export interface FileUploadApiResponse {
    success: boolean;
    message: string;
    fileId: string;
    file: {
        id: string;
        originalFileName: string;
        downloadUrl: string;
        previewUrl: string;
    };
    project: {
        id: string;
        name: string;
        description: string | null;
    };
}

export interface UserDocumentsApiResponse {
    items: AdminDocumentFile[];
    nextCursor: string | null;
}

// ============================================
// Project Status Update API
// ============================================

export interface ProjectStatusUpdateRequest {
    projectId: string;
    expectedVersion: number;
    status?: string;
    /** Empty clears the note. Omitted keeps it. */
    statusNote?: string;
    /** Null clears the program. Omitted keeps it. */
    programId?: number | null;
    allowCoOwners?: boolean;
    coOwnerUserIds?: number[];
}

export interface ProjectStatusUpdateResponse {
    success: boolean;
    changed: boolean;
    project: AdminProject;
    message: string;
}
