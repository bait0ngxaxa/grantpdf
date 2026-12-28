import { API_ROUTES } from "@/lib/shared/constants";
import { useAdminDashboardContext } from "../contexts";
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type {
    AdminProject,
    ProgramSummary,
    ProjectCoOwnerSummary,
} from "@/type/models";
import {
    getAdminProjectChanges,
    rebaseAdminProjectDraft,
    toAdminProjectDraft,
    type AdminProjectDraft,
} from "@/lib/domain/projects/adminProjectDraft";
import {
    ApiRequestError,
    isProjectVersionConflict,
    readApiRequestError,
} from "@/lib/shared/http/apiRequestError";
import { toast } from "sonner";

type CoOwnerUserOption = ProjectCoOwnerSummary;

interface SaveProjectResponse {
    message?: string;
}

export const useProjectStatusActions = (): {
    isUpdatingStatus: boolean;
    programs: ProgramSummary[];
    coOwnerUserOptions: CoOwnerUserOption[];
    isProgramsLoading: boolean;
    isCoOwnerUsersLoading: boolean;
    programsError: string | null;
    coOwnerUsersError: string | null;
    allowCoOwners: boolean;
    setAllowCoOwners: Dispatch<SetStateAction<boolean>>;
    selectedCoOwnerUserIds: string[];
    setSelectedCoOwnerUserIds: Dispatch<SetStateAction<string[]>>;
    /** True when Save would send at least one changed field. */
    hasProjectChanges: boolean;
    coOwnerSelectionError: string | null;
    /** Set after a stale save. Null values until the latest project is loaded. */
    conflict: { latest: AdminProject | null } | null;
    isReloadingProject: boolean;
    reloadLatestProject: () => Promise<void>;
    closeStatusModal: () => void;
    handleUpdateProjectStatus: () => Promise<void>;
} => {
    const {
        fetchProjects,
        selectedProjectForStatus,
        setSelectedProjectForStatus,
        newStatus,
        setNewStatus,
        statusNote,
        setStatusNote,
        selectedProgramId,
        setSelectedProgramId,
        setIsStatusModalOpen,
        isStatusModalOpen,
    } = useAdminDashboardContext();

    const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);
    const [programs, setPrograms] = useState<ProgramSummary[]>([]);
    const [coOwnerUserOptions, setCoOwnerUserOptions] = useState<
        CoOwnerUserOption[]
    >([]);
    const [isProgramsLoading, setIsProgramsLoading] = useState(false);
    const [isCoOwnerUsersLoading, setIsCoOwnerUsersLoading] = useState(false);
    const [programsError, setProgramsError] = useState<string | null>(null);
    const [coOwnerUsersError, setCoOwnerUsersError] = useState<string | null>(
        null,
    );
    const [allowCoOwners, setAllowCoOwners] = useState(false);
    const [selectedCoOwnerUserIds, setSelectedCoOwnerUserIds] = useState<
        string[]
    >([]);
    const [conflict, setConflict] = useState<{
        latest: AdminProject | null;
    } | null>(null);
    const [isReloadingProject, setIsReloadingProject] = useState(false);
    // State updates arrive after a second click, so a ref guards the request.
    const isSavingRef = useRef(false);

    useEffect(() => {
        if (!isStatusModalOpen || programs.length > 0) {
            return;
        }

        const loadPrograms = async (): Promise<void> => {
            setIsProgramsLoading(true);
            setProgramsError(null);

            try {
                const response = await fetch(API_ROUTES.ADMIN_PROGRAMS);
                if (!response.ok) {
                    throw new Error("ไม่สามารถโหลดรายการโครงการหลักได้");
                }

                const data = (await response.json()) as {
                    programs?: ProgramSummary[];
                };
                setPrograms(data.programs ?? []);
            } catch (error) {
                setProgramsError(
                    error instanceof Error
                        ? error.message
                        : "ไม่สามารถโหลดรายการโครงการหลักได้",
                );
            } finally {
                setIsProgramsLoading(false);
            }
        };

        void loadPrograms();
    }, [isStatusModalOpen, programs.length]);

    useEffect(() => {
        if (!isStatusModalOpen || coOwnerUserOptions.length > 0) {
            return;
        }

        const loadCoOwnerUsers = async (): Promise<void> => {
            setIsCoOwnerUsersLoading(true);
            setCoOwnerUsersError(null);

            try {
                const response = await fetch(API_ROUTES.ADMIN_PROJECT_CO_OWNERS);
                if (!response.ok) {
                    throw new Error("ไม่สามารถโหลดรายชื่อผู้ใช้ได้");
                }

                const data = (await response.json()) as {
                    users?: CoOwnerUserOption[];
                };
                setCoOwnerUserOptions(data.users ?? []);
            } catch (error) {
                setCoOwnerUsersError(
                    error instanceof Error
                        ? error.message
                        : "ไม่สามารถโหลดรายชื่อผู้ใช้ได้",
                );
            } finally {
                setIsCoOwnerUsersLoading(false);
            }
        };

        void loadCoOwnerUsers();
    }, [coOwnerUserOptions.length, isStatusModalOpen]);

    // Fill the co-owner fields once per opening. A list refresh or a reload
    // after a conflict must not replace what the admin is editing.
    const openedProjectId =
        (isStatusModalOpen && selectedProjectForStatus?.id) || null;
    const [filledProjectId, setFilledProjectId] = useState<string | null>(null);
    if (openedProjectId !== filledProjectId) {
        setFilledProjectId(openedProjectId);
        setConflict(null);
        setIsReloadingProject(false);
        if (openedProjectId && selectedProjectForStatus) {
            const draft = toAdminProjectDraft(selectedProjectForStatus);
            setAllowCoOwners(draft.allowCoOwners);
            setSelectedCoOwnerUserIds(draft.coOwnerUserIds);
        }
    }

    // Counts openings, so a slow answer notices that its form was closed, even
    // when the same project is open again.
    const formSessionRef = useRef(0);
    // The opening whose reload is running, if any.
    const reloadingSessionRef = useRef<number | null>(null);
    useLayoutEffect(() => {
        formSessionRef.current += 1;
    }, [openedProjectId]);
    const isReloading = (): boolean =>
        reloadingSessionRef.current === formSessionRef.current;

    const draft: AdminProjectDraft = {
        status: newStatus,
        statusNote,
        programId: selectedProgramId,
        allowCoOwners,
        coOwnerUserIds: selectedCoOwnerUserIds,
    };
    // A reload must merge the input as it is when the answer arrives.
    const formRef = useRef({ project: selectedProjectForStatus, draft });
    useLayoutEffect(() => {
        formRef.current = { project: selectedProjectForStatus, draft };
    });
    const changes = selectedProjectForStatus
        ? getAdminProjectChanges(selectedProjectForStatus, draft)
        : {};
    const hasProjectChanges = Object.keys(changes).length > 0;
    const changesCoOwners =
        changes.allowCoOwners !== undefined ||
        changes.coOwnerUserIds !== undefined;
    const coOwnerSelectionError =
        changesCoOwners && allowCoOwners && selectedCoOwnerUserIds.length === 0
            ? "กรุณาเลือกเจ้าของร่วมอย่างน้อย 1 คน"
            : null;

    const closeStatusModal = (): void => {
        setIsStatusModalOpen(false);
        setSelectedProjectForStatus(null);
        setNewStatus("");
        setStatusNote("");
        setSelectedProgramId("");
        setAllowCoOwners(false);
        setSelectedCoOwnerUserIds([]);
    };

    const refreshProjects = async (): Promise<boolean> => {
        try {
            await fetchProjects();
            return true;
        } catch (error: unknown) {
            console.error("Failed to refresh projects:", error);
            return false;
        }
    };

    const reloadLatestProject = async (): Promise<void> => {
        if (!selectedProjectForStatus || isReloading() || isSavingRef.current) {
            return;
        }

        const session = formSessionRef.current;
        reloadingSessionRef.current = session;
        setIsReloadingProject(true);
        try {
            const response = await fetch(
                `${API_ROUTES.ADMIN_PROJECTS}/${selectedProjectForStatus.id}`,
                { cache: "no-store" },
            );
            if (!response.ok) {
                throw await readApiRequestError(
                    response,
                    "ไม่สามารถโหลดข้อมูลล่าสุดได้ กรุณาลองใหม่อีกครั้ง",
                );
            }
            const { project: latest } = (await response.json()) as {
                project: AdminProject;
            };
            const form = formRef.current;
            if (formSessionRef.current !== session || !form.project) return;
            const next = rebaseAdminProjectDraft(
                form.project,
                latest,
                form.draft,
            );
            setSelectedProjectForStatus(latest);
            setNewStatus(next.status);
            setStatusNote(next.statusNote);
            setSelectedProgramId(next.programId);
            setAllowCoOwners(next.allowCoOwners);
            setSelectedCoOwnerUserIds(next.coOwnerUserIds);
            setConflict({ latest });
            void refreshProjects();
        } catch (error: unknown) {
            if (formSessionRef.current !== session) return;
            console.error("Failed to reload project:", error);
            toast.error("โหลดข้อมูลล่าสุดไม่สำเร็จ", {
                description:
                    error instanceof ApiRequestError
                        ? error.message
                        : "กรุณาตรวจสอบการเชื่อมต่อแล้วลองใหม่อีกครั้ง",
            });
        } finally {
            if (reloadingSessionRef.current === session) {
                reloadingSessionRef.current = null;
                setIsReloadingProject(false);
            }
        }
    };

    // One save is one request. The server applies all of it or none of it.
    const handleUpdateProjectStatus = async (): Promise<void> => {
        if (
            !selectedProjectForStatus ||
            !hasProjectChanges ||
            (conflict !== null && conflict.latest === null) ||
            isReloading() ||
            isSavingRef.current
        ) {
            return;
        }
        if (coOwnerSelectionError) {
            toast.error(coOwnerSelectionError);
            return;
        }

        const session = formSessionRef.current;
        isSavingRef.current = true;
        setIsUpdatingStatus(true);
        try {
            const response = await fetch(API_ROUTES.ADMIN_PROJECTS, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId: selectedProjectForStatus.id,
                    expectedVersion: selectedProjectForStatus.version,
                    ...changes,
                }),
            });
            if (!response.ok) {
                throw await readApiRequestError(
                    response,
                    "ไม่สามารถบันทึกการเปลี่ยนแปลงโครงการได้ กรุณาลองใหม่อีกครั้ง",
                );
            }

            // The save is committed from here on, whatever happens next.
            const result = (await response
                .json()
                .catch(() => null)) as SaveProjectResponse | null;
            if (formSessionRef.current === session) closeStatusModal();
            toast.success(
                result?.message ?? "บันทึกการเปลี่ยนแปลงโครงการสำเร็จแล้ว",
            );
            if (!(await refreshProjects())) {
                toast.warning("บันทึกแล้ว แต่โหลดรายการล่าสุดไม่สำเร็จ", {
                    description: "กรุณารีเฟรชหน้าเพื่อดูข้อมูลล่าสุด",
                });
            }
        } catch (error: unknown) {
            if (isProjectVersionConflict(error)) {
                if (formSessionRef.current === session) {
                    setConflict({ latest: null });
                }
            } else {
                console.error("Failed to update project:", error);
            }
            toast.error("บันทึกการเปลี่ยนแปลงโครงการไม่สำเร็จ", {
                description:
                    error instanceof ApiRequestError
                        ? error.message
                        : "ยังยืนยันผลการบันทึกไม่ได้ กรุณาตรวจสอบการเชื่อมต่อแล้วลองใหม่อีกครั้ง",
            });
        } finally {
            isSavingRef.current = false;
            setIsUpdatingStatus(false);
        }
    };

    return {
        isUpdatingStatus,
        programs,
        coOwnerUserOptions,
        isProgramsLoading,
        isCoOwnerUsersLoading,
        programsError,
        coOwnerUsersError,
        allowCoOwners,
        setAllowCoOwners,
        selectedCoOwnerUserIds,
        setSelectedCoOwnerUserIds,
        hasProjectChanges,
        coOwnerSelectionError,
        conflict,
        isReloadingProject,
        reloadLatestProject,
        closeStatusModal,
        handleUpdateProjectStatus,
    };
};
