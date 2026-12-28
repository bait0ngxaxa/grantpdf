import { NextResponse } from "next/server";
import {
    IDEMPOTENCY_HEADERS,
    type IdempotencyCode,
} from "@/lib/shared/constants/idempotency";
import { isPublicApiError, toPublicApiError } from "@/lib/shared/http/apiError";

interface RateLimitedResponseInput {
    retryAfter?: number;
    unavailable?: boolean;
    headers: HeadersInit;
}

export function validationErrorResponse(
    message: string,
    headers?: HeadersInit,
): NextResponse {
    return NextResponse.json({ error: message }, { status: 400, headers });
}

export function unauthorizedResponse(
    message: string = "กรุณาเข้าสู่ระบบ",
    headers?: HeadersInit,
): NextResponse {
    return NextResponse.json({ error: message }, { status: 401, headers });
}

export function rateLimitUnavailableResponse(
    headers: HeadersInit,
    message: string = "ระบบป้องกันการใช้งานไม่พร้อมใช้งาน กรุณาลองใหม่อีกครั้ง",
): NextResponse {
    return NextResponse.json(
        { error: message },
        { status: 503, headers },
    );
}

export function rateLimitExceededResponse(
    result: RateLimitedResponseInput,
    message: string,
): NextResponse {
    if (result.unavailable) {
        return rateLimitUnavailableResponse(result.headers);
    }

    const body =
        result.retryAfter === undefined
            ? { error: message }
            : { error: message, retryAfter: result.retryAfter };

    return NextResponse.json(
        body,
        { status: 429, headers: result.headers },
    );
}

export function publicErrorResponse(
    error: unknown,
    fallbackMessage: string,
): NextResponse {
    const mappedError = toPublicApiError(error, fallbackMessage);
    return NextResponse.json(
        {
            error: mappedError.publicMessage,
            ...(mappedError.code === undefined
                ? {}
                : { code: mappedError.code }),
        },
        { status: mappedError.status },
    );
}

/** Refuses a request because of the recorded state of its idempotency key. */
export function idempotencyErrorResponse(
    code: IdempotencyCode,
    status: number,
    body: { error: string; recoveryRequired?: true },
    headers?: HeadersInit,
): NextResponse {
    return withIdempotencyOutcome(
        NextResponse.json({ ...body, code }, { status, headers }),
        code,
    );
}

/** Adds the outcome without touching a body that older clients already read. */
export function withIdempotencyOutcome<T extends Response>(
    response: T,
    code: IdempotencyCode,
): T {
    response.headers.set(IDEMPOTENCY_HEADERS.OUTCOME, code);
    return response;
}

/** Expected refusals keep their message. Anything else is logged, not exposed. */
export function adminProjectErrorResponse(
    error: unknown,
    fallbackMessage: string,
): NextResponse {
    if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
        return NextResponse.json({ error: "ไม่พบโครงการ" }, { status: 404 });
    }
    if (!isPublicApiError(error)) {
        console.error("Error saving admin project:", error);
    }
    return publicErrorResponse(error, fallbackMessage);
}
