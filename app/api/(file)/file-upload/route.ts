import { publishFile } from "@/lib/server/storage/publish";
import { StorageCommitUnknown, fileSizeBytes, lockFileAccess, persistStorage } from "@/lib/services/filePersistence";
import { type NextRequest, NextResponse } from "next/server";
import { getFileResourceUrls } from "@/lib/domain/files";
import { isGuardError, requireUserSession } from "@/lib/server/auth/guards";
import { prisma } from "@/lib/server/db";
import path from "path";
import { removeOwnedFile, type OwnedFile } from "@/lib/server/storage/ownedFile";
import { v4 as uuidv4 } from "uuid";
import {
    ensureStorageDir,
    getStoragePath,
    getRelativeStoragePath,
    streamFileToPath,
    validateDetectedFileMime,
} from "@/lib/server/storage";
import { logAudit } from "@/lib/server/audit/auditLog";
import {
    FILE_UPLOAD,
    IDEMPOTENCY_CODES,
    IDEMPOTENCY_MESSAGES,
    RATE_LIMIT,
    getMaxUploadSizeBytesByFileName,
    getMaxUploadSizeMbByFileName,
    type IdempotencyCode,
} from "@/lib/shared/constants";
import { parsePositiveIntId } from "@/lib/shared/http/id";
import { buildAuditContext } from "@/lib/api/requestContext";
import {
    refuseUnexpectedFormUser,
    refuseUnexpectedUser,
} from "@/lib/api/expectedUser";
import { applyRateLimit } from "@/lib/server/rate-limit/rateLimit";
import {
    publicErrorResponse,
    rateLimitExceededResponse,
    validationErrorResponse,
    withIdempotencyOutcome,
} from "@/lib/api/responses";
import { buildProjectAccessWhere } from "@/lib/services/projectService";
import {
    failUploadIdempotency,
    startUploadIdempotency,
} from "@/lib/server/storage/uploadIdempotency";
import {
    completeDocumentIdempotency,
    getRequestIdempotencyKey,
    markDocumentIdempotencyRecoveryRequired,
    startDocumentIdempotencyHeartbeat,
} from "@/lib/services/documentIdempotencyService";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import { notifyProjectDocumentUploaded } from "@/lib/services/notificationEventService";
import { createDocumentRequestHash, hashFileContent } from "@/lib/services/documentRequestFingerprint";

const generateUniqueFilename = (originalName: string): string => {
    const lastDotIndex = originalName.lastIndexOf(".");
    const nameWithoutExt =
        lastDotIndex > 0
            ? originalName.substring(0, lastDotIndex)
            : originalName;
    const extension =
        lastDotIndex > 0 ? originalName.substring(lastDotIndex) : "";

    // ทำความสะอาดชื่อไฟล์โดยเก็บอักขระไทยไว้
    const sanitizedName = nameWithoutExt
        .replace(/\s+/g, "_") // เปลี่ยนช่องว่างเป็น underscore
        .replace(/[<>:"/\\|?*]/g, "") // ลบอักขระที่ไม่อนุญาตใน filename เท่านั้น
        .substring(0, 50); // จำกัดความยาว

    const uniqueId = uuidv4();
    return `${sanitizedName}_${uniqueId}${extension}`;
};

export async function POST(request: NextRequest): Promise<NextResponse> {
    let idempotencyRecordId: bigint | null = null;
    let idempotencyLeaseToken = "";
    let staged: OwnedFile | null = null;
    let committed = false;
    let invalidContent: NextResponse | null = null;
    let published: OwnedFile | null = null;
    let stopHeartbeat: (() => void) | null = null;
    try {
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;

        const rateLimitResult = await applyRateLimit({
            request,
            routeKey: RATE_LIMIT.USER.FILE_UPLOAD.ROUTE_KEY,
            limit: RATE_LIMIT.USER.FILE_UPLOAD.LIMIT,
            windowMs: RATE_LIMIT.USER.FILE_UPLOAD.WINDOW_MS,
            identifier: String(guard.userId),
        });
        if (!rateLimitResult.success) {
            return rateLimitExceededResponse(
                rateLimitResult,
                "ส่งคำขออัปโหลดบ่อยเกินไป กรุณาลองใหม่อีกครั้ง",
            );
        }

        const accountError = refuseUnexpectedUser(
            request,
            guard.userId,
            rateLimitResult.headers,
        );
        if (accountError) return accountError;

        if (!getRequestIdempotencyKey(request)) {
            return validationErrorResponse(
                IDEMPOTENCY_MESSAGES.REQUIRED_KEY,
                rateLimitResult.headers,
            );
        }

        const formData = await request.formData();
        const formAccountError = refuseUnexpectedFormUser(
            formData,
            guard.userId,
            rateLimitResult.headers,
        );
        if (formAccountError) return formAccountError;

        const fileEntry = formData.get("file");
        const projectIdEntry = formData.get("projectId");

        if (!(fileEntry instanceof File)) {
            return validationErrorResponse("กรุณาเลือกไฟล์ที่ต้องการอัปโหลด");
        }

        if (typeof projectIdEntry !== "string") {
            return validationErrorResponse("กรุณาระบุรหัสโครงการ");
        }

        const projectId = parsePositiveIntId(projectIdEntry);
        if (projectId === null) {
            return validationErrorResponse("รหัสโครงการไม่ถูกต้อง");
        }

        const file = fileEntry;

        const project = await prisma.project.findFirst({
            where: buildProjectAccessWhere(projectId, guard.userId),
        });

        if (!project) {
            return NextResponse.json(
                { error: "ไม่พบโครงการหรือคุณไม่มีสิทธิ์เข้าถึง" },
                { status: 404 }
            );
        }

        const fileName = file.name.toLowerCase();
        const allowedExtensions = FILE_UPLOAD.ALLOWED_EXTENSIONS;
        const isAllowed = allowedExtensions.some((ext) =>
            fileName.endsWith(ext)
        );

        if (!isAllowed) {
            return validationErrorResponse(
                "ไม่รองรับประเภทไฟล์นี้ รองรับเฉพาะ: " +
                    allowedExtensions.join(", "),
            );
        }

        const maxSizeBytes = getMaxUploadSizeBytesByFileName(file.name);
        const maxSizeMb = getMaxUploadSizeMbByFileName(file.name);

        if (file.size === 0) return validationErrorResponse("ไม่สามารถอัปโหลดไฟล์ว่างได้");
        if (file.size > maxSizeBytes) {
            return validationErrorResponse(
                `ไฟล์มีขนาดใหญ่เกินไป (สูงสุด ${maxSizeMb}MB)`,
            );
        }

        // Hash the server-parsed File before admission. Only a lease owner
        // streams it again, checking the staged bytes against this digest.
        const contentHash = await hashFileContent(file);
        const requestHash = await createDocumentRequestHash(
            formData,
            {},
            new Map([[file, contentHash]]),
        );
        const idempotency = await startUploadIdempotency(
            request,
            guard.userId,
            "file_upload",
            requestHash,
        );
        if (idempotency.type === "response") {
            return idempotency.response;
        }
        const recordId = idempotency.recordId;
        const leaseToken = idempotency.leaseToken;
        idempotencyRecordId = recordId;
        idempotencyLeaseToken = leaseToken;
        stopHeartbeat = startDocumentIdempotencyHeartbeat({
            recordId,
            leaseToken,
        });

        const fileSize = file.size;
        const uniqueFileName = generateUniqueFilename(file.name);
        const tempFileName = "tmp_" + uuidv4() + "_" + uniqueFileName;
        const fileExtension = path
            .extname(file.name)
            .substring(1)
            .toLowerCase();

        await ensureStorageDir("tmp");
        await ensureStorageDir("attachments");
        const temporary = getStoragePath("tmp", tempFileName);
        const destination = getStoragePath("attachments", uniqueFileName);
        const relativeStoragePath = getRelativeStoragePath(
            "attachments",
            uniqueFileName
        );

        const streamedFile = await streamFileToPath(file, temporary);
        staged = streamedFile.staged;
        if (streamedFile.contentHash !== contentHash) throw Error("UPLOAD_CONTENT_CHANGED");
        const mimeValidation = validateDetectedFileMime(
            file.name,
            streamedFile.detectedMime,
            streamedFile.officeStructure,
        );
        if (!mimeValidation.valid) {
            invalidContent = NextResponse.json(
                {
                    error: mimeValidation.error || "ประเภทไฟล์ไม่ถูกต้อง",
                    detectedMime: mimeValidation.detectedMime,
                },
                { status: 400 },
            );
            throw Error("INVALID_UPLOAD_CONTENT");
        }

        published = await publishFile(staged, destination);
        staged = null;
        const transactionResult = await persistStorage(async (tx) => {
            await lockFileAccess(tx, guard.userId, projectId);

            const createdFile = await tx.userFile.create({
                data: {
                    originalFileName: file.name,
                    storagePath: relativeStoragePath,
                    fileExtension,
                    fileSize: fileSizeBytes(fileSize),
                    userId: guard.userId,
                    projectId,
                },
            });
            await notifyProjectDocumentUploaded(tx, {
                fileId: createdFile.id,
                projectId,
                fileName: createdFile.originalFileName,
                actorUserId: guard.userId,
            });

            const fileId = createdFile.id.toString();
            const responseBody = {
                success: true,
                message: "อัปโหลดไฟล์สำเร็จ",
                fileId,
                file: {
                    id: fileId,
                    originalFileName: createdFile.originalFileName,
                    ...getFileResourceUrls(fileId, "userFile"),
                },
                project: {
                    id: project.id.toString(),
                    name: project.name,
                    description: project.description,
                },
            };
            await completeDocumentIdempotency({
                db: tx,
                recordId,
                leaseToken,
                statusCode: 200,
                responseBody,
                resourceType: "user_file",
                resourceId: createdFile.id,
            });

            return { createdFile, responseBody };
        });
        committed = true;

        await invalidateDashboardStats([guard.userId]).catch(
            (statsError: unknown) => {
                console.error("Failed to invalidate upload dashboard stats:", statsError);
            },
        );

        try {
            const auditContext = buildAuditContext(guard.session, request);
            logAudit("FILE_UPLOAD", auditContext.actorUserId, {
                userEmail: auditContext.actorEmail,
                ip: auditContext.ip,
                userAgent: auditContext.userAgent,
                requestId: auditContext.requestId,
                details: {
                    fileName: file.name,
                    fileId: transactionResult.createdFile.id.toString(),
                    projectId: projectId.toString(),
                },
            });
        } catch {
            console.error("STORAGE_POST_COMMIT_AUDIT_FAILED");
        }

        return NextResponse.json(transactionResult.responseBody);
    } catch (error) {
        if (staged) {
            await removeOwnedFile(staged);
        }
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
                console.error("Failed to update upload idempotency state:", idempotencyError);
                await markDocumentIdempotencyRecoveryRequired({
                    recordId: idempotencyRecordId as bigint,
                    leaseToken: idempotencyLeaseToken,
                    errorMessage:
                        idempotencyError instanceof Error
                            ? idempotencyError.message
                            : "UPLOAD_IDEMPOTENCY_RECOVERY_REQUIRED",
                }).catch((recoveryError: unknown) => {
                    console.error(
                        "Failed to mark upload idempotency recovery:",
                        recoveryError,
                    );
                });
            });
        }
        if (!invalidContent) console.error("FILE_UPLOAD_FAILED");
        const response = invalidContent ?? publicErrorResponse(error, "ไม่สามารถอัปโหลดไฟล์ได้");
        return outcome ? withIdempotencyOutcome(response, outcome) : response;
    } finally {
        stopHeartbeat?.();
    }
}
