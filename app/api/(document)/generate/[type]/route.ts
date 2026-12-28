import { StorageCommitUnknown } from "@/lib/services/filePersistence";
import { isPublicApiError } from "@/lib/shared/http/apiError";
import { NextResponse } from "next/server";
import {
    handleDocumentError,
    type DocumentIdempotencyContext,
} from "@/lib/document";
import { isGuardError, requireUserSession } from "@/lib/server/auth/guards";
import { applyRateLimit } from "@/lib/server/rate-limit/rateLimit";
import {
    IDEMPOTENCY_CODES,
    IDEMPOTENCY_HEADERS,
    IDEMPOTENCY_MESSAGES,
    RATE_LIMIT,
    type IdempotencyCode,
} from "@/lib/shared/constants";
import { logAudit } from "@/lib/server/audit/auditLog";
import {
    getRequestIdempotencyKey,
    startDocumentIdempotency,
    completeDocumentIdempotency,
    failDocumentIdempotency,
    markDocumentIdempotencyRecoveryRequired,
    startDocumentIdempotencyHeartbeat,
} from "@/lib/services/documentIdempotencyService";
import { createDocumentRequestHash } from "@/lib/services/documentRequestFingerprint";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import {
    handleTorGeneration,
    handleApprovalGeneration,
    handleContractGeneration,
    handleFormProjectGeneration,
    handleSummaryGeneration,
} from "@/lib/document/handlers";
import {
    activitiesJsonSchema,
    approvalSchema,
    attachmentFileIdsJsonSchema,
    attachmentsJsonSchema,
    contractSchema,
    formProjectSchema,
    summaryRequestSchema,
    torSchema,
} from "@/lib/validation/schemas";
import {
    getClientIp,
    getRequestId,
    getUserAgent,
} from "@/lib/api/requestContext";
import {
    idempotencyErrorResponse,
    publicErrorResponse,
    rateLimitExceededResponse,
    validationErrorResponse,
    withIdempotencyOutcome,
} from "@/lib/api/responses";

type DocumentType = "tor" | "approval" | "contract" | "formproject" | "summary";

function getErrorCode(error: unknown): string {
    if (error instanceof Error) return error.message;
    return isPublicApiError(error) ? `HTTP_${error.status}` : "unknown_error";
}

function getTextField(formData: FormData, key: string): string {
    const raw = formData.get(key);
    return typeof raw === "string" ? raw : "";
}

function validateDocumentPayload(
    type: DocumentType,
    formData: FormData,
): string | null {
    const validators = {
        tor: () =>
            torSchema.safeParse({
                projectName: getTextField(formData, "projectName"),
                fileName: getTextField(formData, "fileName"),
                owner: getTextField(formData, "owner"),
                address: getTextField(formData, "address"),
                email: getTextField(formData, "email"),
                tel: getTextField(formData, "tel"),
                timeline: getTextField(formData, "timeline"),
                contractnumber: getTextField(formData, "contractnumber"),
                cost: getTextField(formData, "cost"),
                topic1: getTextField(formData, "topic1"),
                objective1: getTextField(formData, "objective1"),
                target: getTextField(formData, "target"),
                zone: getTextField(formData, "zone"),
                plan: getTextField(formData, "plan"),
                projectmanage: getTextField(formData, "projectmanage"),
                partner: getTextField(formData, "partner"),
                date: getTextField(formData, "date"),
            }),
        approval: () => {
            const attachments = attachmentsJsonSchema.safeParse(
                formData.get("attachments"),
            );
            if (!attachments.success) return attachments;

            return approvalSchema.safeParse({
                head: getTextField(formData, "head"),
                fileName: getTextField(formData, "fileName"),
                projectName: getTextField(formData, "projectName"),
                date: getTextField(formData, "date"),
                topicdetail: getTextField(formData, "topicdetail"),
                todetail: getTextField(formData, "todetail"),
                attachments: attachments.data,
                detail: getTextField(formData, "detail"),
                name: getTextField(formData, "name"),
                depart: getTextField(formData, "depart"),
                coor: getTextField(formData, "coor"),
                tel: getTextField(formData, "tel"),
                email: getTextField(formData, "email"),
                accept: getTextField(formData, "accept"),
            });
        },
        contract: () =>
            contractSchema.safeParse({
                fileName: getTextField(formData, "fileName"),
                projectName: getTextField(formData, "projectName"),
                contractnumber: getTextField(formData, "contractnumber"),
                projectOffer: getTextField(formData, "projectOffer"),
                projectCo: getTextField(formData, "projectCo"),
                owner: getTextField(formData, "owner"),
                acceptNum: getTextField(formData, "acceptNum"),
                projectCode: getTextField(formData, "projectCode"),
                cost: getTextField(formData, "cost"),
                timelineMonth: getTextField(formData, "timelineMonth"),
                timelineText: getTextField(formData, "timelineText"),
                section: getTextField(formData, "section"),
                date: getTextField(formData, "date"),
                name: getTextField(formData, "name"),
                address: getTextField(formData, "address"),
                citizenid: getTextField(formData, "citizenid"),
                citizenexpire: getTextField(formData, "citizenexpire"),
                witness: getTextField(formData, "witness"),
            }),
        formproject: () =>
            formProjectSchema.safeParse({
                fileName: getTextField(formData, "fileName"),
                projectName: getTextField(formData, "projectName"),
                person: getTextField(formData, "person"),
                address: getTextField(formData, "address"),
                tel: getTextField(formData, "tel"),
                email: getTextField(formData, "email"),
                timeline: getTextField(formData, "timeline"),
                cost: getTextField(formData, "cost"),
                rationale: getTextField(formData, "rationale"),
                objective: getTextField(formData, "objective"),
                goal: getTextField(formData, "goal"),
                target: getTextField(formData, "target"),
                product: getTextField(formData, "product"),
                scope: getTextField(formData, "scope"),
                result: getTextField(formData, "result"),
                author: getTextField(formData, "author"),
            }),
        summary: () =>
            summaryRequestSchema.safeParse({
                fileName: getTextField(formData, "fileName"),
                projectName: getTextField(formData, "projectName"),
                contractNumber: getTextField(formData, "contractNumber"),
                organize: getTextField(formData, "organize"),
                projectOwner: getTextField(formData, "projectOwner"),
                projectReview: getTextField(formData, "projectReview"),
                inspector: getTextField(formData, "inspector"),
                coordinator: getTextField(formData, "coordinator"),
                projectCode: getTextField(formData, "projectCode"),
                projectActivity: getTextField(formData, "projectActivity"),
                projectNhf: getTextField(formData, "projectNhf"),
                projectCo: getTextField(formData, "projectCo"),
                month: getTextField(formData, "month"),
                timeline: getTextField(formData, "timeline"),
                sec1: getTextField(formData, "sec1"),
                sec2: getTextField(formData, "sec2"),
                sec3: getTextField(formData, "sec3"),
                sum: getTextField(formData, "sum"),
                funds: getTextField(formData, "funds"),
            }),
    } as const;

    const parsed = validators[type]();
    if (!parsed.success) {
        return parsed.error.issues[0]?.message ?? "ข้อมูลไม่ถูกต้อง";
    }

    if (type === "tor") {
        const activities = activitiesJsonSchema.safeParse(
            formData.get("activities"),
        );
        if (!activities.success) {
            return activities.error.issues[0]?.message ?? "ข้อมูลกิจกรรมไม่ถูกต้อง";
        }
    }

    if (type === "approval") {
        const attachmentFileIds = attachmentFileIdsJsonSchema.safeParse(
            formData.get("attachmentFileIds"),
        );
        if (!attachmentFileIds.success) {
            return (
                attachmentFileIds.error.issues[0]?.message ??
                "รายการรหัสไฟล์แนบไม่ถูกต้อง"
            );
        }
    }

    return null;
}

export async function POST(
    req: Request,
    { params }: { params: Promise<{ type: string }> }
): Promise<NextResponse | Response> {
    let auditUserId: string | null = null;
    let auditUserEmail: string | undefined;
    let auditType: string | null = null;
    let idempotencyRecordId: bigint | null = null;
    let idempotencyLeaseToken = "";
    let idempotencyCompleted = false;
    let stopHeartbeat: (() => void) | null = null;

    try {
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;
        const { userId, session } = guard;
        auditUserId = String(userId);
        auditUserEmail = session.user.email ?? undefined;

        const rateLimitResult = await applyRateLimit({
            request: req,
            routeKey: RATE_LIMIT.USER.DOCUMENT_GENERATE.ROUTE_KEY,
            limit: RATE_LIMIT.USER.DOCUMENT_GENERATE.LIMIT,
            windowMs: RATE_LIMIT.USER.DOCUMENT_GENERATE.WINDOW_MS,
            identifier: String(userId),
        });

        if (!rateLimitResult.success) {
            return rateLimitExceededResponse(
                rateLimitResult,
                "ส่งคำขอบ่อยเกินไป กรุณาลองใหม่อีกครั้ง",
            );
        }

        const { type } = await params;
        auditType = type;

        if (
            type !== "tor" &&
            type !== "approval" &&
            type !== "contract" &&
            type !== "formproject" &&
            type !== "summary"
        ) {
            return validationErrorResponse(
                "ประเภทเอกสารไม่ถูกต้อง",
                rateLimitResult.headers,
            );
        }

        const idempotencyKey = getRequestIdempotencyKey(req);
        if (!idempotencyKey) {
            return validationErrorResponse(
                IDEMPOTENCY_MESSAGES.REQUIRED_KEY,
                rateLimitResult.headers,
            );
        }

        const formData = await req.formData();
        // Never grants access. It only stops a form opened by one account from
        // being sent, or sent again, after another tab changed the signed-in user.
        const formUserId = getTextField(formData, "userId");
        if (formUserId && formUserId !== String(userId)) {
            return NextResponse.json(
                { error: "บัญชีที่เข้าสู่ระบบเปลี่ยนไปแล้ว กรุณาโหลดหน้าใหม่ก่อนสร้างเอกสาร" },
                { status: 403, headers: rateLimitResult.headers },
            );
        }
        const validationError = validateDocumentPayload(type, formData);
        if (validationError) {
            return validationErrorResponse(
                validationError,
                rateLimitResult.headers,
            );
        }

        const requestHash = await createDocumentRequestHash(formData);
        const idempotency = await startDocumentIdempotency({
            userId,
            documentType: type,
            idempotencyKey,
            requestHash,
        });

        if (idempotency.type === "replay") {
            logAudit("DOCUMENT_GENERATE", auditUserId, {
                outcome: "success",
                userEmail: auditUserEmail,
                ip: getClientIp(req),
                userAgent: getUserAgent(req),
                requestId: getRequestId(req),
                targetType: "document",
                details: {
                    documentType: auditType,
                    replayed: true,
                    responseStatus: idempotency.replay.statusCode,
                },
            });

            return NextResponse.json(idempotency.replay.responseBody, {
                status: idempotency.replay.statusCode,
                headers: {
                    ...rateLimitResult.headers,
                    [IDEMPOTENCY_HEADERS.REPLAYED]: "true",
                },
            });
        }

        if (idempotency.type === "payload_mismatch") {
            return idempotencyErrorResponse(
                IDEMPOTENCY_CODES.PAYLOAD_MISMATCH,
                409,
                {
                    error:
                        "Idempotency-Key นี้ถูกใช้กับข้อมูลคำขออื่นแล้ว กรุณาใช้ key ใหม่",
                },
                rateLimitResult.headers,
            );
        }

        if (idempotency.type === "in_progress") {
            return idempotencyErrorResponse(
                IDEMPOTENCY_CODES.IN_PROGRESS,
                409,
                { error: "คำขอนี้กำลังประมวลผลอยู่ กรุณารอสักครู่" },
                rateLimitResult.headers,
            );
        }

        if (idempotency.type === "failed") {
            return idempotencyErrorResponse(
                IDEMPOTENCY_CODES.FAILED,
                409,
                {
                    error:
                        "Idempotency-Key นี้เคยล้มเหลวแล้ว กรุณาใช้ key ใหม่เพื่อส่งคำขออีกครั้ง",
                },
                rateLimitResult.headers,
            );
        }

        if (idempotency.type === "recovery_required") {
            return idempotencyErrorResponse(
                IDEMPOTENCY_CODES.RECOVERY_REQUIRED,
                503,
                {
                    error:
                        "คำขอนี้สร้างผลลัพธ์แล้วและอยู่ระหว่างการกู้คืน กรุณาติดต่อผู้ดูแลระบบ",
                    recoveryRequired: true,
                },
                rateLimitResult.headers,
            );
        }

        idempotencyRecordId = idempotency.recordId;
        idempotencyLeaseToken = idempotency.leaseToken;
        stopHeartbeat = startDocumentIdempotencyHeartbeat({
            recordId: idempotencyRecordId,
            leaseToken: idempotencyLeaseToken,
        });

        const idempotencyContext: DocumentIdempotencyContext | undefined =
            idempotencyRecordId !== null && idempotencyLeaseToken
                ? {
                      complete: async (tx, resourceId, responseBody) => {
                          await completeDocumentIdempotency({
                              db: tx,
                              recordId: idempotencyRecordId as bigint,
                              leaseToken: idempotencyLeaseToken,
                              statusCode: 200,
                              responseBody,
                              resourceType: "user_file",
                              resourceId,
                          });
                          idempotencyCompleted = true;
                      },
                  }
                : undefined;

        let response: Response;
        switch (type) {
            case "tor":
                response = await handleTorGeneration(
                    formData,
                    userId,
                    idempotencyContext,
                );
                break;
            case "approval":
                response = await handleApprovalGeneration(
                    formData,
                    userId,
                    idempotencyContext,
                );
                break;
            case "contract":
                response = await handleContractGeneration(
                    formData,
                    userId,
                    idempotencyContext,
                );
                break;
            case "formproject":
                response = await handleFormProjectGeneration(
                    formData,
                    userId,
                    idempotencyContext,
                );
                break;
            case "summary":
                response = await handleSummaryGeneration(
                    formData,
                    userId,
                    idempotencyContext,
                );
                break;
        }

        const isSuccess = response.status >= 200 && response.status < 300;
        if (isSuccess) {
            await invalidateDashboardStats([userId]).catch(
                (statsError: unknown) => {
                    console.error(
                        "Failed to invalidate document dashboard stats:",
                        statsError,
                    );
                },
            );
        }
        if (idempotencyRecordId !== null && idempotencyLeaseToken) {
            if (isSuccess && !idempotencyCompleted) {
                throw new Error("IDEMPOTENCY_COMPLETION_MISSING");
            }
            if (!isSuccess) {
                await failDocumentIdempotency({
                    recordId: idempotencyRecordId,
                    leaseToken: idempotencyLeaseToken,
                    errorMessage: `HTTP_${response.status}`,
                });
            }
        }
        logAudit("DOCUMENT_GENERATE", auditUserId, {
            outcome: isSuccess ? "success" : "failure",
            userEmail: auditUserEmail,
            ip: getClientIp(req),
            userAgent: getUserAgent(req),
            requestId: getRequestId(req),
            targetType: "document",
            details: {
                documentType: auditType,
                responseStatus: response.status,
            },
        });

        return new NextResponse(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: {
                ...Object.fromEntries(response.headers.entries()),
                ...rateLimitResult.headers,
                // Recorded as failed above, so nothing was stored for this key.
                ...(isSuccess
                    ? {}
                    : { [IDEMPOTENCY_HEADERS.OUTCOME]: IDEMPOTENCY_CODES.FAILED }),
            },
        });
    } catch (error) {
        if (error instanceof StorageCommitUnknown) {
            return idempotencyErrorResponse(error.code, error.status, {
                error: error.publicMessage,
            });
        }
        if (idempotencyCompleted) {
            return withIdempotencyOutcome(
                handleDocumentError(error),
                IDEMPOTENCY_CODES.COMMIT_UNKNOWN,
            );
        }
        let outcome: IdempotencyCode | null = null;
        if (idempotencyRecordId !== null && idempotencyLeaseToken) {
            outcome = IDEMPOTENCY_CODES.FAILED;
            await failDocumentIdempotency({
                recordId: idempotencyRecordId,
                leaseToken: idempotencyLeaseToken,
                errorMessage: getErrorCode(error),
            }).catch(async (idempotencyError: unknown) => {
                // Another request may own the key now, so its result is not ours to deny.
                outcome = IDEMPOTENCY_CODES.COMMIT_UNKNOWN;
                console.error(
                    "Failed to update document idempotency state:",
                    idempotencyError,
                );
                await markDocumentIdempotencyRecoveryRequired({
                    recordId: idempotencyRecordId as bigint,
                    leaseToken: idempotencyLeaseToken,
                    errorMessage:
                        idempotencyError instanceof Error
                            ? idempotencyError.message
                            : "DOCUMENT_IDEMPOTENCY_RECOVERY_REQUIRED",
                }).catch((recoveryError: unknown) => {
                    console.error(
                        "Failed to mark document idempotency recovery:",
                        recoveryError,
                    );
                });
            });
        }

        if (auditUserId) {
            logAudit("DOCUMENT_GENERATE", auditUserId, {
                outcome: "failure",
                userEmail: auditUserEmail,
                ip: getClientIp(req),
                userAgent: getUserAgent(req),
                requestId: getRequestId(req),
                targetType: "document",
                details: {
                    documentType: auditType,
                    error: getErrorCode(error),
                },
            });
        }
        const response = isPublicApiError(error)
            ? publicErrorResponse(error, error.publicMessage)
            : handleDocumentError(error);
        return outcome ? withIdempotencyOutcome(response, outcome) : response;
    } finally {
        stopHeartbeat?.();
    }
}
