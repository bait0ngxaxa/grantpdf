"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Button, Skeleton } from "@/components/ui";
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogTitle,
} from "@/components/ui/dialog";
import {
    API_ROUTES,
    PAGINATION,
    type ReportReviewStatus,
} from "@/lib/shared/constants";
import { useSignedDownload } from "@/lib/hooks/useSignedDownload";
import type { AdminProject, AdminProjectReport } from "@/type";
import { FileText, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { ProjectReportItem } from "./ProjectReportItem";
import { useAdminDashboardContext } from "../../contexts";

interface ProjectReportsModalProps {
    isOpen: boolean;
    project: AdminProject | null;
    onClose: () => void;
}

interface ReportsResponse {
    reports: AdminProjectReport[];
}

interface UpdateReportResponse {
    report: AdminProjectReport;
    message?: string;
}

const REPORT_SKELETON_ROWS = [1, 2] as const;

function getErrorMessage(value: unknown, fallback: string): string {
    if (
        typeof value === "object" &&
        value !== null &&
        "error" in value &&
        typeof (value as { error?: unknown }).error === "string"
    ) {
        return (value as { error: string }).error;
    }
    return fallback;
}

function ReportItemSkeleton(): React.JSX.Element {
    return (
        <li className="grid gap-3 px-4 py-4 sm:grid-cols-[auto_minmax(0,1fr)]">
            <Skeleton className="h-8 w-8 rounded-full" />
            <div className="min-w-0 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex gap-2">
                        <Skeleton className="h-7 w-24 rounded-full" />
                        <Skeleton className="h-7 w-28 rounded-full" />
                    </div>
                    <Skeleton className="h-4 w-36 rounded-full" />
                </div>
                <div className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-3 dark:border-slate-700 dark:bg-slate-800/70">
                    <div className="flex min-w-0 items-start justify-between gap-3">
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                            <Skeleton className="mt-0.5 h-4 w-4 shrink-0 rounded" />
                            <div className="min-w-0 flex-1 space-y-2">
                                <Skeleton className="h-3 w-20" />
                                <Skeleton className="h-4 w-4/5 max-w-96" />
                            </div>
                        </div>
                        <Skeleton className="h-8 w-28 rounded-xl" />
                    </div>
                </div>
                <div className="grid gap-2 lg:grid-cols-3">
                    <Skeleton className="h-20 rounded-xl" />
                    <Skeleton className="h-20 rounded-xl" />
                    <Skeleton className="h-20 rounded-xl" />
                </div>
                <Skeleton className="h-28 rounded-xl" />
            </div>
        </li>
    );
}

export const ProjectReportsModal: React.FC<ProjectReportsModalProps> = ({
    isOpen,
    project,
    onClose,
}) => {
    const [displayedProject, setDisplayedProject] = useState(project);
    const [reports, setReports] = useState<AdminProjectReport[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [updatingReportId, setUpdatingReportId] = useState<string | null>(
        null,
    );
    const [adminNotes, setAdminNotes] = useState<Record<string, string>>({});
    const { download, isDownloading } = useSignedDownload();
    const { fetchProjects } = useAdminDashboardContext();

    const handleOpenAutoFocus = useCallback((_event: Event): void => {
        if (project) {
            setDisplayedProject(project);
        }
    }, [project]);

    const renderedProject = project ?? displayedProject;

    const fetchReports = useCallback(async (): Promise<void> => {
        if (!project) return;
        const params = new URLSearchParams({
            projectId: project.id,
            page: "1",
            limit: PAGINATION.ITEMS_PER_PAGE.toString(),
        });
        setIsLoading(true);
        try {
            const response = await fetch(
                `${API_ROUTES.ADMIN_REPORTS}?${params.toString()}`,
            );
            const data: unknown = await response.json().catch(() => null);
            if (!response.ok) {
                throw new Error(
                    getErrorMessage(data, "ไม่สามารถโหลดรายงานได้"),
                );
            }
            setReports((data as ReportsResponse).reports);
        } catch (error) {
            const message =
                error instanceof Error
                    ? error.message
                    : "ไม่สามารถโหลดรายงานได้";
            toast.error(message);
        } finally {
            setIsLoading(false);
        }
    }, [project]);

    useEffect(() => {
        if (!isOpen) return;

        const frameId = window.requestAnimationFrame(() => {
            void fetchReports();
        });

        return () => window.cancelAnimationFrame(frameId);
    }, [fetchReports, isOpen]);

    const updateReport = async (
        reportId: string,
        status: ReportReviewStatus,
    ): Promise<void> => {
        if (updatingReportId !== null) return;
        setUpdatingReportId(reportId);
        try {
            const response = await fetch(API_ROUTES.ADMIN_REPORTS, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    reportId,
                    status,
                    adminNote: adminNotes[reportId] || undefined,
                }),
            });
            const data: unknown = await response.json().catch(() => null);
            if (!response.ok) {
                // Another admin may have finished this review already.
                if (response.status === 409) void fetchReports();
                throw new Error(
                    getErrorMessage(data, "ไม่สามารถอัปเดตรายงานได้"),
                );
            }
            const result = data as UpdateReportResponse;
            setReports((current) =>
                current.map((report) =>
                    report.id === reportId ? result.report : report,
                ),
            );
            toast.success(result.message ?? "อัปเดตผลตรวจรายงานสำเร็จ");
            await fetchProjects().catch((error: unknown) => {
                console.error("Failed to refresh projects:", error);
            });
        } catch (error) {
            const message =
                error instanceof Error
                    ? error.message
                    : "ไม่สามารถอัปเดตรายงานได้";
            toast.error(message);
        } finally {
            setUpdatingReportId(null);
        }
    };

    const changeAdminNote = (reportId: string, value: string): void => {
        setAdminNotes((current) => ({ ...current, [reportId]: value }));
    };

    const downloadReport = (fileId: string): void => {
        void download({ fileId, fromAdminPanel: true });
    };

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
        >
            {renderedProject && (
                <DialogContent
                    onOpenAutoFocus={handleOpenAutoFocus}
                    showCloseButton={false}
                    className="flex max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-5xl flex-col gap-0 overflow-hidden rounded-2xl border border-slate-100 bg-white p-0 shadow-[0_8px_14px_rgba(15,23,42,0.12)] sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100%-2rem)] sm:max-w-5xl dark:border-slate-700 dark:bg-slate-800 dark:shadow-[0_8px_14px_rgba(0,0,0,0.32)]"
                >
                <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-4 sm:gap-4 sm:px-6 sm:py-5 dark:border-slate-700">
                    <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-blue-50 text-blue-600 dark:bg-blue-900/40 dark:text-blue-400">
                            <FileText className="h-6 w-6" />
                        </div>
                        <div className="min-w-0">
                            <DialogTitle
                                className="truncate text-xl font-bold text-slate-800 dark:text-slate-100"
                            >
                                รายงานโครงการ
                            </DialogTitle>
                            <DialogDescription className="whitespace-normal break-words text-sm leading-5 text-slate-500 [overflow-wrap:anywhere] dark:text-slate-400">
                                {renderedProject.name}
                            </DialogDescription>
                        </div>
                    </div>
                    <div className="flex items-center gap-2">
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => void fetchReports()}
                            disabled={isLoading}
                            className="h-11 rounded-xl sm:h-9"
                        >
                            <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                            รีเฟรช
                        </Button>
                        <DialogClose asChild>
                            <button
                                type="button"
                                aria-label="ปิดหน้าต่างรายงานโครงการ"
                                className="inline-flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-white"
                            >
                                <X className="h-5 w-5" />
                            </button>
                        </DialogClose>
                    </div>
                </div>

                <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5">
                    {isLoading ? (
                        <ol className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-100 bg-white dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900/40">
                            {REPORT_SKELETON_ROWS.map((row) => (
                                <ReportItemSkeleton key={row} />
                            ))}
                        </ol>
                    ) : reports.length === 0 ? (
                        <div className="flex min-h-64 flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 px-6 text-center dark:border-slate-600 dark:bg-slate-900/30">
                            <FileText className="h-10 w-10 text-slate-400" />
                            <h4 className="mt-4 text-lg font-semibold text-slate-700 dark:text-slate-200">
                                ยังไม่มีรายงานในโครงการนี้
                            </h4>
                        </div>
                    ) : (
                        <ol className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-100 bg-white dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900/40">
                            {reports.map((report, index) => (
                                <ProjectReportItem
                                    key={report.id}
                                    report={report}
                                    sequence={index + 1}
                                    adminNote={
                                        adminNotes[report.id] ??
                                        report.adminNote ??
                                        ""
                                    }
                                    isDownloading={isDownloading}
                                    isUpdating={updatingReportId === report.id}
                                    onAdminNoteChange={changeAdminNote}
                                    onDownload={downloadReport}
                                    onUpdate={(reportId, status) =>
                                        void updateReport(reportId, status)
                                    }
                                />
                            ))}
                        </ol>
                    )}
                </div>
                </DialogContent>
            )}
        </Dialog>
    );
};
