"use client";

import { useCallback, type FormEvent } from "react";
import type { OperationRecovery } from "@/components/OperationRecoveryNotice";
import {
    useLogicalOperation,
    type OperationResult,
} from "@/lib/client/upload";
import { type UseFormSubmitProps } from "./types";
import { buildFormData, appendSessionInfo } from "./helpers";
import {
    parseDocumentSuccess,
    sendDocumentRequest,
    type DocumentSuccess,
} from "../documentRequest";

interface UseFormSubmitReturn {
    handleSubmit: (e: FormEvent<HTMLFormElement>) => Promise<void>;
    recovery: OperationRecovery;
}

export function useFormSubmit<T extends object>({
    session,
    formData,
    apiEndpoint,
    documentType,
    projectId,
    prepareFormData,
    onSuccess,
    isSubmitting,
    setIsSubmitting,
    setMessage,
    setIsError,
    setGeneratedFileUrl,
    setIsSuccessModalOpen,
}: UseFormSubmitProps<T>): UseFormSubmitReturn {
    const { unresolved, isBusy, submit, retry, startNew } =
        useLogicalOperation<DocumentSuccess>({
            userId: session?.user?.id ?? "",
            scope: apiEndpoint,
            send: sendDocumentRequest,
            parseSuccess: parseDocumentSuccess,
            failureMessage: `ไม่สามารถสร้างเอกสาร ${documentType} ได้`,
        });

    const execute = useCallback(
        async (
            action: () => Promise<OperationResult<DocumentSuccess> | null>,
        ): Promise<void> => {
            // Checked before any state changes: a second event in the same turn
            // still sees the old isSubmitting value.
            if (isBusy()) return;
            setIsSubmitting(true);
            setMessage(null);
            setGeneratedFileUrl(null);
            setIsError(false);

            try {
                const result = await action();
                if (result?.phase === "completed") {
                    const { downloadUrl, projectName, body } = result.data;
                    setGeneratedFileUrl(downloadUrl);
                    setMessage(
                        `สร้างเอกสาร ${documentType} สำเร็จแล้ว!${
                            projectName ? ` โครงการ: ${projectName}` : ""
                        }`,
                    );
                    setIsSuccessModalOpen(true);
                    onSuccess?.(body);
                } else if (result?.phase === "failed") {
                    setMessage(`เกิดข้อผิดพลาด: ${result.message}`);
                    setIsError(true);
                }
            } finally {
                // The form may have moved on to an operation of its own.
                if (!isBusy()) setIsSubmitting(false);
            }
        },
        [
            isBusy,
            documentType,
            onSuccess,
            setIsSubmitting,
            setMessage,
            setIsError,
            setGeneratedFileUrl,
            setIsSuccessModalOpen,
        ],
    );

    const handleSubmit = useCallback(
        async (e: FormEvent<HTMLFormElement>): Promise<void> => {
            e.preventDefault();

            if (!session) {
                setMessage("คุณต้องเข้าสู่ระบบก่อน");
                setIsError(true);
                return;
            }

            await execute(() => {
                const content = buildFormData(formData);
                appendSessionInfo(content, session, projectId);
                prepareFormData?.(formData, content);
                return submit({ url: apiEndpoint, content });
            });
        },
        [
            session,
            formData,
            apiEndpoint,
            projectId,
            prepareFormData,
            execute,
            submit,
            setMessage,
            setIsError,
        ],
    );

    return {
        handleSubmit,
        recovery: {
            unresolved,
            isSubmitting,
            onRetry: () => void execute(retry),
            onStartNew: startNew,
        },
    };
}
