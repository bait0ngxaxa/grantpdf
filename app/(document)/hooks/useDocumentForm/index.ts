"use client";

import { useCallback, type ChangeEvent } from "react";
import {
    type UseDocumentFormOptions,
    type UseDocumentFormReturn,
} from "./types";
import { useFormState } from "./useFormState";
import { useFormHandlers } from "./useFormHandlers";
import { useFormSubmit } from "./useFormSubmit";
import { useSelectedProjectName } from "./useSelectedProjectName";
import { checkIsDirty } from "./helpers";
import { useDocumentAuth } from "../../contexts/DocumentAuthContext";

export type { UseDocumentFormOptions, UseDocumentFormReturn } from "./types";

export function useDocumentForm<T extends object>({
    initialData,
    apiEndpoint,
    documentType,
    projectId,
    prepareFormData,
    onSuccess,
}: UseDocumentFormOptions<T>): UseDocumentFormReturn<T> {
    const { session } = useDocumentAuth();

    // Form state
    const {
        formData: enteredFormData,
        setFormData,
        isSubmitting,
        setIsSubmitting,
        message,
        setMessage,
        isError,
        setIsError,
        isSuccessModalOpen,
        setIsSuccessModalOpen,
        generatedFileUrl,
        setGeneratedFileUrl,
    } = useFormState<T>(initialData);

    const { formData, trackProjectNameEdit, resetProjectNameEdit } =
        useSelectedProjectName(enteredFormData, projectId);

    // Form handlers
    const { handleChange: updateField, resetForm: resetFields } = useFormHandlers({
        initialData,
        setFormData,
        setMessage,
        setIsError,
        setGeneratedFileUrl,
    });

    const handleChange = useCallback(
        (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
            trackProjectNameEdit(event);
            updateField(event);
        },
        [trackProjectNameEdit, updateField],
    );
    const resetForm = useCallback((): void => {
        resetProjectNameEdit();
        resetFields();
    }, [resetProjectNameEdit, resetFields]);

    // Form submit
    const { handleSubmit, recovery } = useFormSubmit({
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
    });

    // Calculate isDirty
    const isDirty = checkIsDirty(enteredFormData);

    return {
        // State
        formData,
        setFormData,
        isSubmitting,
        setIsSubmitting,
        message,
        isError,
        isSuccessModalOpen,
        setIsSuccessModalOpen,
        generatedFileUrl,
        setGeneratedFileUrl,

        // Handlers
        handleChange,
        handleSubmit,
        isDirty,
        recovery,

        // Utilities
        resetForm,
        setMessage,
        setIsError,
    };
}
