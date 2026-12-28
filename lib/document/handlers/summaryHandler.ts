import type { DocumentIdempotencyContext } from "@/lib/document";
import { NextResponse } from "next/server";
import path from "path";
import fs from "fs";
import ExcelJS from "exceljs";
import {
    saveDocumentToStorage,
    assertSingleValueFields,
    resolveDocumentProjectFromForm,
    createDocumentRecorder,
} from "@/lib/document";
import { summarySchema } from "@/lib/validation/schemas";
import {
    formatSatangAsBahtText,
    parseBahtToSatang,
    satangToBahtNumber,
} from "@/lib/shared/utils/money";

const TOTAL_TEXT_FORMULA = "BAHTTEXT(M21)";

function requireSatang(amount: string): bigint {
    const satang = parseBahtToSatang(amount);
    if (satang === null) throw new Error("SUMMARY_AMOUNT_INVALID");
    return satang;
}

/** Reads only the original text, so inserted values are never expanded again. */
function replacePlaceholders(
    text: string,
    data: Readonly<Record<string, string | number>>,
): string {
    return text.replace(/\{\{(\w+)\}\}/g, (placeholder, key: string) =>
        Object.hasOwn(data, key) ? String(data[key]) : placeholder,
    );
}

export async function handleSummaryGeneration(
    formData: FormData,
    userId: number,
    idempotency?: DocumentIdempotencyContext,
): Promise<Response> {
    assertSingleValueFields(formData, Object.keys(summarySchema.shape));

    // Everything below uses the validated values, never the raw form.
    const parsed = summarySchema.safeParse(Object.fromEntries(formData));
    if (!parsed.success) {
        return NextResponse.json(
            { error: parsed.error.issues[0]?.message ?? "ข้อมูลไม่ถูกต้อง" },
            { status: 400 },
        );
    }
    const data = parsed.data;
    const { fileName } = data;

    const projectTarget = await resolveDocumentProjectFromForm(formData, {
        userId,
        projectName: data.projectName,
        documentTypeDescription: "สร้างจากแบบสรุปโครงการ",
    });

    // Load Excel template
    const templatePath = path.join(process.cwd(), "public", "summary.xlsx");
    if (!fs.existsSync(templatePath)) {
        return NextResponse.json(
            {
                error: "ไม่พบไฟล์แม่แบบเอกสาร",
            },
            { status: 404 },
        );
    }

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(templatePath);

    const worksheet = workbook.getWorksheet(1);
    if (!worksheet) {
        return NextResponse.json(
            { error: "ไม่สามารถอ่านไฟล์แม่แบบเอกสารได้" },
            { status: 400 },
        );
    }

    // Prepare template data
    const currentDate = new Date().toLocaleDateString("th-TH", {
        year: "numeric",
        month: "long",
        day: "numeric",
    });

    const templateData: Record<string, string | number> = {
        projectName: projectTarget.name,
        contractNumber: data.contractNumber,
        organize: data.organize,
        projectOwner: data.projectOwner,
        projectReview: data.projectReview,
        coordinator: data.coordinator,
        projectCode: data.projectCode,
        projectActivity: data.projectActivity,
        projectNhf: data.projectNhf,
        projectCo: data.projectCo,
        month: data.month,
        timeline: data.timeline,
        sec1: data.sec1,
        sec2: data.sec2,
        sec3: data.sec3,
        sum: data.sum,
        funds: data.funds,
        currentDate: currentDate,
        currentYear: new Date().getFullYear() + 543,
    };

    // Numeric cells keep the template's number format and feed its formula.
    const totalSatang = requireSatang(data.sum);
    const amountCells = new Map([
        ["{{sec1}}", satangToBahtNumber(requireSatang(data.sec1))],
        ["{{sec2}}", satangToBahtNumber(requireSatang(data.sec2))],
        ["{{sec3}}", satangToBahtNumber(requireSatang(data.sec3))],
        ["{{sum}}", satangToBahtNumber(totalSatang)],
    ]);

    // Iterate through all cells and replace placeholders
    worksheet.eachRow((_row, _rowNumber) => {
        _row.eachCell((cell, _colNumber) => {
            // Every cell in a merged range exposes the same value, so
            // visiting them all would expand inserted text again.
            if (cell.isMerged && cell.master !== cell) return;

            if (cell.value && typeof cell.value === "string") {
                const originalValue = cell.value;
                const amount = amountCells.get(originalValue);
                if (amount !== undefined) {
                    cell.value = amount;
                    return;
                }
                const newValue = replacePlaceholders(
                    originalValue,
                    templateData,
                );
                if (originalValue !== newValue) {
                    cell.value = newValue;
                }
            } else if (cell.formula === TOTAL_TEXT_FORMULA) {
                // The template caches #VALUE!, which previews would display.
                cell.value = {
                    formula: TOTAL_TEXT_FORMULA,
                    result: formatSatangAsBahtText(totalSatang),
                };
            } else if (cell.value && typeof cell.value === "object") {
                if (
                    "richText" in cell.value &&
                    Array.isArray(cell.value.richText)
                ) {
                    cell.value.richText.forEach(
                        (textRun: { text?: string }) => {
                            if (textRun.text) {
                                textRun.text = replacePlaceholders(
                                    textRun.text,
                                    templateData,
                                );
                            }
                        },
                    );
                }
            }
        });
    });

    workbook.calcProperties.fullCalcOnLoad = true;

    // Generate output before any project change is possible.
    const outputBuffer = Buffer.from(await workbook.xlsx.writeBuffer());

    // Project changes, file record and completion commit or roll back together.
    const recorder = createDocumentRecorder(projectTarget, userId, idempotency);
    const { resourceId } = await saveDocumentToStorage(
        outputBuffer,
        fileName,
        "xlsx",
        (storagePath, tx) =>
            recorder.record(tx, {
                fileName,
                storagePath,
                fileSize: outputBuffer.byteLength,
                extension: "xlsx",
            }),
        recorder.completion,
    );

    return recorder.respond(resourceId);
}
