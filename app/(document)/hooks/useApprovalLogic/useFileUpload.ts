"use client";

import { useCallback, useRef } from "react";
import {
    readOperationResult,
    type UnresolvedPhase,
} from "@/lib/client/upload/operationOutcome";
import { type UseFileUploadProps, type UseFileUploadReturn } from "./types";
import { createUploadIdempotencyKey, fetchWithUploadRetry } from "../uploadRequest";
import { parseUploadedFileId } from "../uploadedFile";

/** Its message is written for the user. Other errors must not be shown. */
export class AttachmentUploadError extends Error {}

/** One selected attachment. The File object is its identity, never its name. */
interface AttachmentUpload {
    owner: string;
    key: string;
    body: FormData;
    uncertain: boolean;
    fileId: string | null;
    /** A replay may return a file that something else already relies on. */
    replayed: boolean;
    /** A document that uses this file was, or may have been, created. */
    adopted: boolean;
}

function unresolvedMessage(phase: UnresolvedPhase, fileName: string): string {
    if (phase === "unknown") {
        return `ยังไม่สามารถยืนยันผลการอัปโหลดไฟล์แนบ "${fileName}" ได้ กรุณาส่งอีกครั้งเพื่อตรวจสอบคำขอเดิม ระบบจะไม่อัปโหลดไฟล์ซ้ำ`;
    }
    if (phase === "processing") {
        return `ไฟล์แนบ "${fileName}" กำลังอัปโหลดอยู่ กรุณารอสักครู่แล้วส่งอีกครั้ง`;
    }
    return `ไฟล์แนบ "${fileName}" ต้องได้รับการตรวจสอบ กรุณาตรวจสอบรายการเอกสาร หากไม่พบไฟล์ ให้นำไฟล์นี้ออกแล้วเลือกใหม่`;
}

async function deleteUploadedFile(fileId: string): Promise<void> {
    try {
        const response = await fetchWithUploadRetry(
            `/api/user-docs/${encodeURIComponent(fileId)}`,
            { method: "DELETE" },
            createUploadIdempotencyKey(),
        );
        if (!response.ok && response.status !== 404) {
            console.error(`Failed to clean up uploaded file ${fileId}`);
        }
    } catch (error) {
        console.error(`Failed to clean up uploaded file ${fileId}:`, error);
    }
}

/**
 * Uploads each attachment once for as long as the form is open. Files are never
 * deleted because a request failed or its outcome is unclear.
 */
export function useFileUpload({
    session,
    projectId,
}: UseFileUploadProps): UseFileUploadReturn {
    const uploads = useRef(new Map<File, AttachmentUpload>());
    const userId = session?.user?.id;
    const userEmail = session?.user?.email;
    const owner = `${userId ?? ""}:${projectId}`;

    const uploadAttachmentFiles = useCallback(
        async (files: File[]): Promise<string[]> => {
            if (!projectId) {
                throw new AttachmentUploadError(
                    "กรุณาเลือกโครงการก่อนอัปโหลดไฟล์",
                );
            }

            const fileIds: string[] = [];
            for (const file of files) {
                let upload = uploads.current.get(file);
                if (!upload || upload.owner !== owner) {
                    const body = new FormData();
                    body.append("file", file);
                    body.append("projectId", projectId);
                    if (userId) body.append("userId", userId);
                    if (userEmail) body.append("userEmail", userEmail);
                    upload = {
                        owner,
                        key: createUploadIdempotencyKey(),
                        body,
                        uncertain: false,
                        fileId: null,
                        replayed: false,
                        adopted: false,
                    };
                    uploads.current.set(file, upload);
                }
                if (upload.fileId !== null) {
                    fileIds.push(upload.fileId);
                    continue;
                }

                const current = upload;
                const result = await fetchWithUploadRetry(
                    "/api/file-upload",
                    { method: "POST", body: current.body },
                    current.key,
                    undefined,
                    () => {
                        current.uncertain = true;
                    },
                )
                    .then((response) =>
                        readOperationResult(
                            response,
                            parseUploadedFileId,
                            current.uncertain,
                            `อัปโหลดไฟล์แนบ "${file.name}" ไม่สำเร็จ`,
                        ),
                    )
                    .catch((error: unknown) => {
                        console.error("Attachment upload is unconfirmed:", error);
                        return { phase: "unknown", detail: null } as const;
                    });

                if (result.phase === "failed") {
                    uploads.current.delete(file);
                    throw new AttachmentUploadError(result.message);
                }
                if (result.phase !== "completed") {
                    current.uncertain = true;
                    throw new AttachmentUploadError(
                        unresolvedMessage(result.phase, file.name),
                    );
                }
                current.fileId = result.data;
                current.replayed = result.replayed;
                fileIds.push(result.data);
            }
            return fileIds;
        },
        [owner, projectId, userId, userEmail],
    );

    const adoptAttachmentFiles = useCallback((files: File[]): void => {
        for (const file of files) {
            const upload = uploads.current.get(file);
            if (upload) upload.adopted = true;
        }
    }, []);

    const discardAttachmentsExcept = useCallback(
        async (files: File[]): Promise<void> => {
            const kept = new Set(files);
            const removed = [...uploads.current].filter(
                ([file, upload]) => !kept.has(file) || upload.owner !== owner,
            );
            await Promise.all(
                removed.map(async ([file, upload]) => {
                    uploads.current.delete(file);
                    const { fileId } = upload;
                    if (
                        fileId !== null &&
                        upload.owner === owner &&
                        !upload.replayed &&
                        !upload.adopted
                    ) {
                        await deleteUploadedFile(fileId);
                        return;
                    }
                    if (fileId !== null || upload.uncertain) {
                        console.warn("ATTACHMENT_RETAINED", { fileId });
                    }
                }),
            );
        },
        [owner],
    );

    return {
        uploadAttachmentFiles,
        adoptAttachmentFiles,
        discardAttachmentsExcept,
    };
}
