// Types
export type {
    RawProject,
    RawFile,
    RawAttachment,
    PaginatedProjectsResult,
    AdminProjectMutationResult,
    UpdateAdminProjectParams,
} from "./types";

// Constants
export {
    PROJECT_INCLUDE,
} from "./constants";

export {
    buildProjectAccessWhere,
    buildProjectMemberAccessWhere,
    buildUserProjectsAccessWhere,
    userCanAccessProject,
} from "./projectAccess";

export {
    buildAccessibleUserFileWhere,
    canAccessProjectFile,
} from "./fileAccess";

// Sanitizers
export {
    sanitizeAttachments,
    sanitizeFiles,
    sanitizeProjects,
    sanitizeOrphanFiles,
    collectAttachmentPaths,
    filterOutAttachments,
} from "./sanitizers";

// Queries
export {
    getAllProjectsPaginated,
    getProjectSummariesByUserId,
    getUserProjectStats,
    getProjectsByUserIdPaginated,
    findProjectByIdAndUser,
    getEditableProject,
    getAdminProjectById,
    getUserFilesPaginated,
    getAllFilesPaginated,
} from "./queries";

// Mutations
export {
    updateAdminProjectWithAudit,
    createProjectWithAudit,
    updateProjectWithAudit,
    deleteProjectWithAudit,
} from "./mutations";

// Document generation
export {
    bindDocumentProject,
    resolveDocumentProject,
    type DocumentProjectTarget,
} from "./documentProject";
