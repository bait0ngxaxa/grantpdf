"use client";

import React, { useState } from "react";
import { Button, Skeleton } from "@/components/ui";
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogTitle,
} from "@/components/ui/dialog";
import { useSignedDownload } from "@/lib/hooks/useSignedDownload";
import type { AdminProject } from "@/type";
import { AlertTriangle, FileText, RotateCcw, X } from "lucide-react";
import { ProjectReportItem } from "./ProjectReportItem";
import { useProjectReports } from "../../hooks/useProjectReports";

interface ProjectReportsModalProps {
    isOpen: boolean;
    project: AdminProject | null;
    onClose: () => void;
}

const REPORT_SKELETON_ROWS = [1, 2] as const;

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

interface ProjectReportsPanelProps {
    project: AdminProject;
    isOpen: boolean;
}

function ProjectReportsPanel({
    project,
    isOpen,
}: ProjectReportsPanelProps): React.JSX.Element {
    const {
        state,
        adminNotes,
        updatingReportId,
        changeAdminNote,
        refresh,
        review,
    } = useProjectReports(project, isOpen);
    const { download, isDownloading } = useSignedDownload();

    const downloadReport = (fileId: string): void => {
        void download({ fileId, fromAdminPanel: true });
    };

    return (
        <>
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
                            {project.name}
                        </DialogDescription>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={refresh}
                        disabled={
                            state.status === "loading" ||
                            updatingReportId !== null
                        }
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
                {state.status === "loading" ? (
                    <ol className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-100 bg-white dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900/40">
                        {REPORT_SKELETON_ROWS.map((row) => (
                            <ReportItemSkeleton key={row} />
                        ))}
                    </ol>
                ) : state.status === "failed" ? (
                    <div
                        role="alert"
                        className="flex min-h-64 flex-col items-center justify-center rounded-2xl border border-red-200 bg-red-50 px-6 text-center dark:border-red-900/50 dark:bg-red-950/30"
                    >
                        <AlertTriangle
                            aria-hidden="true"
                            className="h-10 w-10 text-red-600 dark:text-red-400"
                        />
                        <p className="mt-4 text-base font-semibold text-red-900 [overflow-wrap:anywhere] dark:text-red-100">
                            {state.message}
                        </p>
                        <Button
                            type="button"
                            variant="outline"
                            onClick={refresh}
                            className="mt-4 h-11 rounded-xl px-4"
                        >
                            <RotateCcw className="mr-2 h-4 w-4" />
                            ลองใหม่อีกครั้ง
                        </Button>
                    </div>
                ) : state.reports.length === 0 ? (
                    <div className="flex min-h-64 flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/70 px-6 text-center dark:border-slate-600 dark:bg-slate-900/30">
                        <FileText className="h-10 w-10 text-slate-400" />
                        <h4 className="mt-4 text-lg font-semibold text-slate-700 dark:text-slate-200">
                            ยังไม่มีรายงานในโครงการนี้
                        </h4>
                    </div>
                ) : (
                    <ol className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-100 bg-white dark:divide-slate-800 dark:border-slate-700 dark:bg-slate-900/40">
                        {state.reports.map((report, index) => (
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
                                isReviewLocked={updatingReportId !== null}
                                onAdminNoteChange={changeAdminNote}
                                onDownload={downloadReport}
                                onUpdate={(reportId, status) =>
                                    void review(reportId, status)
                                }
                            />
                        ))}
                    </ol>
                )}
            </div>
        </>
    );
}

/** One opening of the modal. A new id discards everything from the last one. */
interface ReportsSession {
    id: number;
    openedProjectId: string | null;
    /** Kept after closing, so the closing animation still has its content. */
    project: AdminProject | null;
}

export const ProjectReportsModal: React.FC<ProjectReportsModalProps> = ({
    isOpen,
    project,
    onClose,
}) => {
    const [session, setSession] = useState<ReportsSession>({
        id: 0,
        openedProjectId: null,
        project: null,
    });
    const openedProject = isOpen ? project : null;
    const openedProjectId = openedProject?.id ?? null;
    if (session.openedProjectId !== openedProjectId) {
        setSession({
            id: openedProject ? session.id + 1 : session.id,
            openedProjectId,
            project: openedProject ?? session.project,
        });
    }

    return (
        <Dialog
            open={isOpen}
            onOpenChange={(open) => {
                if (!open) onClose();
            }}
        >
            {session.project && (
                <DialogContent
                    showCloseButton={false}
                    className="flex max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-5xl flex-col gap-0 overflow-hidden rounded-2xl border border-slate-100 bg-white p-0 shadow-[0_8px_14px_rgba(15,23,42,0.12)] sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100%-2rem)] sm:max-w-5xl dark:border-slate-700 dark:bg-slate-800 dark:shadow-[0_8px_14px_rgba(0,0,0,0.32)]"
                >
                    <ProjectReportsPanel
                        key={session.id}
                        project={session.project}
                        isOpen={openedProjectId !== null}
                    />
                </DialogContent>
            )}
        </Dialog>
    );
};
