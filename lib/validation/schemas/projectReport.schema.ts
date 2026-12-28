import { z } from "zod";
import { REPORT_REVIEW_STATUSES, REPORT_TYPES } from "@/lib/shared/constants";
import { PROJECT_REPORT_NOTE_MAX_LENGTH } from "../constants";
import { databaseIdSchema } from "./shared";

export const projectReportSchema = z.object({
    reportType: z.enum([
        REPORT_TYPES.PROGRESS,
        REPORT_TYPES.FINAL,
    ]),
    note: z
        .string()
        .trim()
        .max(
            PROJECT_REPORT_NOTE_MAX_LENGTH,
            `หมายเหตุต้องไม่เกิน ${PROJECT_REPORT_NOTE_MAX_LENGTH} ตัวอักษร`,
        )
        .optional(),
});

export const updateProjectReportStatusSchema = z.object({
    // Pages opened before this field existed cannot send it.
    projectId: databaseIdSchema(
        "ไม่พบรหัสโครงการของรายงานที่ถูกต้อง กรุณารีเฟรชหน้าแล้วลองใหม่อีกครั้ง",
    ),
    reportId: databaseIdSchema("รหัสรายงานไม่ถูกต้อง"),
    status: z.enum(REPORT_REVIEW_STATUSES, {
        message: "ผลตรวจต้องเป็นอนุมัติแล้วหรือต้องแก้ไขเท่านั้น",
    }),
    adminNote: z
        .string()
        .trim()
        .max(
            PROJECT_REPORT_NOTE_MAX_LENGTH,
            `หมายเหตุผู้ตรวจต้องไม่เกิน ${PROJECT_REPORT_NOTE_MAX_LENGTH} ตัวอักษร`,
        )
        .optional(),
});

export type ProjectReportInput = z.infer<typeof projectReportSchema>;
export type UpdateProjectReportStatusInput = z.infer<
    typeof updateProjectReportStatusSchema
>;
