import { NextResponse } from "next/server";
import {
    failDocumentIdempotency,
    getRequestIdempotencyKey,
    startDocumentIdempotency,
    type DocumentType as IdempotentDocumentType,
} from "@/lib/services/documentIdempotencyService";
import {
    IDEMPOTENCY_CODES,
    IDEMPOTENCY_HEADERS,
    IDEMPOTENCY_MESSAGES,
} from "@/lib/shared/constants";
import { idempotencyErrorResponse } from "@/lib/api/responses";

type StartUploadIdempotencyResult =
    | { type: "started"; recordId: bigint; leaseToken: string }
    | { type: "response"; response: NextResponse };

export async function startUploadIdempotency(
    request: Request,
    userId: number,
    documentType: IdempotentDocumentType,
    requestHash: string,
): Promise<StartUploadIdempotencyResult> {
    const idempotencyKey = getRequestIdempotencyKey(request);
    if (!idempotencyKey) {
        return {
            type: "response",
            response: NextResponse.json(
                { error: IDEMPOTENCY_MESSAGES.REQUIRED_KEY },
                { status: 400 },
            ),
        };
    }

    const result = await startDocumentIdempotency({
        userId,
        documentType,
        idempotencyKey,
        requestHash,
        retryFailed: true,
    });
    if (result.type === "started") return result;

    if (result.type === "payload_mismatch") {
        return {
            type: "response",
            response: idempotencyErrorResponse(
                IDEMPOTENCY_CODES.PAYLOAD_MISMATCH,
                409,
                {
                    error:
                        "Idempotency-Key นี้ถูกใช้กับข้อมูลอัปโหลดอื่นแล้ว กรุณาใช้ key ใหม่",
                },
            ),
        };
    }

    if (result.type === "replay") {
        return {
            type: "response",
            response: NextResponse.json(result.replay.responseBody, {
                status: result.replay.statusCode,
                headers: { [IDEMPOTENCY_HEADERS.REPLAYED]: "true" },
            }),
        };
    }

    if (result.type === "recovery_required") {
        return {
            type: "response",
            response: idempotencyErrorResponse(
                IDEMPOTENCY_CODES.RECOVERY_REQUIRED,
                503,
                {
                    error: "คำขอนี้สร้างผลลัพธ์แล้วและอยู่ระหว่างการกู้คืน กรุณาติดต่อผู้ดูแลระบบ",
                    recoveryRequired: true,
                },
            ),
        };
    }

    return {
        type: "response",
        response: idempotencyErrorResponse(
            result.type === "failed"
                ? IDEMPOTENCY_CODES.FAILED
                : IDEMPOTENCY_CODES.IN_PROGRESS,
            409,
            { error: "คำขออัปโหลดนี้กำลังดำเนินการหรือไม่สามารถลองซ้ำด้วย key เดิมได้" },
        ),
    };
}

export async function failUploadIdempotency(
    recordId: bigint,
    leaseToken: string,
    error: unknown,
): Promise<void> {
    const errorMessage = error instanceof Error ? error.message : "UPLOAD_FAILED";
    await failDocumentIdempotency({ recordId, leaseToken, errorMessage });
}
