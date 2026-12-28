"use client";

import {
    EXPECTED_USER_HEADER,
    FILE_UPLOAD,
    IDEMPOTENCY_CODES,
    IDEMPOTENCY_HEADERS,
} from "@/lib/shared/constants";
import { isCanonicalId } from "@/lib/shared/http/id";
import { isUnknownOutcome } from "./operationOutcome";

const UPLOAD_TIMEOUT_ERROR_NAME = "UploadTimeoutError";
const UPLOAD_TIMEOUT_ERROR_MESSAGE = "UPLOAD_TIMEOUT";
const RETRYABLE_UPLOAD_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** Fixed when an operation starts and sent with every one of its attempts. */
export interface OperationIdentity {
    key: string;
    /** The account that started the operation, not the one signed in now. */
    userId: string;
}

export interface OperationAttempt extends OperationIdentity {
    /** False once another operation has replaced this one. */
    isCurrent?: () => boolean;
    /** Called for every attempt that may have been stored. */
    onUnknownAttempt?: () => void;
}

function createUploadTimeoutError(): Error {
    const error = new Error(UPLOAD_TIMEOUT_ERROR_MESSAGE);
    error.name = UPLOAD_TIMEOUT_ERROR_NAME;
    return error;
}

export function isUploadTimeoutError(error: unknown): boolean {
    return (
        error instanceof Error &&
        error.name === UPLOAD_TIMEOUT_ERROR_NAME &&
        error.message === UPLOAD_TIMEOUT_ERROR_MESSAGE
    );
}

export function createUploadIdempotencyKey(): string {
    return crypto.randomUUID();
}

export function withUploadIdempotencyKey(
    init: RequestInit,
    { key, userId }: OperationIdentity,
): RequestInit {
    if (!isCanonicalId(userId)) throw new Error("EXPECTED_USER_ID_INVALID");
    const headers = new Headers(init.headers);
    headers.set(IDEMPOTENCY_HEADERS.PRIMARY, key);
    headers.set(EXPECTED_USER_HEADER, userId);
    return { ...init, headers };
}

export async function fetchWithUploadTimeout(
    input: RequestInfo | URL,
    init: RequestInit,
    timeoutMs: number = FILE_UPLOAD.TIMEOUT_MS,
): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);

    try {
        return await fetch(input, { ...init, signal: controller.signal });
    } catch (error) {
        if (timedOut) throw createUploadTimeoutError();
        throw error;
    } finally {
        clearTimeout(timeoutId);
    }
}

function isRetryableUploadError(error: unknown): boolean {
    return isUploadTimeoutError(error) || error instanceof TypeError;
}

/** Returns null when the server asks for a longer wait than the UI may hold. */
function getRetryDelayMs(
    response: Response | null,
    attempt: number,
): number | null {
    const retryAfter = response?.headers.get("Retry-After");
    const retryAfterMs = retryAfter ? Number(retryAfter) * 1_000 : Number.NaN;
    if (retryAfterMs > FILE_UPLOAD.RETRY_AFTER_MAX_MS) return null;
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return retryAfterMs;

    return Math.min(
        FILE_UPLOAD.RETRY_BASE_DELAY_MS * 2 ** attempt,
        FILE_UPLOAD.RETRY_MAX_DELAY_MS,
    );
}

function isRetryableResponse(response: Response): boolean {
    return (
        RETRYABLE_UPLOAD_STATUSES.has(response.status) &&
        response.headers.get(IDEMPOTENCY_HEADERS.OUTCOME) !==
            IDEMPOTENCY_CODES.RECOVERY_REQUIRED
    );
}

function waitForRetry(delayMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/**
 * Retries with one key and one expected user. onUnknownAttempt matters because
 * the final response describes only the last attempt.
 */
export async function fetchWithUploadRetry(
    input: RequestInfo | URL,
    init: RequestInit,
    { isCurrent = () => true, onUnknownAttempt, ...identity }: OperationAttempt,
    timeoutMs: number = FILE_UPLOAD.TIMEOUT_MS,
): Promise<Response> {
    const requestInit = withUploadIdempotencyKey(init, identity);

    for (let attempt = 0; attempt < FILE_UPLOAD.RETRY_MAX_ATTEMPTS; attempt += 1) {
        try {
            const response = await fetchWithUploadTimeout(input, requestInit, timeoutMs);
            if (isUnknownOutcome(response)) onUnknownAttempt?.();
            const delayMs = getRetryDelayMs(response, attempt);
            const shouldRetry =
                isRetryableResponse(response) &&
                delayMs !== null &&
                attempt < FILE_UPLOAD.RETRY_MAX_ATTEMPTS - 1;
            if (!shouldRetry) return response;
            await waitForRetry(delayMs);
            if (!isCurrent()) return response;
        } catch (error) {
            onUnknownAttempt?.();
            const shouldRetry =
                isRetryableUploadError(error) &&
                attempt < FILE_UPLOAD.RETRY_MAX_ATTEMPTS - 1;
            if (!shouldRetry) throw error;
            await waitForRetry(
                getRetryDelayMs(null, attempt) ?? FILE_UPLOAD.RETRY_MAX_DELAY_MS,
            );
            if (!isCurrent()) throw error;
        }
    }

    throw new Error("UPLOAD_RETRY_EXHAUSTED");
}

/** Automatic retries for useLogicalOperation, all under the operation's key. */
export function sendUploadRequest(
    url: string,
    init: RequestInit,
    attempt: OperationAttempt,
): Promise<Response> {
    return fetchWithUploadRetry(url, init, attempt);
}
