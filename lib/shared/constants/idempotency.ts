export const IDEMPOTENCY_HEADERS = {
    PRIMARY: "Idempotency-Key",
    LEGACY: "X-Idempotency-Key",
    /** Set on a response that returns the result of an earlier request. */
    REPLAYED: "Idempotent-Replayed",
    /** Carries an IDEMPOTENCY_CODES value on every failure whose outcome is known. */
    OUTCOME: "Idempotency-Outcome",
} as const;

/**
 * Names the account that started an operation. The server compares it with the
 * session and never uses it to decide who is acting.
 */
export const EXPECTED_USER_HEADER = "X-Expected-User-Id";

/**
 * What a failure says about the operation behind the key. Clients act on these,
 * never on the HTTP status or the Thai message alone.
 */
export const IDEMPOTENCY_CODES = {
    IN_PROGRESS: "IDEMPOTENCY_IN_PROGRESS",
    PAYLOAD_MISMATCH: "IDEMPOTENCY_PAYLOAD_MISMATCH",
    /** Rolled back. Nothing was stored, so a new operation is safe. */
    FAILED: "IDEMPOTENCY_FAILED",
    RECOVERY_REQUIRED: "IDEMPOTENCY_RECOVERY_REQUIRED",
    /** The change may have been stored. Only the same key may be retried. */
    COMMIT_UNKNOWN: "STORAGE_COMMIT_UNKNOWN",
    /** Refused before any work, because another account is signed in now. */
    ACCOUNT_MISMATCH: "OPERATION_ACCOUNT_MISMATCH",
} as const;

export type IdempotencyCode =
    (typeof IDEMPOTENCY_CODES)[keyof typeof IDEMPOTENCY_CODES];

/** An uploaded attachment is gone, so the client must not submit its ID again. */
export const ATTACHMENT_UNAVAILABLE_CODE = "ATTACHMENT_UNAVAILABLE";

export const IDEMPOTENCY_MESSAGES = {
    REQUIRED_KEY: "กรุณาระบุ Idempotency-Key ที่ถูกต้อง",
} as const;

export const IDEMPOTENCY = {
    LEASE_DURATION_MS: 5 * 60 * 1000,
    LEASE_HEARTBEAT_INTERVAL_MS: 60 * 1000,
} as const;
