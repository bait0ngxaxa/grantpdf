import type { NextResponse } from "next/server";
import {
    idempotencyErrorResponse,
    validationErrorResponse,
} from "@/lib/api/responses";
import {
    EXPECTED_USER_HEADER,
    IDEMPOTENCY_CODES,
} from "@/lib/shared/constants/idempotency";
import { isCanonicalId } from "@/lib/shared/http/id";

function accountMismatchResponse(headers?: HeadersInit): NextResponse {
    console.warn(IDEMPOTENCY_CODES.ACCOUNT_MISMATCH);
    return idempotencyErrorResponse(
        IDEMPOTENCY_CODES.ACCOUNT_MISMATCH,
        403,
        {
            error: "บัญชีที่เข้าสู่ระบบเปลี่ยนไปแล้ว ระบบไม่ได้ดำเนินการตามคำขอนี้ กรุณาโหลดหน้าใหม่ หรือเข้าสู่ระบบด้วยบัญชีเดิม",
        },
        headers,
    );
}

/**
 * Refuses a request that began under another account, before it has any effect.
 * The value never grants access: the session alone decides who is acting.
 * Clients from earlier versions do not send it, so its absence is accepted.
 */
export function refuseUnexpectedUser(
    request: Request,
    sessionUserId: number,
    headers?: HeadersInit,
): NextResponse | null {
    const expected = request.headers.get(EXPECTED_USER_HEADER);
    if (expected === null) return null;
    if (!isCanonicalId(expected)) {
        return validationErrorResponse("รหัสผู้ใช้ของคำขอไม่ถูกต้อง", headers);
    }
    return expected === String(sessionUserId)
        ? null
        : accountMismatchResponse(headers);
}

/** Checks every user that the form names. The form may name none. */
export function refuseUnexpectedFormUser(
    formData: FormData,
    sessionUserId: number,
    headers?: HeadersInit,
): NextResponse | null {
    const isExpected = formData
        .getAll("userId")
        .every((value) => value === "" || value === String(sessionUserId));
    return isExpected ? null : accountMismatchResponse(headers);
}
