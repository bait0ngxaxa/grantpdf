import type { AdminProjectReport } from "@/type/models";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

/** Checks the fields a review depends on and that the row is of the project. */
export function isAdminReportOfProject(
    value: unknown,
    projectId: string,
): value is AdminProjectReport {
    return (
        isRecord(value) &&
        value.projectId === projectId &&
        [
            value.id,
            value.fileId,
            value.status,
            value.reportType,
            value.submittedAt,
            value.userName,
            value.userEmail,
        ].every((field) => typeof field === "string") &&
        isRecord(value.file) &&
        typeof value.file.originalFileName === "string"
    );
}

/** Null when any row is malformed or belongs to another project. */
export function readAdminReports(
    value: unknown,
    projectId: string,
): AdminProjectReport[] | null {
    if (!isRecord(value) || !Array.isArray(value.reports)) return null;
    const rows: unknown[] = value.reports;
    const reports = rows.filter((row) => isAdminReportOfProject(row, projectId));
    return reports.length === rows.length ? reports : null;
}
