import { lockFileAccess, persistStorage } from "@/lib/services/filePersistence";
import type { Prisma } from "@prisma/client";
import { publicApiError } from "@/lib/shared/http/apiError";
import {
    resolveDocumentProject,
    type DocumentProjectTarget,
} from "@/lib/services/projectService";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import { notifyProjectDocumentUploaded } from "@/lib/services/notificationEventService";
import { reserveStorageQuota } from "@/lib/services/storageQuotaService";

const MAX_DATABASE_ID = 2_147_483_647;

interface CreateUserFileRecordInput {
    userId: number;
    projectId: number;
    originalFileName: string;
    storagePath: string;
    fileSize: number;
    extension?: string;
    transaction?: Prisma.TransactionClient;
}

interface DocumentProjectClaim {
    userId: number;
    /** Null when the form carries no real project name for a selected project. */
    projectName: string | null;
    documentTypeDescription: string;
}

/**
 * Rejects repeated fields with different values, so validation and generation
 * cannot read different ones. Runs after the idempotency lookup to keep replay.
 */
export function assertSingleValueFields(
    formData: FormData,
    fields: readonly string[],
): void {
    if (fields.some((field) => new Set(formData.getAll(field)).size > 1)) {
        console.warn("DOCUMENT_FORM_FIELD_CONFLICT");
        throw publicApiError(
            400,
            "ข้อมูลในแบบฟอร์มซ้ำและไม่ตรงกัน กรุณารีเฟรชหน้าแล้วกรอกข้อมูลอีกครั้ง",
        );
    }
}

function readOptionalId(
    formData: FormData,
    key: "projectId" | "programId",
    invalidMessage: string,
): number | null {
    const values = [...new Set(formData.getAll(key))].filter(
        (value) => value !== "",
    );
    if (values.length === 0) return null;

    const [value] = values;
    if (
        values.length > 1 ||
        typeof value !== "string" ||
        !/^\s*[1-9]\d{0,9}\s*$/.test(value) ||
        Number(value) > MAX_DATABASE_ID
    ) {
        throw publicApiError(400, invalidMessage);
    }
    return Number(value);
}

/**
 * Verifies the submitted project identity without changing data. Handlers
 * render the returned name and store the document against the same target.
 */
export async function resolveDocumentProjectFromForm(
    formData: FormData,
    claim: DocumentProjectClaim,
): Promise<DocumentProjectTarget> {
    return resolveDocumentProject({
        userId: claim.userId,
        projectId: readOptionalId(
            formData,
            "projectId",
            "รหัสโครงการไม่ถูกต้อง กรุณาเลือกโครงการอีกครั้ง",
        ),
        programId: readOptionalId(
            formData,
            "programId",
            "รหัสโครงการหลักไม่ถูกต้อง กรุณาเลือกโครงการอีกครั้ง",
        ),
        submittedName: claim.projectName,
        description: `${claim.projectName?.trim() ?? ""} - ${claim.documentTypeDescription}`,
    });
}

/**
 * Create UserFile record in database.
 */
export async function createUserFileRecord(
    input: CreateUserFileRecordInput,
): Promise<{ id: number }> {
    const trimmedFileName = input.originalFileName.trim();
    const normalizedExtension = (input.extension ?? "docx")
        .trim()
        .replace(/^\./, "")
        .toLowerCase();

    if (!trimmedFileName) {
        throw new Error("DOCUMENT_FILE_NAME_REQUIRED");
    }

    if (!/^[a-z0-9]+$/.test(normalizedExtension)) {
        throw new Error("DOCUMENT_EXTENSION_INVALID");
    }

    const fileNameWithExt = trimmedFileName
        .toLowerCase()
        .endsWith(`.${normalizedExtension}`)
        ? trimmedFileName
        : `${trimmedFileName}.${normalizedExtension}`;

    const persist = async (
        tx: Prisma.TransactionClient,
    ): Promise<{ id: number }> => {
        await lockFileAccess(tx, input.userId, input.projectId);
        const hasStorageQuota = await reserveStorageQuota(
            input.userId,
            input.fileSize,
            tx,
        );
        if (!hasStorageQuota) {
            throw new Error("STORAGE_QUOTA_EXCEEDED");
        }

        const createdFile = await tx.userFile.create({
            data: {
                originalFileName: fileNameWithExt,
                storagePath: input.storagePath,
                fileExtension: normalizedExtension,
                fileSize: BigInt(input.fileSize),
                userId: input.userId,
                projectId: input.projectId,
            },
        });
        await notifyProjectDocumentUploaded(tx, {
            fileId: createdFile.id,
            projectId: input.projectId,
            fileName: createdFile.originalFileName,
            actorUserId: input.userId,
        });
        return createdFile;
    };

    if (input.transaction) return persist(input.transaction);

    const userFile = await persistStorage(persist);
    await invalidateDashboardStats([input.userId]).catch(() => console.error("FILE_CACHE_FAILED"));
    return userFile;
}
