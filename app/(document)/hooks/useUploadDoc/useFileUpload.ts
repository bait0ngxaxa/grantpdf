"use client";

import { useCallback } from "react";
import type { OperationRecovery } from "@/components/OperationRecoveryNotice";
import {
    sendUploadRequest,
    useLogicalOperation,
    type OperationResult,
} from "@/lib/client/upload";
import { type FileUploadProps } from "./types";
import { parseUploadedFileId } from "../uploadedFile";

const UPLOAD_ENDPOINT = "/api/file-upload";

/** Names the stored file, which can differ from the one selected since. */
function parseUploadedFileName(body: unknown): string | null {
    if (parseUploadedFileId(body) === null) return null;
    const { file } = body as { file: { originalFileName?: unknown } };
    return typeof file.originalFileName === "string"
        ? file.originalFileName
        : "";
}

interface UseFileUploadReturn {
    handleUpload: () => Promise<void>;
    recovery: OperationRecovery;
}

export function useFileUpload({
    userId,
    selectedFile,
    selectedProjectId,
    fileInputRef,
    isUploading,
    setIsUploading,
    setUploadMessage,
    setUploadSuccess,
    setSelectedFile,
}: FileUploadProps): UseFileUploadReturn {
    const { unresolved, isBusy, submit, retry, startNew } =
        useLogicalOperation<string>({
            userId,
            scope: UPLOAD_ENDPOINT,
            send: sendUploadRequest,
            parseSuccess: parseUploadedFileName,
            failureMessage: "เกิดข้อผิดพลาดในการอัพโหลด",
        });

    const execute = useCallback(
        async (
            action: () => Promise<OperationResult<string> | null>,
        ): Promise<void> => {
            if (isBusy()) return;
            setIsUploading(true);
            setUploadMessage("");
            setUploadSuccess(false);

            try {
                const result = await action();
                if (result?.phase === "completed") {
                    setUploadMessage(
                        result.data
                            ? `อัพโหลดไฟล์ "${result.data}" สำเร็จ!`
                            : "อัพโหลดไฟล์สำเร็จ!",
                    );
                    setUploadSuccess(true);
                    setSelectedFile(null);
                    if (fileInputRef.current) {
                        fileInputRef.current.value = "";
                    }
                } else if (result?.phase === "failed") {
                    setUploadMessage(result.message);
                }
            } finally {
                // The form may have moved on to an operation of its own.
                if (!isBusy()) setIsUploading(false);
            }
        },
        [
            isBusy,
            fileInputRef,
            setIsUploading,
            setUploadMessage,
            setUploadSuccess,
            setSelectedFile,
        ],
    );

    const handleUpload = useCallback(async (): Promise<void> => {
        if (!selectedFile) {
            setUploadMessage("กรุณาเลือกไฟล์ก่อน");
            setUploadSuccess(false);
            return;
        }

        if (!selectedProjectId) {
            setUploadMessage("กรุณาเลือกโครงการก่อน");
            setUploadSuccess(false);
            return;
        }

        await execute(() => {
            const content = new FormData();
            content.append("file", selectedFile);
            content.append("projectId", selectedProjectId);
            return submit({ url: UPLOAD_ENDPOINT, content });
        });
    }, [
        selectedFile,
        selectedProjectId,
        execute,
        submit,
        setUploadMessage,
        setUploadSuccess,
    ]);

    return {
        handleUpload,
        recovery: {
            unresolved,
            isSubmitting: isUploading,
            onRetry: () => void execute(retry),
            onStartNew: startNew,
        },
    };
}
