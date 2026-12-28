import type { Prisma } from "@prisma/client";
import type { NextResponse } from "next/server";
import {
    bindDocumentProject,
    type DocumentProjectTarget,
} from "@/lib/services/projectService";
import { createUserFileRecord } from "./projectService";
import {
    buildSuccessResponse,
    createDocumentResponseBody,
} from "./responseBuilder";
import type {
    DocumentIdempotencyContext,
    DocumentRecordCompletion,
    ProjectResult,
} from "./types";

interface GeneratedFile {
    fileName: string;
    storagePath: string;
    fileSize: number;
    extension: string;
}

export interface DocumentRecorder {
    /** Locks and rechecks the project. Call first when a transaction does other work. */
    bindProject(tx: Prisma.TransactionClient): Promise<void>;
    /** Stores the file against the bound project and returns the file ID. */
    record(tx: Prisma.TransactionClient, file: GeneratedFile): Promise<number>;
    completion: DocumentRecordCompletion | undefined;
    respond(resourceId: number | null): NextResponse;
}

/**
 * Keeps project creation or restoration, the file record, quota and
 * idempotency completion in the caller's single persistence transaction.
 */
export function createDocumentRecorder(
    target: DocumentProjectTarget,
    userId: number,
    idempotency?: DocumentIdempotencyContext,
): DocumentRecorder {
    let boundProject: ProjectResult | null = null;

    const bind = async (
        tx: Prisma.TransactionClient,
    ): Promise<ProjectResult> => {
        boundProject ??= await bindDocumentProject(tx, userId, target);
        return boundProject;
    };
    const requireProject = (): ProjectResult => {
        if (!boundProject) throw new Error("DOCUMENT_PROJECT_REQUIRED");
        return boundProject;
    };

    return {
        bindProject: async (tx) => {
            await bind(tx);
        },
        record: async (tx, file) => {
            const project = await bind(tx);
            const savedFile = await createUserFileRecord({
                userId,
                projectId: project.id,
                originalFileName: file.fileName,
                storagePath: file.storagePath,
                fileSize: file.fileSize,
                extension: file.extension,
                transaction: tx,
            });
            return savedFile.id;
        },
        completion: idempotency
            ? (tx, resourceId) =>
                  idempotency.complete(
                      tx,
                      resourceId,
                      createDocumentResponseBody(resourceId, requireProject()),
                  )
            : undefined,
        respond: (resourceId) => {
            if (resourceId === null) {
                throw new Error("DOCUMENT_RESOURCE_ID_REQUIRED");
            }
            return buildSuccessResponse(resourceId, requireProject());
        },
    };
}
