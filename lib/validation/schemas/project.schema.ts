import { z } from "zod";
import { PROJECT_STATUS } from "@/type/models";
import {
    PROJECT_DESCRIPTION_MAX_LENGTH,
    PROJECT_NAME_MAX_LENGTH,
    PROJECT_STATUS_NOTE_MAX_LENGTH,
    PROGRAM_NAME_MAX_LENGTH,
    PROGRAM_DESCRIPTION_MAX_LENGTH,
    PROJECT_CO_OWNER_MAX_COUNT,
} from "../constants";
import {
    MAX_DATABASE_INT,
    PROJECT_VERSION_REQUIRED_MESSAGE,
} from "@/lib/shared/constants";
import { databaseIdSchema } from "./shared";

const projectStatusValues = [
    PROJECT_STATUS.IN_PROGRESS,
    PROJECT_STATUS.APPROVED,
    PROJECT_STATUS.REJECTED,
    PROJECT_STATUS.EDIT,
    PROJECT_STATUS.CLOSED,
] as const;
export const createProjectSchema = z.object({
    programId: z.coerce
        .number({ message: "กรุณาเลือกโครงการหลัก" })
        .int({ message: "รหัสโครงการหลักไม่ถูกต้อง" })
        .positive({ message: "กรุณาเลือกโครงการหลัก" }),
    name: z
        .string("กรุณาระบุชื่อโครงการ")
        .trim()
        .min(1, { message: "กรุณาระบุชื่อโครงการ" })
        .max(PROJECT_NAME_MAX_LENGTH, { message: "ชื่อโครงการยาวเกินไป" }),
    description: z
        .string()
        .trim()
        .max(PROJECT_DESCRIPTION_MAX_LENGTH, {
            message: "รายละเอียดโครงการยาวเกินไป",
        })
        .optional()
        .or(z.literal("")),
});

/** The version the client loaded. Never defaulted on behalf of an old page. */
export const projectVersionSchema = z
    .number({ message: PROJECT_VERSION_REQUIRED_MESSAGE })
    .int({ message: PROJECT_VERSION_REQUIRED_MESSAGE })
    .positive({ message: PROJECT_VERSION_REQUIRED_MESSAGE })
    .max(MAX_DATABASE_INT, { message: PROJECT_VERSION_REQUIRED_MESSAGE });

/** Same token carried by a DELETE query string. */
export const projectVersionQuerySchema = z
    .string({ message: PROJECT_VERSION_REQUIRED_MESSAGE })
    .regex(/^[1-9]\d{0,9}$/, { message: PROJECT_VERSION_REQUIRED_MESSAGE })
    .transform(Number)
    .pipe(projectVersionSchema);

const projectIdSchema = databaseIdSchema("รหัสโครงการไม่ถูกต้อง");
const allowCoOwnersSchema = z.boolean({
    message: "สถานะเจ้าของร่วมไม่ถูกต้อง",
});
const coOwnerUserIdsSchema = z
    .array(databaseIdSchema("รหัสผู้ใช้ไม่ถูกต้อง"), {
        message: "รายชื่อเจ้าของร่วมไม่ถูกต้อง",
    })
    .max(PROJECT_CO_OWNER_MAX_COUNT, {
        message: `เลือกเจ้าของร่วมได้สูงสุด ${PROJECT_CO_OWNER_MAX_COUNT} คน`,
    });

function checkCoOwnerSelection(
    data: { allowCoOwners?: boolean; coOwnerUserIds?: number[] },
    context: z.RefinementCtx,
): void {
    if (data.allowCoOwners === undefined || data.coOwnerUserIds === undefined) {
        return;
    }
    if (data.allowCoOwners === data.coOwnerUserIds.length > 0) return;

    context.addIssue({
        code: "custom",
        path: ["coOwnerUserIds"],
        message: data.allowCoOwners
            ? "กรุณาเลือกเจ้าของร่วมอย่างน้อย 1 คน"
            : "ไม่สามารถระบุรายชื่อเจ้าของร่วมเมื่อปิดใช้งานเจ้าของร่วม",
    });
}

/**
 * One admin save. An omitted field keeps its current value. Null clears the
 * program and an empty string clears the status note.
 */
export const updateAdminProjectSchema = z
    .strictObject({
        projectId: projectIdSchema,
        expectedVersion: projectVersionSchema,
        status: z
            .enum(projectStatusValues, { message: "สถานะโครงการไม่ถูกต้อง" })
            .optional(),
        statusNote: z
            .string({ message: "หมายเหตุสถานะไม่ถูกต้อง" })
            .trim()
            .max(PROJECT_STATUS_NOTE_MAX_LENGTH, {
                message: "หมายเหตุสถานะยาวเกินไป",
            })
            .optional(),
        programId: databaseIdSchema("รหัสโครงการหลักไม่ถูกต้อง")
            .nullable()
            .optional(),
        allowCoOwners: allowCoOwnersSchema.optional(),
        coOwnerUserIds: coOwnerUserIdsSchema.optional(),
    })
    .superRefine((data, context) => {
        const { projectId: _id, expectedVersion: _version, ...changes } = data;
        if (Object.values(changes).every((value) => value === undefined)) {
            context.addIssue({
                code: "custom",
                message: "ไม่พบข้อมูลที่ต้องการเปลี่ยนแปลง",
            });
        }
        checkCoOwnerSelection(data, context);
    });

export const updateProjectCoOwnersSchema = z
    .strictObject({
        projectId: projectIdSchema,
        expectedVersion: projectVersionSchema,
        allowCoOwners: allowCoOwnersSchema,
        coOwnerUserIds: coOwnerUserIdsSchema,
    })
    .superRefine(checkCoOwnerSelection);

export const updateAdminUserSchema = z.object({
    name: z
        .string("กรุณากรอกชื่อ")
        .trim()
        .min(1, { message: "กรุณากรอกชื่อ" })
        .max(255, { message: "ชื่อยาวเกินไป" }),
    role: z.enum(["member", "admin"], {
        message: "บทบาทไม่ถูกต้อง",
    }),
});

export const updateProjectSchema = z.object({
    expectedVersion: projectVersionSchema,
    name: z
        .string("กรุณาระบุชื่อโครงการ")
        .trim()
        .min(1, { message: "กรุณาระบุชื่อโครงการ" })
        .max(PROJECT_NAME_MAX_LENGTH, { message: "ชื่อโครงการยาวเกินไป" }),
    description: z
        .string()
        .trim()
        .max(PROJECT_DESCRIPTION_MAX_LENGTH, {
            message: "รายละเอียดโครงการยาวเกินไป",
        })
        .optional()
        .or(z.literal("")),
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateAdminProjectInput = z.infer<typeof updateAdminProjectSchema>;
export type UpdateProjectCoOwnersInput = z.infer<typeof updateProjectCoOwnersSchema>;
export type UpdateAdminUserInput = z.infer<typeof updateAdminUserSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;

// Program schemas (admin CRUD)
export const createProgramSchema = z.object({
    name: z
        .string("กรุณาระบุชื่อโครงการหลัก")
        .trim()
        .min(1, { message: "กรุณาระบุชื่อโครงการหลัก" })
        .max(PROGRAM_NAME_MAX_LENGTH, { message: "ชื่อโครงการหลักยาวเกินไป" }),
    description: z
        .string()
        .trim()
        .max(PROGRAM_DESCRIPTION_MAX_LENGTH, {
            message: "รายละเอียดยาวเกินไป",
        })
        .optional()
        .or(z.literal("")),
});

export const updateProgramSchema = z.object({
    name: z
        .string("กรุณาระบุชื่อโครงการหลัก")
        .trim()
        .min(1, { message: "กรุณาระบุชื่อโครงการหลัก" })
        .max(PROGRAM_NAME_MAX_LENGTH, { message: "ชื่อโครงการหลักยาวเกินไป" }),
    description: z
        .string()
        .trim()
        .max(PROGRAM_DESCRIPTION_MAX_LENGTH, {
            message: "รายละเอียดยาวเกินไป",
        })
        .optional()
        .or(z.literal("")),
    isActive: z.boolean({ message: "สถานะไม่ถูกต้อง" }),
    sortOrder: z.coerce
        .number({ message: "ลำดับไม่ถูกต้อง" })
        .int({ message: "ลำดับต้องเป็นจำนวนเต็ม" })
        .min(0, { message: "ลำดับต้องไม่ติดลบ" }),
});

export type CreateProgramInput = z.infer<typeof createProgramSchema>;
export type UpdateProgramInput = z.infer<typeof updateProgramSchema>;
