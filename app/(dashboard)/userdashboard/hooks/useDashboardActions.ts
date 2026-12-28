import { useState, useCallback, useLayoutEffect, useRef } from "react";
import type { Project } from "@/type";
import { API_ROUTES } from "@/lib/shared/constants";
import { toast } from "sonner";
import { hasProjectDraftChanges } from "@/lib/domain/projects/draftChanges";
import {
    ApiRequestError,
    isProjectVersionConflict,
    readApiRequestError,
} from "@/lib/shared/http/apiRequestError";

/** The project as it was shown when the user chose to delete it. */
export type ProjectToDelete = Pick<Project, "id" | "version">;

/** What the edit form needs from the latest stored project. */
export interface LatestProjectValues {
    name: string;
    description: string | null;
    version: number;
}

export interface ProjectEditConflict {
    /** Null until the latest project is loaded. */
    latest: LatestProjectValues | null;
}

interface DashboardActionsParams {
    fetchUserData: () => Promise<void>;
    setShowDeleteModal: (show: boolean) => void;
    setShowEditProjectModal: (show: boolean) => void;
    setShowCreateProjectModal: (show: boolean) => void;
    fileToDelete: string | null;
    setFileToDelete: React.Dispatch<React.SetStateAction<string | null>>;
    projectToDelete: ProjectToDelete | null;
    setProjectToDelete: React.Dispatch<
        React.SetStateAction<ProjectToDelete | null>
    >;
    projectToEdit: Project | null;
    setProjectToEdit: React.Dispatch<React.SetStateAction<Project | null>>;
    editProjectName: string;
    setEditProjectName: (name: string) => void;
    editProjectDescription: string;
    setEditProjectDescription: (desc: string) => void;
    newProjectName: string;
    setNewProjectName: (name: string) => void;
    newProjectDescription: string;
    setNewProjectDescription: (desc: string) => void;
    selectedProgramId: number | null;
    setSelectedProgramId: (id: number | null) => void;
}

function normalizeOptionalText(value: string): string | undefined {
    const trimmedValue = value.trim();
    return trimmedValue === "" ? undefined : trimmedValue;
}

export function useDashboardActions(params: DashboardActionsParams) {
    const {
        fetchUserData,
        setShowDeleteModal,
        setShowEditProjectModal,
        setShowCreateProjectModal,
        fileToDelete,
        setFileToDelete,
        projectToDelete,
        setProjectToDelete,
        projectToEdit,
        setProjectToEdit,
        editProjectName,
        setEditProjectName,
        editProjectDescription,
        setEditProjectDescription,
        newProjectName,
        setNewProjectName,
        newProjectDescription,
        setNewProjectDescription,
        selectedProgramId,
        setSelectedProgramId,
    } = params;

    const [isCreatingProject, setIsCreatingProject] = useState(false);
    const [isUpdatingProject, setIsUpdatingProject] = useState(false);
    const [isDeleting, setIsDeleting] = useState(false);
    const [editConflict, setEditConflict] =
        useState<ProjectEditConflict | null>(null);
    const [isReloadingProject, setIsReloadingProject] = useState(false);
    // State updates arrive after a second click, so a ref guards the request.
    const isMutatingProjectRef = useRef(false);

    // Counts openings, so a slow answer notices that its form was closed, even
    // when the same project is open again.
    const editSessionRef = useRef(0);
    // The opening whose reload is running, if any.
    const reloadingSessionRef = useRef<number | null>(null);
    const editedProjectId = projectToEdit?.id ?? null;
    useLayoutEffect(() => {
        editSessionRef.current += 1;
    }, [editedProjectId]);

    // A reload must merge the input as it is when the answer arrives.
    const editFormRef = useRef({
        project: projectToEdit,
        name: editProjectName,
        description: editProjectDescription,
    });
    useLayoutEffect(() => {
        editFormRef.current = {
            project: projectToEdit,
            name: editProjectName,
            description: editProjectDescription,
        };
    }, [projectToEdit, editProjectName, editProjectDescription]);

    const refreshAfterSave = useCallback(async (): Promise<void> => {
        try {
            await fetchUserData();
        } catch (error: unknown) {
            console.error("Error refreshing projects:", error);
            toast.warning("บันทึกแล้ว แต่โหลดรายการล่าสุดไม่สำเร็จ", {
                description: "กรุณารีเฟรชหน้าเพื่อดูข้อมูลล่าสุด",
            });
        }
    }, [fetchUserData]);

    const getApiErrorMessage = (data: unknown, fallback: string): string => {
        if (
            typeof data === "object" &&
            data !== null &&
            "error" in data &&
            typeof (data as { error?: unknown }).error === "string"
        ) {
            return (data as { error: string }).error;
        }

        return fallback;
    };

    // Delete file action
    const onConfirmDeleteFile = useCallback(async () => {
        if (!fileToDelete || isDeleting) return;
        setIsDeleting(true);

        try {
            const res = await fetch(`${API_ROUTES.USER_DOCS}/${fileToDelete}`, {
                method: "DELETE",
            });
            if (!res.ok) {
                const data: unknown = await res.json().catch(() => null);
                throw new Error(
                    getApiErrorMessage(
                        data,
                        "ไม่สามารถลบไฟล์ได้ กรุณาลองใหม่อีกครั้ง",
                    ),
                );
            }

            await fetchUserData();
            toast.success("ลบไฟล์สำเร็จ");
            setShowDeleteModal(false);
        } catch (err: unknown) {
            console.error("Error deleting file:", err);
            toast.error("ลบไฟล์ไม่สำเร็จ", {
                description:
                    err instanceof Error
                        ? err.message
                        : "ไม่สามารถลบไฟล์ได้ กรุณาลองใหม่อีกครั้ง",
            });
        } finally {
            setIsDeleting(false);
            setFileToDelete(null);
        }
    }, [
        fileToDelete,
        isDeleting,
        fetchUserData,
        setShowDeleteModal,
        setFileToDelete,
    ]);

    // Delete project action
    const onConfirmDeleteProject = useCallback(async () => {
        if (!projectToDelete || isMutatingProjectRef.current) return;
        isMutatingProjectRef.current = true;
        setIsDeleting(true);

        try {
            const res = await fetch(
                `${API_ROUTES.PROJECTS}/${projectToDelete.id}?expectedVersion=${projectToDelete.version}`,
                {
                    method: "DELETE",
                },
            );
            if (!res.ok) {
                throw await readApiRequestError(
                    res,
                    "ไม่สามารถลบโครงการได้ กรุณาลองใหม่อีกครั้ง",
                );
            }

            setShowDeleteModal(false);
            toast.success("ลบโครงการสำเร็จ");
            await refreshAfterSave();
        } catch (err: unknown) {
            if (isProjectVersionConflict(err)) {
                // Deleting again must start from the refreshed list.
                setShowDeleteModal(false);
                void fetchUserData().catch(() => undefined);
            } else {
                console.error("Error deleting project:", err);
            }
            toast.error("ลบโครงการไม่สำเร็จ", {
                description:
                    err instanceof ApiRequestError
                        ? err.message
                        : "ไม่สามารถลบโครงการได้ กรุณาลองใหม่อีกครั้ง",
            });
        } finally {
            isMutatingProjectRef.current = false;
            setIsDeleting(false);
            setProjectToDelete(null);
        }
    }, [
        projectToDelete,
        fetchUserData,
        refreshAfterSave,
        setShowDeleteModal,
        setProjectToDelete,
    ]);

    // Update project action
    const onConfirmUpdateProject = useCallback(async () => {
        if (
            !projectToEdit ||
            !editProjectName.trim() ||
            (editConflict !== null && editConflict.latest === null) ||
            reloadingSessionRef.current === editSessionRef.current ||
            isMutatingProjectRef.current
        ) {
            return;
        }
        if (
            !hasProjectDraftChanges(
                projectToEdit,
                editProjectName,
                editProjectDescription,
            )
        ) {
            return;
        }

        const session = editSessionRef.current;
        isMutatingProjectRef.current = true;
        setIsUpdatingProject(true);

        try {
            const res = await fetch(
                `${API_ROUTES.PROJECTS}/${projectToEdit.id}`,
                {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        expectedVersion: projectToEdit.version,
                        name: editProjectName.trim(),
                        description: normalizeOptionalText(
                            editProjectDescription,
                        ),
                    }),
                },
            );
            if (!res.ok) {
                throw await readApiRequestError(
                    res,
                    "ไม่สามารถอัปเดตโครงการได้ กรุณาลองใหม่อีกครั้ง",
                );
            }

            if (editSessionRef.current === session) {
                setShowEditProjectModal(false);
                setProjectToEdit(null);
                setEditProjectName("");
                setEditProjectDescription("");
                setEditConflict(null);
            }
            toast.success("อัปเดตโครงการสำเร็จ");
            await refreshAfterSave();
        } catch (err: unknown) {
            if (isProjectVersionConflict(err)) {
                if (editSessionRef.current === session) {
                    setEditConflict({ latest: null });
                }
            } else {
                console.error("Error updating project:", err);
            }
            toast.error("อัปเดตโครงการไม่สำเร็จ", {
                description:
                    err instanceof ApiRequestError
                        ? err.message
                        : "ไม่สามารถอัปเดตโครงการได้ กรุณาลองใหม่อีกครั้ง",
            });
        } finally {
            isMutatingProjectRef.current = false;
            setIsUpdatingProject(false);
        }
    }, [
        projectToEdit,
        editProjectName,
        editProjectDescription,
        editConflict,
        refreshAfterSave,
        setShowEditProjectModal,
        setProjectToEdit,
        setEditProjectName,
        setEditProjectDescription,
    ]);

    // Load the stored project after a conflict without discarding user input
    const reloadProjectToEdit = useCallback(async (): Promise<void> => {
        const session = editSessionRef.current;
        if (
            !projectToEdit ||
            reloadingSessionRef.current === session ||
            isMutatingProjectRef.current
        ) {
            return;
        }
        reloadingSessionRef.current = session;
        setIsReloadingProject(true);

        try {
            const res = await fetch(
                `${API_ROUTES.PROJECTS}/${projectToEdit.id}`,
                { cache: "no-store" },
            );
            if (!res.ok) {
                throw await readApiRequestError(
                    res,
                    "ไม่สามารถโหลดข้อมูลล่าสุดได้ กรุณาลองใหม่อีกครั้ง",
                );
            }
            const { project: latest } = (await res.json()) as {
                project: LatestProjectValues;
            };
            const { project: base, name, description } = editFormRef.current;
            if (editSessionRef.current !== session || !base) return;
            const changedName = name.trim() !== base.name.trim();
            const changedDescription =
                description.trim() !== (base.description ?? "").trim();
            setProjectToEdit({
                ...base,
                name: latest.name,
                description: latest.description ?? undefined,
                version: latest.version,
            });
            if (!changedName) setEditProjectName(latest.name);
            if (!changedDescription) {
                setEditProjectDescription(latest.description ?? "");
            }
            setEditConflict({ latest });
            void fetchUserData().catch(() => undefined);
        } catch (err: unknown) {
            if (editSessionRef.current !== session) return;
            console.error("Error reloading project:", err);
            toast.error("โหลดข้อมูลล่าสุดไม่สำเร็จ", {
                description:
                    err instanceof ApiRequestError
                        ? err.message
                        : "กรุณาตรวจสอบการเชื่อมต่อแล้วลองใหม่อีกครั้ง",
            });
        } finally {
            if (reloadingSessionRef.current === session) {
                reloadingSessionRef.current = null;
                setIsReloadingProject(false);
            }
        }
    }, [
        projectToEdit,
        fetchUserData,
        setProjectToEdit,
        setEditProjectName,
        setEditProjectDescription,
    ]);

    // Create project action — now sends programId
    const onCreateProject = useCallback(async () => {
        if (!newProjectName.trim() || !selectedProgramId) return;
        setIsCreatingProject(true);

        try {
            const res = await fetch(API_ROUTES.PROJECTS, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    programId: selectedProgramId,
                    name: newProjectName.trim(),
                    description: normalizeOptionalText(
                        newProjectDescription,
                    ),
                }),
            });
            if (!res.ok) {
                const data: unknown = await res.json().catch(() => null);
                throw new Error(
                    getApiErrorMessage(
                        data,
                        "ไม่สามารถสร้างโครงการได้ กรุณาลองใหม่อีกครั้ง",
                    ),
                );
            }

            await fetchUserData();
            toast.success("สร้างโครงการสำเร็จ");
            setShowCreateProjectModal(false);
            setNewProjectName("");
            setNewProjectDescription("");
            setSelectedProgramId(null);
        } catch (err: unknown) {
            console.error("Error creating project:", err);
            toast.error("สร้างโครงการไม่สำเร็จ", {
                description:
                    err instanceof Error
                        ? err.message
                        : "ไม่สามารถสร้างโครงการได้ กรุณาลองใหม่อีกครั้ง",
            });
        } finally {
            setIsCreatingProject(false);
        }
    }, [
        newProjectName,
        newProjectDescription,
        selectedProgramId,
        fetchUserData,
        setShowCreateProjectModal,
        setNewProjectName,
        setNewProjectDescription,
        setSelectedProgramId,
    ]);

    // UI Handlers
    const handleDeleteFile = useCallback(
        (fileId: string) => {
            setFileToDelete(fileId);
            setShowDeleteModal(true);
        },
        [setFileToDelete, setShowDeleteModal],
    );

    const handleDeleteProject = useCallback(
        ({ id, version }: ProjectToDelete) => {
            setProjectToDelete({ id, version });
            setShowDeleteModal(true);
        },
        [setProjectToDelete, setShowDeleteModal],
    );

    const handleEditProject = useCallback(
        (project: Project) => {
            editSessionRef.current += 1;
            setProjectToEdit(project);
            setEditProjectName(project.name);
            setEditProjectDescription(project.description || "");
            setEditConflict(null);
            setIsReloadingProject(false);
            setShowEditProjectModal(true);
        },
        [
            setProjectToEdit,
            setEditProjectName,
            setEditProjectDescription,
            setShowEditProjectModal,
        ],
    );

    const cancelDelete = useCallback(() => {
        if (isDeleting) return;
        setShowDeleteModal(false);
        setFileToDelete(null);
        setProjectToDelete(null);
    }, [isDeleting, setShowDeleteModal, setFileToDelete, setProjectToDelete]);

    return {
        isCreatingProject,
        isUpdatingProject,
        isDeleting,
        editConflict,
        isReloadingProject,
        reloadProjectToEdit,
        handleDeleteFile,
        handleDeleteProject,
        handleEditProject,
        cancelDelete,
        onConfirmDeleteFile,
        onConfirmDeleteProject,
        onConfirmUpdateProject,
        onCreateProject,
    };
}
