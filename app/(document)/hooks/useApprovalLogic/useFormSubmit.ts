"use client";

import { useCallback, useRef, type FormEvent } from "react";
import type { OperationRecovery } from "@/components/OperationRecoveryNotice";
import { type ApprovalData, approvalFixedValues } from "@/config/initialData";
import {
    useLogicalOperation,
    type OperationResult,
} from "@/lib/client/upload";
import { ATTACHMENT_UNAVAILABLE_CODE } from "@/lib/shared/constants";
import { type UseFormSubmitProps } from "./types";
import {
    dataURLtoFile,
    validateAttachments,
    validateSignature,
} from "./helpers";
import { AttachmentUploadError } from "./useFileUpload";
import {
    parseDocumentSuccess,
    sendDocumentRequest,
    type DocumentSuccess,
} from "../documentRequest";

const APPROVAL_ENDPOINT = "/api/generate/approval";
const FAILURE_MESSAGE = "ไม่สามารถสร้างเอกสาร Word ได้";
/** Stands for the selected files until their uploads have IDs. Never sent. */
const SELECTED_FILE_FIELD = "selectedAttachmentFile";

interface UseFormSubmitReturn {
    handleApprovalSubmit: (e: FormEvent<HTMLFormElement>) => Promise<void>;
    recovery: OperationRecovery;
}

export function useFormSubmit({
    formData,
    session,
    projectId,
    isSubmitting,
    setMessage,
    setIsError,
    setIsSubmitting,
    setIsSuccessModalOpen,
    signatureFile,
    signatureCanvasData,
    attachmentFiles,
    uploadAttachmentFiles,
    hasStoredAttachments,
    adoptAttachmentFiles,
    discardAttachmentsExcept,
}: UseFormSubmitProps): UseFormSubmitReturn {
    const sentFiles = useRef<File[]>([]);
    const { unresolved, isBusy, submit, retry, startNew } =
        useLogicalOperation<DocumentSuccess>({
            userId: session?.user?.id ?? "",
            scope: APPROVAL_ENDPOINT,
            send: sendDocumentRequest,
            parseSuccess: parseDocumentSuccess,
            failureMessage: FAILURE_MESSAGE,
        });

    const execute = useCallback(
        async (
            action: () => Promise<OperationResult<DocumentSuccess> | null>,
        ): Promise<void> => {
            if (isBusy()) return;
            setIsSubmitting(true);
            setMessage(null);
            setIsError(false);

            try {
                const result = await action();
                // Also without a result: the document may exist all the same.
                if (result?.phase !== "failed") {
                    adoptAttachmentFiles(sentFiles.current);
                }
                if (!result) return;
                if (result.phase === "completed") {
                    setIsSuccessModalOpen(true);
                } else if (result.phase === "failed") {
                    if (result.code === ATTACHMENT_UNAVAILABLE_CODE) {
                        // Reusing a file that no longer exists can never work.
                        void discardAttachmentsExcept([]);
                    }
                    setMessage(result.message);
                    setIsError(true);
                }
            } catch (error: unknown) {
                console.error("Error preparing approval request:", error);
                setMessage(
                    error instanceof AttachmentUploadError
                        ? error.message
                        : FAILURE_MESSAGE,
                );
                setIsError(true);
            } finally {
                // The form may have moved on to an operation of its own.
                if (!isBusy()) setIsSubmitting(false);
            }
        },
        [
            isBusy,
            adoptAttachmentFiles,
            discardAttachmentsExcept,
            setMessage,
            setIsError,
            setIsSubmitting,
            setIsSuccessModalOpen,
        ],
    );

    const handleApprovalSubmit = useCallback(
        async (e: FormEvent<HTMLFormElement>): Promise<void> => {
            e.preventDefault();
            if (isBusy()) return;

            // Validate session
            if (!session) {
                setMessage("คุณต้องเข้าสู่ระบบก่อน");
                setIsError(true);
                return;
            }

            // Validate signature
            const signatureError = validateSignature(
                signatureFile,
                signatureCanvasData,
            );
            if (signatureError) {
                setMessage(signatureError);
                setIsError(true);
                return;
            }

            // Validate attachments
            const attachmentError = validateAttachments(
                formData.attachments,
                attachmentFiles,
            );
            if (attachmentError) {
                setMessage(attachmentError);
                setIsError(true);
                return;
            }

            const content = new FormData();

            // Append form data
            Object.keys(formData).forEach((key) => {
                if (key === "attachments") {
                    content.append(
                        "attachments",
                        JSON.stringify(formData.attachments),
                    );
                } else {
                    content.append(
                        key,
                        formData[key as keyof ApprovalData] as string,
                    );
                }
            });

            // Append fixed values
            Object.entries(approvalFixedValues).forEach(([key, value]) => {
                content.append(key, value);
            });

            // Handle signature file
            if (signatureFile) {
                content.append("signatureFile", signatureFile);
            }

            // Handle canvas signature
            if (signatureCanvasData) {
                const canvasSignatureFile = dataURLtoFile(
                    signatureCanvasData,
                    "canvas-signature.png",
                );

                if (!canvasSignatureFile) {
                    setMessage("เกิดข้อผิดพลาดในการประมวลผลลายเซ็น");
                    setIsError(true);
                    return;
                }

                content.append("canvasSignatureFile", canvasSignatureFile);
            }

            // Append user info
            if (session.user?.id) {
                content.append("userId", session.user.id.toString());
            }
            if (session.user?.email) {
                content.append("userEmail", session.user.email);
            }

            // Append project ID
            if (projectId) {
                content.append("projectId", projectId);
            }
            for (const file of attachmentFiles) {
                content.append(SELECTED_FILE_FIELD, file);
            }

            const prepareBody = async (
                isCurrent: () => boolean,
            ): Promise<FormData> => {
                sentFiles.current = [];
                void discardAttachmentsExcept(attachmentFiles);
                const body = new FormData();
                for (const [name, value] of content.entries()) {
                    if (name !== SELECTED_FILE_FIELD) body.append(name, value);
                }
                if (attachmentFiles.length > 0) {
                    const fileIds = await uploadAttachmentFiles(
                        attachmentFiles,
                        isCurrent,
                    );
                    body.append("attachmentFileIds", JSON.stringify(fileIds));
                }
                sentFiles.current = attachmentFiles;
                return body;
            };

            await execute(() =>
                submit({
                    url: APPROVAL_ENDPOINT,
                    content,
                    prepareBody,
                    preparationMayHaveStored: hasStoredAttachments,
                }),
            );
        },
        [
            isBusy,
            formData,
            session,
            projectId,
            signatureFile,
            signatureCanvasData,
            attachmentFiles,
            uploadAttachmentFiles,
            hasStoredAttachments,
            discardAttachmentsExcept,
            execute,
            submit,
            setMessage,
            setIsError,
        ],
    );

    return {
        handleApprovalSubmit,
        recovery: {
            unresolved,
            isSubmitting,
            onRetry: () => void execute(retry),
            onStartNew: startNew,
        },
    };
}
