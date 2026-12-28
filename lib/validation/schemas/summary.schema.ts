import { z } from "zod";
import {
    formatSatangAsBaht,
    MAX_BAHT_TEXT,
    parseBahtToSatang,
} from "@/lib/shared/utils/money";
import {
    requiredString,
    requiredBoundedString,
    DOCUMENT_FILE_NAME_MAX_LENGTH,
    PROJECT_NAME_MAX_LENGTH,
} from "./shared";

// Shape check used before idempotency lookup, so requests completed under the
// earlier rules still replay. New documents must pass summarySchema.
export const summaryRequestSchema = z.object({
    fileName: requiredBoundedString("ชื่อไฟล์", DOCUMENT_FILE_NAME_MAX_LENGTH),
    projectName: requiredBoundedString("ชื่อโครงการ", PROJECT_NAME_MAX_LENGTH),
    contractNumber: requiredString("เลขที่สัญญา"),
    organize: requiredString("หน่วยงานที่เสนอโครงการ"),
    projectOwner: requiredString("ผู้เสนอโครงการ"),
    projectReview: requiredString("ผู้ทบทวนโครงการ"),
    inspector: z.string().trim().optional().default(""),
    coordinator: requiredString("ผู้ประสานงาน"),
    projectCode: requiredString("รหัสชุดโครงการ"),
    projectActivity: requiredString("รหัสภายใต้กิจกรรม"),
    projectNhf: requiredString("เลขที่ มสช น."),
    projectCo: requiredString("ชุดโครงการ"),
    month: requiredString("ระยะเวลาดำเนินการ"),
    timeline: requiredString("ระยะเวลา"),
    sec1: requiredString("งวด 1"),
    sec2: requiredString("งวด 2"),
    sec3: requiredString("งวด 3"),
    sum: requiredString("รวม"),
    funds: requiredString("แหล่งทุน"),
});

function parseInstallmentTotal(
    input: Readonly<Record<"sec1" | "sec2" | "sec3", string>>,
): bigint | null {
    const sec1 = parseBahtToSatang(input.sec1);
    const sec2 = parseBahtToSatang(input.sec2);
    const sec3 = parseBahtToSatang(input.sec3);
    return sec1 === null || sec2 === null || sec3 === null
        ? null
        : sec1 + sec2 + sec3;
}

function bahtAmount(label: string) {
    return requiredString(label)
        .refine((value) => parseBahtToSatang(value) !== null, {
            message: `${label}ต้องเป็นจำนวนเงินบาทที่ไม่ติดลบ ทศนิยมไม่เกิน 2 ตำแหน่ง และไม่เกิน ${MAX_BAHT_TEXT}`,
        })
        .transform((value) => {
            const satang = parseBahtToSatang(value);
            return satang === null ? value : formatSatangAsBaht(satang);
        });
}

export const summarySchema = summaryRequestSchema
    .extend({
        sec1: bahtAmount("งวด 1"),
        sec2: bahtAmount("งวด 2"),
        sec3: bahtAmount("งวด 3"),
        sum: bahtAmount("รวม"),
    })
    .superRefine((data, context) => {
        const total = parseInstallmentTotal(data);
        const submitted = parseBahtToSatang(data.sum);
        if (total === null || submitted === null || total === submitted) return;

        context.addIssue({
            code: "custom",
            path: ["sum"],
            message: `ยอดรวมต้องเท่ากับผลรวมของงวด 1 ถึงงวด 3 (${formatSatangAsBaht(total)} บาท) กรุณาตรวจสอบจำนวนเงิน`,
        });
    });

export type SummaryData = z.infer<typeof summarySchema>;
