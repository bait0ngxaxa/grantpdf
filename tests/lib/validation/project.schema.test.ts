import { describe, expect, it } from "vitest";
import {
    createProjectSchema,
    PROJECT_DESCRIPTION_MAX_LENGTH,
    PROJECT_STATUS_NOTE_MAX_LENGTH,
    updateAdminProjectSchema,
    updateProjectCoOwnersSchema,
    updateProjectReportStatusSchema,
    updateProjectSchema,
} from "@/lib/validation/schemas";

describe("project schema validation", () => {
    it("accepts project descriptions up to the shared maximum length", () => {
        const description = "ก".repeat(PROJECT_DESCRIPTION_MAX_LENGTH);

        const result = createProjectSchema.safeParse({
            programId: 1,
            name: "โครงการทดสอบ",
            description,
        });

        expect(result.success).toBe(true);
    });

    it("rejects project descriptions that exceed the shared maximum length", () => {
        const description = "ก".repeat(PROJECT_DESCRIPTION_MAX_LENGTH + 1);

        const result = updateProjectSchema.safeParse({
            expectedVersion: 1,
            name: "โครงการทดสอบ",
            description,
        });

        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toBe("รายละเอียดโครงการยาวเกินไป");
    });

    it("rejects status notes that exceed the shared maximum length", () => {
        const statusNote = "ก".repeat(PROJECT_STATUS_NOTE_MAX_LENGTH + 1);

        const result = updateAdminProjectSchema.safeParse({
            projectId: 1,
            expectedVersion: 1,
            status: "กำลังดำเนินการ",
            statusNote,
        });

        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toBe("หมายเหตุสถานะยาวเกินไป");
    });

    it("accepts nullable programId in admin project updates", () => {
        const result = updateAdminProjectSchema.safeParse({
            projectId: 1,
            expectedVersion: 1,
            status: "กำลังดำเนินการ",
            statusNote: "",
            programId: null,
        });

        expect(result.success).toBe(true);
    });

    it("accepts valid project co-owner updates", () => {
        const result = updateProjectCoOwnersSchema.safeParse({
            projectId: 1,
            expectedVersion: 1,
            allowCoOwners: true,
            coOwnerUserIds: [2, 3],
        });

        expect(result.success).toBe(true);
    });

    it("rejects invalid project co-owner user ids", () => {
        const result = updateProjectCoOwnersSchema.safeParse({
            projectId: 1,
            expectedVersion: 1,
            allowCoOwners: true,
            coOwnerUserIds: [0],
        });

        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toBe("รหัสผู้ใช้ไม่ถูกต้อง");
    });

    it("rejects enabled project co-owners without selected users", () => {
        const result = updateProjectCoOwnersSchema.safeParse({
            projectId: 1,
            expectedVersion: 1,
            allowCoOwners: true,
            coOwnerUserIds: [],
        });

        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toBe(
            "กรุณาเลือกเจ้าของร่วมอย่างน้อย 1 คน",
        );
    });

    it("accepts disabled project co-owners without selected users", () => {
        const result = updateProjectCoOwnersSchema.safeParse({
            projectId: 1,
            expectedVersion: 1,
            allowCoOwners: false,
            coOwnerUserIds: [],
        });

        expect(result.success).toBe(true);
    });

    const base = { projectId: 1, expectedVersion: 1 };

    it("keeps omitted, null, empty and false apart", () => {
        expect(updateAdminProjectSchema.parse({ ...base, programId: null })).toEqual({
            ...base,
            programId: null,
        });
        expect(updateAdminProjectSchema.parse({ ...base, statusNote: "" })).toEqual({
            ...base,
            statusNote: "",
        });
        expect(
            updateAdminProjectSchema.parse({ ...base, allowCoOwners: false }),
        ).toEqual({ ...base, allowCoOwners: false });
    });

    it.each([
        ["no change", {}],
        ["unknown field", { status: "อนุมัติ", coOwners: [2] }],
        ["null note", { statusNote: null }],
        ["null flag", { allowCoOwners: null }],
        ["text flag", { allowCoOwners: "false" }],
        ["null list", { coOwnerUserIds: null }],
        ["boolean id", { coOwnerUserIds: [true] }],
        ["null id", { coOwnerUserIds: [null] }],
        ["decimal id", { coOwnerUserIds: [1.5] }],
        ["exponent id", { coOwnerUserIds: ["1e3"] }],
        ["out-of-range id", { coOwnerUserIds: [2147483648] }],
        ["boolean program", { programId: true }],
        ["empty program", { programId: "" }],
        ["too many members", { coOwnerUserIds: Array.from({ length: 21 }, (_, i) => i + 1) }],
        ["enabled without members", { allowCoOwners: true, coOwnerUserIds: [] }],
        ["disabled with members", { allowCoOwners: false, coOwnerUserIds: [2] }],
    ])("rejects an admin save with %s", (_case, fields) => {
        expect(updateAdminProjectSchema.safeParse({ ...base, ...fields }).success).toBe(false);
    });

    it.each([undefined, null, 0, -1, 1.5, "1", true, 2147483648])(
        "rejects version %s with a refresh hint",
        (expectedVersion) => {
            const result = updateProjectSchema.safeParse({ name: "โครงการ", expectedVersion });
            expect(result.error?.issues[0]?.message).toContain("กรุณารีเฟรชหน้า");
        },
    );

    it("accepts only final review results", () => {
        const review = (status: string) =>
            updateProjectReportStatusSchema.safeParse({ projectId: "10", reportId: "5", status })
                .success;
        expect(review("อนุมัติแล้ว")).toBe(true);
        expect(review("ต้องแก้ไข")).toBe(true);
        expect(review("รอตรวจสอบ")).toBe(false);
        expect(review("อื่นๆ")).toBe(false);
    });

    it.each([undefined, null, "", 0, -1, 1.5, "1e3", "10 ", true, 2147483648])(
        "rejects a review for project %s with a refresh hint",
        (projectId) => {
            const result = updateProjectReportStatusSchema.safeParse({
                projectId,
                reportId: "5",
                status: "อนุมัติแล้ว",
            });
            expect(result.error?.issues[0]?.message).toContain("กรุณารีเฟรชหน้า");
        },
    );
});
