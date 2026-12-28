import type { DocumentIdempotencyContext } from "@/lib/document";
import { NextResponse } from "next/server";
import {
    loadTemplate,
    createDocxRenderer,
    saveDocumentToStorageInTransaction,
    assertSingleValueFields,
    resolveDocumentProjectFromForm,
    createDocumentRecorder,
} from "@/lib/document";
import { fixThaiDistributed, normalizeRichEditorText } from "../fixThaiwordUtils";
import { formatNumericWithCommas } from "@/lib/shared/utils";
import { contractSchema } from "@/lib/validation/schemas";
import { getNextContractNumber } from "./contractNumber";

// Repeated contractnumber values are supported: the first non-empty one is used.
const SINGLE_VALUE_FIELDS = Object.keys(contractSchema.shape).filter(
    (field) => field !== "contractnumber",
);
const AUTO_CONTRACT_TYPES = new Set(["ABS", "DMR", "SIP"]);

export async function handleContractGeneration(
    formData: FormData,
    userId: number,
    idempotency?: DocumentIdempotencyContext,
): Promise<Response> {
    assertSingleValueFields(formData, SINGLE_VALUE_FIELDS);

    // Extract form fields
    const fileName = formData.get("fileName") as string;
    const projectName = formData.get("projectName") as string;
    const date = formData.get("date") as string;
    const name = formData.get("name") as string;
    const address = formData.get("address") as string;
    const citizenid = formData.get("citizenid") as string;
    const citizenexpire = formData.get("citizenexpire") as string;
    const contractnumber = ((): string => {
        const allContractNumbers = formData.getAll(
            "contractnumber",
        ) as string[];
        const validContractNumber = allContractNumbers.find(
            (num) => num && num.trim(),
        );
        return validContractNumber || "";
    })();
    const projectOffer = formData.get("projectOffer") as string;
    const owner = formData.get("owner") as string;
    const projectCo = formData.get("projectCo") as string;
    const projectCode = formData.get("projectCode") as string;
    const acceptNum = formData.get("acceptNum") as string;
    const cost = formData.get("cost") as string;
    const timelineMonth = formData.get("timelineMonth") as string;
    const timelineText = formData.get("timelineText") as string;
    const section = formData.get("section") as string;
    const witness = formData.get("witness") as string;

    if (!projectName) {
        return NextResponse.json(
            { error: "กรุณาระบุชื่อโครงการ" },
            { status: 400 },
        );
    }

    const autoContractType = AUTO_CONTRACT_TYPES.has(contractnumber)
        ? contractnumber
        : null;

    const projectTarget = await resolveDocumentProjectFromForm(formData, {
        userId,
        projectName,
        documentTypeDescription: "สร้างจากเอกสารสัญญาจ้างปฎิบัติงาน",
    });

    // Load template
    const templateBuffer = await loadTemplate("contract.docx");

    // Create document renderer
    const doc = createDocxRenderer(templateBuffer, {
        textareaFields: ["projectOffer", "section", "address", "timelineText"],
    });

    // Prepare data for template
    const processedData = {
        projectName: fixThaiDistributed(projectTarget.name),
        name: fixThaiDistributed(name || ""),
        address: normalizeRichEditorText(address || ""),
        citizenid: citizenid || "",
        citizenexpire: citizenexpire || "",
        projectOffer: normalizeRichEditorText(projectOffer || ""),
        owner: fixThaiDistributed(owner || ""),
        projectCo: fixThaiDistributed(projectCo || ""),
        projectCode: projectCode || "",
        acceptNum: acceptNum || "",
        cost: formatNumericWithCommas(cost || ""),
        timelineMonth: timelineMonth || "",
        timelineText: normalizeRichEditorText(timelineText || ""),
        section: normalizeRichEditorText(section || ""),
        date: date || "",
        witness: fixThaiDistributed(witness || ""),
    };

    // The project is locked and rechecked before a contract number is allocated.
    // All of it commits or rolls back with the file record and completion.
    const recorder = createDocumentRecorder(projectTarget, userId, idempotency);
    const { resourceId } = await saveDocumentToStorageInTransaction(
        async (tx): Promise<Uint8Array> => {
            await recorder.bindProject(tx);
            const finalContractNumber = autoContractType
                ? await getNextContractNumber(autoContractType, tx)
                : contractnumber;

            doc.render({
                ...processedData,
                contractnumber: finalContractNumber || "",
            });

            return doc.getZip().generate({
                type: "uint8array",
                compression: "DEFLATE",
            });
        },
        fileName,
        "docx",
        (storagePath, tx, outputBuffer) =>
            recorder.record(tx, {
                fileName,
                storagePath,
                fileSize: outputBuffer.byteLength,
                extension: "docx",
            }),
        recorder.completion,
    );

    return recorder.respond(resourceId);
}
