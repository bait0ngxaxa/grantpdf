import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
    API_ROUTES,
    PAGINATION,
    REPORT_STATUS,
    type ReportReviewStatus,
} from "@/lib/shared/constants";
import {
    isAdminReportOfProject,
    readAdminReports,
} from "@/lib/domain/projects/adminReportResponse";
import {
    ApiRequestError,
    readApiRequestError,
} from "@/lib/shared/http/apiRequestError";
import type { AdminProject, AdminProjectReport } from "@/type/models";
import { useAdminDashboardContext } from "../contexts";

const LOAD_ERROR = "ไม่สามารถโหลดรายงานได้";
const REVIEW_ERROR = "ไม่สามารถอัปเดตรายงานได้";
const REVIEW_SUCCESS = "อัปเดตผลตรวจรายงานสำเร็จ";

export type ProjectReportsState =
    | { status: "loading" }
    | { status: "failed"; message: string }
    | { status: "loaded"; reports: AdminProjectReport[] };

interface UseProjectReportsResult {
    state: ProjectReportsState;
    adminNotes: Readonly<Record<string, string>>;
    updatingReportId: string | null;
    changeAdminNote: (reportId: string, value: string) => void;
    refresh: () => void;
    review: (reportId: string, status: ReportReviewStatus) => Promise<void>;
}

/**
 * Reports for one opening of the reports modal. The caller must mount a new
 * instance per opening, so rows, notes and flags never outlive it. Answers
 * that arrive after isOpen turned false or after unmount change nothing here.
 */
export function useProjectReports(
    project: Pick<AdminProject, "id" | "name">,
    isOpen: boolean,
): UseProjectReportsResult {
    const { id: projectId, name: projectName } = project;
    const { fetchProjects } = useAdminDashboardContext();
    const [state, setState] = useState<ProjectReportsState>({
        status: "loading",
    });
    const [adminNotes, setAdminNotes] = useState<Record<string, string>>({});
    const [updatingReportId, setUpdatingReportId] = useState<string | null>(
        null,
    );
    const isOpenRef = useRef(false);
    // The newest list request. An abort can come after an answer has arrived,
    // so ownership of this ref, not the abort, decides whose answer counts.
    const listRequestRef = useRef<AbortController | null>(null);
    // State updates arrive after a second click, so a ref guards the request.
    const isReviewingRef = useRef(false);

    const loadReports = useCallback(async (): Promise<void> => {
        listRequestRef.current?.abort();
        const request = new AbortController();
        listRequestRef.current = request;

        let next: ProjectReportsState;
        try {
            const params = new URLSearchParams({
                projectId,
                page: "1",
                limit: PAGINATION.ITEMS_PER_PAGE.toString(),
            });
            const response = await fetch(
                `${API_ROUTES.ADMIN_REPORTS}?${params.toString()}`,
                { signal: request.signal },
            );
            if (!response.ok) {
                throw await readApiRequestError(response, LOAD_ERROR);
            }
            const reports = readAdminReports(await response.json(), projectId);
            if (!reports) throw new Error("INVALID_PROJECT_REPORTS_RESPONSE");
            next = { status: "loaded", reports };
        } catch (error: unknown) {
            if (listRequestRef.current !== request) return;
            console.error("Failed to load project reports:", error);
            next = {
                status: "failed",
                message:
                    error instanceof ApiRequestError
                        ? error.message
                        : LOAD_ERROR,
            };
        }
        if (listRequestRef.current === request) setState(next);
    }, [projectId]);

    useEffect(() => {
        if (!isOpen) return;
        isOpenRef.current = true;
        void loadReports();
        return () => {
            isOpenRef.current = false;
            listRequestRef.current?.abort();
            listRequestRef.current = null;
        };
    }, [isOpen, loadReports]);

    const reload = (): void => {
        setState({ status: "loading" });
        void loadReports();
    };

    const refresh = (): void => {
        // A list read during a review could still show the report as pending.
        if (!isOpenRef.current || isReviewingRef.current) return;
        reload();
    };

    const review = async (
        reportId: string,
        status: ReportReviewStatus,
    ): Promise<void> => {
        if (
            !isOpenRef.current ||
            isReviewingRef.current ||
            state.status !== "loaded"
        ) {
            return;
        }
        const report = state.reports.find(({ id }) => id === reportId);
        if (
            report?.projectId !== projectId ||
            report.status !== REPORT_STATUS.PENDING_REVIEW
        ) {
            return;
        }

        isReviewingRef.current = true;
        setUpdatingReportId(reportId);
        // Closing the modal does not undo a sent review, so its outcome is
        // still announced, but with the project it belongs to.
        const describe = (message: string): string =>
            isOpenRef.current ? message : `โครงการ ${projectName}: ${message}`;
        let isSaved = false;
        try {
            const response = await fetch(API_ROUTES.ADMIN_REPORTS, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId,
                    reportId,
                    status,
                    // Omitted keeps the stored note, an empty text clears it.
                    adminNote: adminNotes[reportId],
                }),
            });
            if (!response.ok) {
                throw await readApiRequestError(response, REVIEW_ERROR);
            }

            // The review is committed from here on, whatever happens next.
            isSaved = true;
            const data: unknown = await response.json().catch(() => null);
            const saved: unknown =
                typeof data === "object" && data !== null && "report" in data
                    ? data.report
                    : null;
            if (isOpenRef.current) {
                if (
                    isAdminReportOfProject(saved, projectId) &&
                    saved.id === reportId
                ) {
                    setState((current) =>
                        current.status === "loaded"
                            ? {
                                  status: "loaded",
                                  reports: current.reports.map((item) =>
                                      item.id === reportId ? saved : item,
                                  ),
                              }
                            : current,
                    );
                } else {
                    reload();
                }
            }
            toast.success(describe(REVIEW_SUCCESS));
        } catch (error: unknown) {
            const refused = error instanceof ApiRequestError;
            // Another admin may have finished this review already.
            if (refused && error.status === 409 && isOpenRef.current) reload();
            if (!refused) console.error("Failed to review report:", error);
            toast.error(describe(refused ? error.message : REVIEW_ERROR));
        } finally {
            isReviewingRef.current = false;
            setUpdatingReportId(null);
        }

        // The next review does not have to wait for the dashboard.
        if (!isSaved) return;
        await fetchProjects().catch((error: unknown) => {
            console.error("Failed to refresh projects:", error);
            toast.warning("บันทึกแล้ว แต่โหลดรายการล่าสุดไม่สำเร็จ", {
                description: "กรุณารีเฟรชหน้าเพื่อดูข้อมูลล่าสุด",
            });
        });
    };

    const changeAdminNote = (reportId: string, value: string): void => {
        setAdminNotes((current) => ({ ...current, [reportId]: value }));
    };

    return {
        state,
        adminNotes,
        updatingReportId,
        changeAdminNote,
        refresh,
        review,
    };
}
