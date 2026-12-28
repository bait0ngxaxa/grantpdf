import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchWithUploadRetry } from "@/app/(document)/hooks/uploadRequest";

const fetchMock = vi.fn();
const onUnknown = vi.fn();
const send = () =>
    fetchWithUploadRetry("/api/file-upload", { method: "POST", body: new FormData() },
        { key: "upload-key-123", userId: "7", onUnknownAttempt: onUnknown }, 5_000);
const reply = (status: number, headers: Record<string, string> = {}) =>
    new Response(status === 200 ? "{}" : null, { status, headers });
/** Runs the retry delays without waiting and returns how long they were. */
async function finish(request: Promise<Response>): Promise<{ response: Response; waited: number }> {
    const start = Date.now();
    request.catch(() => undefined);
    await vi.runAllTimersAsync();
    return { response: await request, waited: Date.now() - start };
}

describe("fetchWithUploadRetry", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it.each([408, 429, 500, 502, 503, 504])("retries %i with the same idempotency key", async (status) => {
        fetchMock.mockResolvedValueOnce(reply(status)).mockResolvedValueOnce(reply(200));
        const { response } = await finish(send());
        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        for (const [, init] of fetchMock.mock.calls) {
            expect(new Headers(init.headers).get("Idempotency-Key")).toBe("upload-key-123");
            expect(new Headers(init.headers).get("X-Expected-User-Id")).toBe("7");
        }
        expect(onUnknown).toHaveBeenCalledTimes(status === 429 ? 0 : 1);
    });

    it.each([400, 401, 409, 507])("does not retry %i", async (status) => {
        fetchMock.mockResolvedValue(reply(status));
        expect((await finish(send())).response.status).toBe(status);
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("does not retry a recovery-required response despite its 503 status", async () => {
        fetchMock.mockResolvedValue(reply(503, { "Idempotency-Outcome": "IDEMPOTENCY_RECOVERY_REQUIRED" }));
        await finish(send());
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("still retries a recorded rollback, which is not an unknown attempt", async () => {
        fetchMock.mockResolvedValueOnce(reply(500, { "Idempotency-Outcome": "IDEMPOTENCY_FAILED" })).mockResolvedValueOnce(reply(200));
        expect((await finish(send())).response.status).toBe(200);
        expect(onUnknown).not.toHaveBeenCalled();
    });

    it("stops after three timeouts and reports each as unknown", async () => {
        fetchMock.mockImplementation((_url, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }));
        await expect(finish(send())).rejects.toThrow("UPLOAD_TIMEOUT");
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(onUnknown).toHaveBeenCalledTimes(3);
    });

    it.each([
        ["2", 2_000, 2], ["abc", 500, 2], ["-5", 500, 2], ["0", 500, 2],
        ["Wed, 21 Oct 2099 07:28:00 GMT", 500, 2], ["11", 0, 1], ["999999999", 0, 1], ["Infinity", 0, 1],
    ])("bounds Retry-After %s", async (value, waited, calls) => {
        fetchMock.mockResolvedValueOnce(reply(429, { "Retry-After": value })).mockResolvedValue(reply(200));
        const result = await finish(send());
        expect(fetchMock).toHaveBeenCalledTimes(calls);
        expect(result.waited).toBeGreaterThanOrEqual(waited);
        expect(result.waited).toBeLessThan(waited + 5_100);
    });
});
