"use client";

import { type ChangeEvent, type FormEvent } from "react";
import type { OperationRecovery } from "@/components/OperationRecoveryNotice";
import { type Session } from "@/lib/server/auth/types";
import { type ApprovalData } from "@/config/initialData";

// =====================================================
// Input Props
// =====================================================

export interface UseApprovalLogicProps {
    formData: ApprovalData;
    setFormData: React.Dispatch<React.SetStateAction<ApprovalData>>;
    session: Session | null;
    projectId: string;
    isSubmitting: boolean;
    setMessage: (message: string | null) => void;
    setIsError: (isError: boolean) => void;
    setIsSubmitting: (isSubmitting: boolean) => void;
    setIsSuccessModalOpen: (isOpen: boolean) => void;
}

// =====================================================
// Return Types
// =====================================================

export interface UseApprovalLogicReturn {
    signatureFile: File | null;
    signaturePreview: string | null;
    signatureCanvasData: string | null;
    attachmentFiles: File[];
    addAttachment: () => void;
    removeAttachment: (index: number) => void;
    updateAttachment: (index: number, value: string) => void;
    handleFileChange: (e: ChangeEvent<HTMLInputElement>) => void;
    handleSignatureCanvasChange: (signatureDataURL: string | null) => void;
    clearSignatureFile: () => void;
    clearSignatureCanvas: () => void;
    handleAttachmentFilesChange: (e: ChangeEvent<HTMLInputElement>) => void;
    removeAttachmentFile: (index: number) => void;
    handleApprovalSubmit: (e: FormEvent<HTMLFormElement>) => Promise<void>;
    recovery: OperationRecovery;
    getPreviewError: () => string | null;
}

export interface UseSignatureHandlersReturn {
    signatureFile: File | null;
    signaturePreview: string | null;
    signatureCanvasData: string | null;
    handleFileChange: (e: ChangeEvent<HTMLInputElement>) => void;
    handleSignatureCanvasChange: (signatureDataURL: string | null) => void;
    clearSignatureFile: () => void;
    clearSignatureCanvas: () => void;
}

export interface UseAttachmentHandlersReturn {
    attachmentFiles: File[];
    addAttachment: () => void;
    removeAttachment: (index: number) => void;
    updateAttachment: (index: number, value: string) => void;
    handleAttachmentFilesChange: (e: ChangeEvent<HTMLInputElement>) => void;
    removeAttachmentFile: (index: number) => void;
}

export interface UseFileUploadProps {
    session: Session | null;
    projectId: string;
}

export interface UseFileUploadReturn {
    /**
     * Uploads what is not confirmed yet and returns the IDs in file order. It
     * stops early, with fewer IDs, once isCurrent returns false.
     */
    uploadAttachmentFiles: (
        files: File[],
        isCurrent: () => boolean,
    ) => Promise<string[]>;
    /** True when an upload of this form is, or may be, stored. */
    hasStoredAttachments: () => boolean;
    /** Marks files that a created, or possibly created, document uses. */
    adoptAttachmentFiles: (files: File[]) => void;
    /**
     * Forgets this account's other files of the project and deletes those that
     * nothing can be using.
     */
    discardAttachmentsExcept: (files: File[]) => Promise<void>;
}

export interface UseFormSubmitProps
    extends UseApprovalLogicProps, UseFileUploadReturn {
    signatureFile: File | null;
    signatureCanvasData: string | null;
    attachmentFiles: File[];
}
