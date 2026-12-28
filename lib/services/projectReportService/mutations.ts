import { lockFileAccess, persistStorage } from "@/lib/services/filePersistence";
import {
    isReportReviewStatus,
    REPORT_STATUS,
    STORAGE_QUOTA,
    type ReportReviewStatus,
} from "@/lib/shared/constants";
import { prisma } from "@/lib/server/db";
import { publicApiError, type PublicApiError } from "@/lib/shared/http/apiError";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import {
    notifyProjectReportReviewed,
    notifyProjectReportSubmitted,
} from "@/lib/services/notificationEventService";
import type { Prisma } from "@prisma/client";
import {
    assertActiveAdmin,
    findProjectUserIds,
    getProjectAudience,
    lockProject,
    lockProjectUsers,
    ProjectMembersChanged,
} from "@/lib/services/projectService/projectLocks";
import { createReportStatusAudit, type ReportReviewState } from "./audit";
import { ADMIN_REPORT_SELECT, REPORT_FILE_SELECT } from "./selects";
import {
    sanitizeAdminProjectReport,
    sanitizeProjectReport,
} from "./sanitizers";
import { reserveStorageQuota } from "@/lib/services/storageQuotaService";
import type {
    AdminProjectReport,
    CreateProjectReportParams,
    ProjectReport,
    RawProjectReport,
    ReportAuditContext,
} from "./types";

/** Restarts allowed when a member joins between the lock hint and the lock. */
const REVIEW_LOCK_ATTEMPTS = 3;

export async function createProjectReportWithFile({
    userId,
    projectId,
    originalFileName,
    storagePath,
    fileExtension,
    fileSize,
    reportType,
    note,
    idempotency,
}: CreateProjectReportParams): Promise<ProjectReport> {
    const report = await persistStorage(async (tx) => {
        await lockFileAccess(tx, userId, projectId);
        const hasStorageQuota = await reserveStorageQuota(
            userId,
            fileSize,
            tx,
        );
        if (!hasStorageQuota) {
            throw publicApiError(507, STORAGE_QUOTA.EXCEEDED_MESSAGE);
        }

        const userFile = await tx.userFile.create({
            data: {
                originalFileName,
                storagePath,
                fileExtension,
                fileSize: BigInt(fileSize),
                userId,
                projectId,
            },
        });

        const createdReport = await tx.projectReport.create({
            data: {
                reportType,
                note,
                status: REPORT_STATUS.PENDING_REVIEW,
                userId,
                projectId,
                fileId: userFile.id,
            },
            select: {
                id: true,
                projectId: true,
                userId: true,
                fileId: true,
                reportType: true,
                status: true,
                note: true,
                adminNote: true,
                submittedAt: true,
                reviewedAt: true,
                file: { select: REPORT_FILE_SELECT },
            },
        });

        await notifyProjectReportSubmitted(tx, {
            reportId: createdReport.id,
            projectId,
            reportType,
            actorUserId: userId,
        });

        const sanitizedReport = sanitizeProjectReport(
            createdReport as unknown as RawProjectReport,
        );
        if (idempotency) {
            await idempotency.complete(tx, createdReport.id, {
                success: true,
                message: "ส่งรายงานโครงการสำเร็จ",
                report: sanitizedReport,
            });
        }

        return sanitizedReport;
    });

    await invalidateDashboardStats([userId]).catch((error: unknown) => {
        console.error("Failed to invalidate report dashboard stats:", error);
    });
    return report;
}

interface ReviewProjectReportParams {
    /** The project the reviewer was looking at. Never derived from the report. */
    projectId: number;
    reportId: number;
    status: ReportReviewStatus;
    /** Omitted keeps the stored note, blank text clears it. */
    adminNote?: string;
    reviewedBy: number;
    audit: ReportAuditContext;
}

interface ReviewedReport {
    report: AdminProjectReport;
    affectedUserIds: number[];
}

async function reviewPendingReport(
    tx: Prisma.TransactionClient,
    {
        projectId,
        reportId,
        status,
        adminNote,
        reviewedBy,
        audit,
    }: ReviewProjectReportParams,
    hintedUserIds: readonly number[],
): Promise<ReviewedReport> {
    const users = await lockProjectUsers(tx, [reviewedBy, ...hintedUserIds]);
    assertActiveAdmin(users, reviewedBy);
    const project = await lockProject(tx, projectId);
    if (!project) throw reportNotFound();
    // A report of another project matches no row and reads as not found.
    const [before] = await tx.$queryRaw<ReportReviewState[]>`
        SELECT status, reviewedAt, reviewedBy FROM ProjectReport
        WHERE id = ${reportId} AND projectId = ${projectId} FOR UPDATE`;
    if (!before) throw reportNotFound();
    const recipientUserIds = getProjectAudience(project, users);

    const reviewedAt = new Date();
    const updateResult = await tx.projectReport.updateMany({
        where: {
            id: reportId,
            projectId,
            status: REPORT_STATUS.PENDING_REVIEW,
        },
        data: {
            status,
            // Prisma skips undefined, so clearing needs an explicit null.
            adminNote:
                adminNote === undefined ? undefined : adminNote.trim() || null,
            reviewedBy,
            reviewedAt,
        },
    });
    if (updateResult.count !== 1) {
        throw new Error("PROJECT_REPORT_ALREADY_REVIEWED");
    }

    const report: RawProjectReport = await tx.projectReport.findUniqueOrThrow({
        where: { id: reportId },
        select: ADMIN_REPORT_SELECT,
    });
    await createReportStatusAudit(tx, report, before, audit);
    await notifyProjectReportReviewed(tx, {
        reportId,
        projectId,
        projectName: project.name,
        reportType: report.reportType,
        status,
        recipientUserIds,
        actorUserId: reviewedBy,
        reviewedAt,
    });

    return {
        report: sanitizeAdminProjectReport(report),
        affectedUserIds: [...recipientUserIds, report.userId],
    };
}

function reportNotFound(): PublicApiError {
    return publicApiError(404, "ไม่พบรายงาน");
}

/**
 * Moves one pending report to its final status. Recipients are the people who
 * can open the project at that moment, not the person who sent the report.
 */
export async function updateProjectReportStatusWithAudit(
    params: ReviewProjectReportParams,
): Promise<AdminProjectReport> {
    // Exported to other services, so the type alone does not protect the rule.
    if (!isReportReviewStatus(params.status)) {
        throw publicApiError(
            400,
            "ผลตรวจต้องเป็นอนุมัติแล้วหรือต้องแก้ไขเท่านั้น",
        );
    }

    for (let attempt = 1; attempt <= REVIEW_LOCK_ATTEMPTS; attempt += 1) {
        const hintedUserIds = await findProjectUserIds(params.projectId);
        try {
            const reviewed = await prisma.$transaction((tx) =>
                reviewPendingReport(tx, params, hintedUserIds),
            );
            await invalidateDashboardStats(reviewed.affectedUserIds).catch(
                (error: unknown) => {
                    console.error(
                        "Failed to invalidate report dashboard stats:",
                        error,
                    );
                },
            );
            return reviewed.report;
        } catch (error) {
            // Thrown before any write, so this transaction surely rolled back.
            if (!(error instanceof ProjectMembersChanged)) throw error;
        }
    }
    throw publicApiError(
        409,
        "รายชื่อเจ้าของร่วมกำลังเปลี่ยนแปลง กรุณาลองตรวจรายงานอีกครั้ง",
    );
}
