import { publishFile } from "@/lib/server/storage/publish";
import { StorageCommitUnknown } from "@/lib/services/filePersistence";
import { type NextRequest, NextResponse } from "next/server";
import path from "path";
import { removeOwnedFile, type OwnedFile } from "@/lib/server/storage/ownedFile";
import { v4 as uuidv4 } from "uuid";
import { isGuardError, requireUserSession } from "@/lib/server/auth/guards";
import { prisma } from "@/lib/server/db";
import {
    FILE_UPLOAD,
    IDEMPOTENCY_CODES,
    IDEMPOTENCY_MESSAGES,
    RATE_LIMIT,
    getMaxUploadSizeBytesByFileName,
    getMaxUploadSizeMbByFileName,
    type IdempotencyCode,
} from "@/lib/shared/constants";
import {
    ensureStorageDir,
    getRelativeStoragePath,
    getStoragePath,
    streamFileToPath,
    validateDetectedFileMime,
} from "@/lib/server/storage";
import { parsePositiveIntId } from "@/lib/shared/http/id";
import {
    refuseUnexpectedFormUser,
    refuseUnexpectedUser,
} from "@/lib/api/expectedUser";
import { applyRateLimit } from "@/lib/server/rate-limit/rateLimit";
import { logAudit } from "@/lib/server/audit/auditLog";
import { publicApiError } from "@/lib/shared/http/apiError";
import { getFirstValidationMessage } from "@/lib/api/body";
import {
    buildAuditContext,
    getClientIp,
} from "@/lib/api/requestContext";
import {
    publicErrorResponse,
    rateLimitExceededResponse,
    validationErrorResponse,
    withIdempotencyOutcome,
} from "@/lib/api/responses";
import { projectReportSchema } from "@/lib/validation/schemas";
import {
    createProjectReportWithFile,
    getProjectReportsForUser,
} from "@/lib/services/projectReportService";
import {
    completeDocumentIdempotency,
    getRequestIdempotencyKey,
    markDocumentIdempotencyRecoveryRequired,
    startDocumentIdempotencyHeartbeat,
    type IdempotencyCompletionContext,
} from "@/lib/services/documentIdempotencyService";
import { buildProjectAccessWhere } from "@/lib/services/projectService";
import { createDocumentRequestHash } from "@/lib/services/documentRequestFingerprint";
import {
    failUploadIdempotency,
    startUploadIdempotency,
} from "@/lib/server/storage/uploadIdempotency";

interface RouteContext {
    params: Promise<{ id: string }>;
}

const generateUniqueFilename = (originalName: string): string => {
    const lastDotIndex = originalName.lastIndexOf(".");
    const baseName =
        lastDotIndex > 0 ? originalName.substring(0, lastDotIndex) : originalName;
    const extension =
        lastDotIndex > 0 ? originalName.substring(lastDotIndex) : "";
    const sanitizedName = baseName
        .replace(/\s+/g, "_")
        .replace(/[<>:"/\\|?*]/g, "")
        .substring(0, 50);

    return `${sanitizedName}_${uuidv4()}${extension}`;
};

async function resolveProjectId(context: RouteContext): Promise<number> {
    const resolvedParams = await context.params;
    const projectId = parsePositiveIntId(resolvedParams.id);
    if (projectId === null) {
        throw publicApiError(400, "รหัสโครงการไม่ถูกต้อง");
    }
    return projectId;
}

async function ensureOwnProject(
    projectId: number,
    userId: number,
): Promise<void> {
    const project = await prisma.project.findFirst({
        where: buildProjectAccessWhere(projectId, userId),
        select: { id: true },
    });
    if (!project) {
        throw publicApiError(404, "ไม่พบโครงการหรือคุณไม่มีสิทธิ์เข้าถึง");
    }
}

function validateReportFile(file: File): string | null {
    const fileName = file.name.toLowerCase();
    const isAllowed = FILE_UPLOAD.ALLOWED_EXTENSIONS.some((ext) =>
        fileName.endsWith(ext),
    );
    if (!isAllowed) return "ไม่รองรับประเภทไฟล์นี้";

    if (file.size === 0) return "ไม่สามารถอัปโหลดไฟล์ว่างได้";
    if (file.size > getMaxUploadSizeBytesByFileName(file.name)) {
        const maxSizeMb = getMaxUploadSizeMbByFileName(file.name);
        return `ไฟล์มีขนาดใหญ่เกินไป (สูงสุด ${maxSizeMb}MB)`;
    }
    return null;
}

async function persistReportFile(file: File): Promise<{
    fileExtension: string;
    relativeStoragePath: string;
    published: OwnedFile;
}> {
    const uniqueFileName = generateUniqueFilename(file.name);
    const tempFileName = `tmp_${uuidv4()}_${uniqueFileName}`;

    await ensureStorageDir("tmp");
    await ensureStorageDir("reports");

    const tempFilePath = getStoragePath("tmp", tempFileName);
    const finalFilePath = getStoragePath("reports", uniqueFileName);
    let staged: OwnedFile | null = null;

    try {
        const streamedFile = await streamFileToPath(file, tempFilePath);
        staged = streamedFile.staged;
        const mimeValidation = validateDetectedFileMime(
            file.name,
            streamedFile.detectedMime,
            streamedFile.officeStructure,
        );
        if (!mimeValidation.valid) {
            throw publicApiError(
                400,
                mimeValidation.error || "ประเภทไฟล์ไม่ถูกต้อง",
            );
        }

        const published = await publishFile(staged, finalFilePath);
        staged = null;

        return {
            fileExtension: path.extname(file.name).substring(1).toLowerCase(),
            relativeStoragePath: getRelativeStoragePath("reports", uniqueFileName),
            published,
        };
    } finally {
        if (staged) {
            await removeOwnedFile(staged);
        }
    }
}

export async function GET(
    req: NextRequest,
    context: RouteContext,
): Promise<NextResponse> {
    try {
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;

        const projectId = await resolveProjectId(context);
        await ensureOwnProject(projectId, guard.userId);
        const reports = await getProjectReportsForUser(projectId, guard.userId);

        return NextResponse.json({ reports });
    } catch (error) {
        console.error("Error fetching project reports:", error);
        return publicErrorResponse(error, "ไม่สามารถดึงรายงานโครงการได้");
    }
}

export async function POST(
    req: NextRequest,
    context: RouteContext,
): Promise<NextResponse> {
    let committed = false;
    let published: OwnedFile | null = null;
    let idempotencyRecordId: bigint | null = null;
    let idempotencyLeaseToken = "";
    let stopHeartbeat: (() => void) | null = null;
    try {
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;

        const rateLimitResult = await applyRateLimit({
            request: req,
            routeKey: RATE_LIMIT.USER.PROJECT_MUTATION.ROUTE_KEY,
            limit: RATE_LIMIT.USER.PROJECT_MUTATION.LIMIT,
            windowMs: RATE_LIMIT.USER.PROJECT_MUTATION.WINDOW_MS,
            identifier: `${guard.userId}:${getClientIp(req) ?? "unknown"}`,
        });
        if (!rateLimitResult.success) {
            return rateLimitExceededResponse(
                rateLimitResult,
                "ส่งคำขอบ่อยเกินไป กรุณาลองใหม่อีกครั้ง",
            );
        }

        const accountError = refuseUnexpectedUser(
            req,
            guard.userId,
            rateLimitResult.headers,
        );
        if (accountError) return accountError;

        if (!getRequestIdempotencyKey(req)) {
            return validationErrorResponse(
                IDEMPOTENCY_MESSAGES.REQUIRED_KEY,
                rateLimitResult.headers,
            );
        }

        const projectId = await resolveProjectId(context);
        const formData = await req.formData();
        const formAccountError = refuseUnexpectedFormUser(
            formData,
            guard.userId,
            rateLimitResult.headers,
        );
        if (formAccountError) return formAccountError;

        const fileEntry = formData.get("file");
        if (!(fileEntry instanceof File)) {
            throw publicApiError(400, "กรุณาเลือกไฟล์รายงาน");
        }

        const parsed = projectReportSchema.safeParse({
            reportType: formData.get("reportType"),
            note: formData.get("note") || undefined,
        });
        if (!parsed.success) {
            return validationErrorResponse(
                getFirstValidationMessage(parsed.error),
            );
        }

        const fileError = validateReportFile(fileEntry);
        if (fileError) throw publicApiError(400, fileError);

        await ensureOwnProject(projectId, guard.userId);
        const requestHash = await createDocumentRequestHash(formData, {
            projectId: projectId.toString(),
        });
        const idempotency = await startUploadIdempotency(
            req,
            guard.userId,
            "project_report",
            requestHash,
        );
        if (idempotency.type === "response") return idempotency.response;
        idempotencyRecordId = idempotency.recordId;
        idempotencyLeaseToken = idempotency.leaseToken;
        stopHeartbeat = startDocumentIdempotencyHeartbeat({
            recordId: idempotencyRecordId,
            leaseToken: idempotencyLeaseToken,
        });

        const idempotencyContext: IdempotencyCompletionContext = {
            recordId: idempotencyRecordId,
            leaseToken: idempotencyLeaseToken,
            complete: async (tx, resourceId, responseBody) => {
                await completeDocumentIdempotency({
                    db: tx,
                    recordId: idempotencyRecordId as bigint,
                    leaseToken: idempotencyLeaseToken,
                    statusCode: 200,
                    responseBody,
                    resourceType: "project_report",
                    resourceId,
                });
            },
        };

        const storedFile = await persistReportFile(fileEntry);
        published = storedFile.published;
        const report = await createProjectReportWithFile({
            userId: guard.userId,
            projectId,
            originalFileName: fileEntry.name,
            storagePath: storedFile.relativeStoragePath,
            fileExtension: storedFile.fileExtension,
            fileSize: fileEntry.size,
            reportType: parsed.data.reportType,
            note: parsed.data.note,
            idempotency: idempotencyContext,
        });
        committed = true;

        try {
            const auditContext = buildAuditContext(guard.session, req);
            logAudit("PROJECT_REPORT_SUBMIT", auditContext.actorUserId, {
                userEmail: auditContext.actorEmail,
                ip: auditContext.ip,
                userAgent: auditContext.userAgent,
                requestId: auditContext.requestId,
                details: { projectId: projectId.toString(), reportId: report.id },
            });
        } catch {
            console.error("STORAGE_POST_COMMIT_AUDIT_FAILED");
        }

        const responseBody = {
            success: true,
            message: "ส่งรายงานโครงการสำเร็จ",
            report,
        };

        return NextResponse.json(
            responseBody,
            { headers: rateLimitResult.headers },
        );
    } catch (error) {
        if (committed || error instanceof StorageCommitUnknown) {
            return withIdempotencyOutcome(
                publicErrorResponse(error, "ไม่สามารถยืนยันผลได้ กรุณาตรวจสอบรายการ"),
                IDEMPOTENCY_CODES.COMMIT_UNKNOWN,
            );
        }
        if (published) {
            await removeOwnedFile(published);
        }
        let outcome: IdempotencyCode | null = null;
        if (idempotencyRecordId !== null) {
            outcome = IDEMPOTENCY_CODES.FAILED;
            await failUploadIdempotency(
                idempotencyRecordId,
                idempotencyLeaseToken,
                error,
            ).catch(async (idempotencyError: unknown) => {
                // Another request may own the key now, so its result is not ours to deny.
                outcome = IDEMPOTENCY_CODES.COMMIT_UNKNOWN;
                console.error(
                    "Failed to update project report idempotency state:",
                    idempotencyError,
                );
                await markDocumentIdempotencyRecoveryRequired({
                    recordId: idempotencyRecordId as bigint,
                    leaseToken: idempotencyLeaseToken,
                    errorMessage:
                        idempotencyError instanceof Error
                            ? idempotencyError.message
                            : "PROJECT_REPORT_IDEMPOTENCY_RECOVERY_REQUIRED",
                }).catch((recoveryError: unknown) => {
                    console.error(
                        "Failed to mark project report idempotency recovery:",
                        recoveryError,
                    );
                });
            });
        }
        console.error("REPORT_SUBMISSION_FAILED");
        const response = publicErrorResponse(error, "ไม่สามารถส่งรายงานโครงการได้");
        return outcome ? withIdempotencyOutcome(response, outcome) : response;
    } finally {
        stopHeartbeat?.();
    }
}
