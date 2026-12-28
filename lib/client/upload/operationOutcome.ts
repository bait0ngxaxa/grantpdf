import {
    IDEMPOTENCY_CODES,
    IDEMPOTENCY_HEADERS,
} from "@/lib/shared/constants";

/** States in which the original request and its key must be kept. */
export type UnresolvedPhase =
    | "unknown"
    | "processing"
    | "recovery_required"
    | "payload_conflict"
    /** Another account is signed in, so only the original one can check. */
    | "account_mismatch"
    /** Held by another form or an earlier page, so it cannot be replayed here. */
    | "unverified"
    /** As above, but the main request was not sent when this was read. */
    | "preparation_unverified";

export type OperationResult<T> =
    | { phase: "completed"; data: T; replayed: boolean }
    /** Nothing was stored. The next submission is a new operation. */
    | { phase: "failed"; message: string; code: string | null }
    | { phase: UnresolvedPhase; detail: string | null };

const PHASE_BY_CODE: Readonly<Record<string, UnresolvedPhase | "failed">> = {
    [IDEMPOTENCY_CODES.IN_PROGRESS]: "processing",
    [IDEMPOTENCY_CODES.PAYLOAD_MISMATCH]: "payload_conflict",
    [IDEMPOTENCY_CODES.RECOVERY_REQUIRED]: "recovery_required",
    [IDEMPOTENCY_CODES.COMMIT_UNKNOWN]: "unknown",
    [IDEMPOTENCY_CODES.FAILED]: "failed",
    [IDEMPOTENCY_CODES.ACCOUNT_MISMATCH]: "account_mismatch",
};

/**
 * Refusals sent before any work starts. 408 can follow a processed body, and
 * 409 without a code comes from a server that predates the outcome codes.
 */
function isRefusedBeforeWork(status: number): boolean {
    return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

/** Judges one failed attempt from its headers, without reading the body. */
export function isUnknownOutcome(response: Response): boolean {
    if (response.ok) return false;
    const code = response.headers.get(IDEMPOTENCY_HEADERS.OUTCOME);
    // Another account's refusal stored nothing, whatever came before it.
    if (code === IDEMPOTENCY_CODES.ACCOUNT_MISMATCH) return false;
    if (code) return PHASE_BY_CODE[code] !== "failed";
    return !isRefusedBeforeWork(response.status);
}

function readString(value: unknown, key: string): string | null {
    if (typeof value !== "object" || value === null) return null;
    const field: unknown = Reflect.get(value, key);
    return typeof field === "string" && field ? field : null;
}

/**
 * @param parse Returns null unless the body is a usable success response.
 * @param uncertain An earlier attempt with this key may have been stored. A
 * refusal of the latest attempt then says nothing about the operation.
 */
export async function readOperationResult<T>(
    response: Response,
    parse: (body: unknown) => T | null,
    uncertain: boolean,
    fallbackMessage: string,
): Promise<OperationResult<T>> {
    const body: unknown = await response.json().catch(() => null);

    if (response.ok) {
        const data = parse(body);
        return data === null
            ? { phase: "unknown", detail: null }
            : {
                  phase: "completed",
                  data,
                  replayed:
                      response.headers.get(IDEMPOTENCY_HEADERS.REPLAYED) ===
                      "true",
              };
    }

    const message = readString(body, "error");
    const bodyCode = readString(body, "code");
    const failed = {
        phase: "failed",
        message: message ?? fallbackMessage,
        code: bodyCode,
    } as const;
    const code =
        response.headers.get(IDEMPOTENCY_HEADERS.OUTCOME) ?? bodyCode;
    const phase = code ? PHASE_BY_CODE[code] : undefined;
    if (phase === "failed") return failed;
    if (phase === "account_mismatch" && !uncertain) return failed;
    if (phase) return { phase, detail: null };

    if (!isRefusedBeforeWork(response.status)) {
        return { phase: "unknown", detail: null };
    }
    return uncertain ? { phase: "unknown", detail: message } : failed;
}

async function isSameValue(
    left: FormDataEntryValue,
    right: FormDataEntryValue,
): Promise<boolean> {
    if (typeof left === "string" || typeof right === "string") {
        return left === right;
    }
    if (left === right) return true;
    if (
        left.name !== right.name ||
        left.type !== right.type ||
        left.size !== right.size
    ) {
        return false;
    }
    try {
        const [a, b] = (
            await Promise.all([left.arrayBuffer(), right.arrayBuffer()])
        ).map((buffer) => new Uint8Array(buffer));
        return a.every((byte, index) => byte === b[index]);
    } catch {
        // A file that can no longer be read cannot be shown to be the same.
        return false;
    }
}

/** Tells an unchanged form from an edited one, including file contents. */
export async function isSameFormData(
    left: FormData,
    right: FormData,
): Promise<boolean> {
    const a = [...left.entries()];
    const b = [...right.entries()];
    if (a.length !== b.length) return false;
    for (const [index, [name, value]] of a.entries()) {
        if (name !== b[index][0]) return false;
        if (!(await isSameValue(value, b[index][1]))) return false;
    }
    return true;
}
