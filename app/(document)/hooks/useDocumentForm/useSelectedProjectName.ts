"use client";

import { useCallback, useMemo, useState, type ChangeEvent } from "react";
import useSWR from "swr";
import type { ProjectSummariesApiResponse } from "@/type";
import { API_ROUTES } from "@/lib/shared/constants";

type FormChangeEvent = ChangeEvent<HTMLInputElement | HTMLTextAreaElement>;

interface UseSelectedProjectNameReturn<T> {
    formData: T;
    trackProjectNameEdit: (event: FormChangeEvent) => void;
    resetProjectNameEdit: () => void;
}

/** Shows the selected project's saved name until the user edits the field. */
export function useSelectedProjectName<T extends object>(
    formData: T,
    projectId?: string,
): UseSelectedProjectNameReturn<T> {
    const [isEdited, setIsEdited] = useState(false);
    const { data } = useSWR<ProjectSummariesApiResponse>(
        projectId ? API_ROUTES.PROJECTS_SUMMARY : null,
    );
    const selectedName = data?.projects.find(
        (project) => project.id === projectId,
    )?.name;

    const resolvedFormData = useMemo(
        () =>
            isEdited || !selectedName || !("projectName" in formData)
                ? formData
                : { ...formData, projectName: selectedName },
        [formData, isEdited, selectedName],
    );
    const trackProjectNameEdit = useCallback((event: FormChangeEvent): void => {
        if (event.target.name === "projectName") setIsEdited(true);
    }, []);
    const resetProjectNameEdit = useCallback(
        (): void => setIsEdited(false),
        [],
    );

    return {
        formData: resolvedFormData,
        trackProjectNameEdit,
        resetProjectNameEdit,
    };
}
