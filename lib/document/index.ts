// Types
export type {
    DocumentSaveResult,
    DocumentIdempotencyContext,
    DocumentRecordCompletion,
    ProjectResult,
    DocxModule,
    DocxParserOptions,
} from "./types";

// Session (re-exported from sessionService for backward compatibility)
export {
    validateSession,
    isSessionError,
    type SessionValidationResult,
} from "@/lib/services/sessionService";

// Template Renderer (Docxtemplater)
export { createDocxRenderer, loadTemplate } from "./templateRenderer";

// Storage
export {
    saveDocumentToStorage,
    saveDocumentToStorageInTransaction,
} from "./storage";

// Project Service
export {
    assertSingleValueFields,
    createUserFileRecord,
    resolveDocumentProjectFromForm,
} from "./projectService";
export {
    createDocumentRecorder,
    type DocumentRecorder,
} from "./documentRecorder";

// Response
export {
    handleDocumentError,
    buildSuccessResponse,
    createDocumentResponseBody,
} from "./responseBuilder";

// Utils
export {
    fixThaiDistributed,
    normalizeRichEditorText,
    generateUniqueFilename,
    getMimeType,
} from "./fixThaiwordUtils";
