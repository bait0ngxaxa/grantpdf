import { vi } from "vitest";

type Handler = (attempt: Attempt) => Response | Promise<Response>;

export interface Attempt {
    url: string;
    method: string;
    key: string;
    body: FormData;
    /** The account whose cookie the browser sends, not the one the page shows. */
    account: string;
    expectedUserId: string | null;
}

export const json = (body: unknown, status = 200, code?: string): Response =>
    new Response(JSON.stringify(code ? { error: "ข้อผิดพลาด", code } : body), {
        status,
        headers: {
            "Content-Type": "application/json",
            ...(code ? { "Idempotency-Outcome": code } : {}),
        },
    });

/**
 * Stands in for the mutation endpoints: one stored result per idempotency key,
 * replayed on repetition. `script` replaces single responses, in order. "lost"
 * stores the result and then drops the connection.
 *
 * `account.current` signs the browser in as a user who may use every project,
 * like a co-owner. Records then belong to that user, as on the real server, and
 * a request that names another expected user is refused.
 */
export function stubServer(respond: (id: number, attempt: Attempt) => unknown) {
    const attempts: Attempt[] = [];
    const stored = new Map<string, unknown>();
    const script: (Handler | "lost")[] = [];
    const account = { current: "" };

    const commit = (attempt: Attempt): Response => {
        const { expectedUserId } = attempt;
        if (attempt.account && expectedUserId !== null && expectedUserId !== attempt.account) {
            return json({}, 403, "OPERATION_ACCOUNT_MISMATCH");
        }
        const record = attempt.account ? `${attempt.account}:${attempt.key}` : attempt.key;
        const replayed = stored.has(record);
        if (!replayed) stored.set(record, respond(stored.size + 1, attempt));
        const response = json(stored.get(record));
        if (replayed) response.headers.set("Idempotent-Replayed", "true");
        return response;
    };

    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit = {}) => {
            const attempt: Attempt = {
                url,
                method: init.method ?? "GET",
                key: new Headers(init.headers).get("Idempotency-Key") ?? "",
                body: init.body as FormData,
                account: account.current,
                expectedUserId: new Headers(init.headers).get("X-Expected-User-Id"),
            };
            attempts.push(attempt);
            if (attempt.method === "DELETE") return json({ success: true });
            const step = script.shift();
            if (step === "lost") {
                commit(attempt);
                throw new TypeError("Failed to fetch");
            }
            return step ? step(attempt) : commit(attempt);
        }),
    );
    return { attempts, stored, script, commit, account, keys: () => attempts.map(({ key }) => key) };
}

/** jsdom files cannot be read as buffers, unlike files in every browser. */
export function polyfillFileBuffers(): void {
    Blob.prototype.arrayBuffer ??= function (this: Blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(this);
        });
    };
}
