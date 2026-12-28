import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLogicalOperation, type OperationAttempt } from "@/lib/client/upload";
import { json, polyfillFileBuffers, stubServer } from "./fakeServer";

const URL = "/api/generate/contract";
const parse = (body: unknown): string | null =>
    typeof body === "object" && body !== null && "id" in body ? String(body.id) : null;
const form = (fields: Record<string, string | File> = { name: "ก" }): FormData => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.append(key, value);
    return data;
};
const send = (url: string, init: RequestInit, { key }: OperationAttempt) =>
    fetch(url, { ...init, headers: { "Idempotency-Key": key } });

polyfillFileBuffers();
let server: ReturnType<typeof stubServer>;
function mount(userId = "1") {
    return renderHook(
        (props: { userId: string }) =>
            useLogicalOperation<string>({
                userId: props.userId, scope: URL, send, parseSuccess: parse, failureMessage: "ไม่สำเร็จ",
            }),
        { initialProps: { userId } },
    );
}
type Hook = ReturnType<typeof mount>["result"];
const submit = (hook: Hook, content = form()) => act(() => hook.current.submit({ url: URL, content }));
const retry = (hook: Hook) => act(() => hook.current.retry());

beforeEach(() => {
    window.sessionStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    server = stubServer((id) => ({ id }));
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("useLogicalOperation", () => {
    it("starts a new operation after a confirmed success, even with the same content", async () => {
        const { result } = mount();
        expect(await submit(result)).toMatchObject({ phase: "completed", data: "1" });
        expect(await submit(result)).toMatchObject({ phase: "completed", data: "2" });
        expect(new Set(server.keys()).size).toBe(2);
    });

    it("keeps the key and body after a lost response, through a rerender", async () => {
        const { result, rerender } = mount();
        server.script.push("lost");
        expect(await submit(result)).toMatchObject({ phase: "unknown" });
        rerender({ userId: "1" });
        expect(result.current.unresolved).toEqual({ phase: "unknown", detail: null });
        expect(await submit(result)).toEqual({ phase: "completed", data: "1", replayed: true });
        expect(server.stored.size).toBe(1);
        expect(server.attempts[1].body).toBe(server.attempts[0].body);
        expect(result.current.unresolved).toBeNull();
    });

    it.each([
        ["malformed success", () => new Response("{", { status: 200 })],
        ["success without a result", () => json({})],
        ["login page", () => new Response("<html>", { status: 200 })],
        ["plain 500", () => new Response("error", { status: 500 })],
        ["408", () => json({}, 408)],
        ["502", () => new Response(null, { status: 502 })],
        ["504", () => new Response(null, { status: 504 })],
        ["409 from an older server", () => json({ error: "กำลังประมวลผล" }, 409)],
        ["unknown commit", () => json({}, 503, "STORAGE_COMMIT_UNKNOWN")],
    ])("treats a %s as unknown and retries with the same key", async (_name, response) => {
        const { result } = mount();
        server.script.push(response);
        expect(await submit(result)).toMatchObject({ phase: "unknown" });
        expect(server.attempts).toHaveLength(1);
        expect(await retry(result)).toMatchObject({ phase: "completed" });
        expect(new Set(server.keys()).size).toBe(1);
    });

    it.each([
        ["IDEMPOTENCY_IN_PROGRESS", 409, "processing"],
        ["IDEMPOTENCY_RECOVERY_REQUIRED", 503, "recovery_required"],
        ["IDEMPOTENCY_PAYLOAD_MISMATCH", 409, "payload_conflict"],
    ])("keeps the operation on %s without sending anything else", async (code, status, phase) => {
        const { result } = mount();
        server.script.push(() => json({}, status, code), () => json({}, status, code));
        expect(await submit(result)).toMatchObject({ phase });
        expect(server.attempts).toHaveLength(1);
        await submit(result);
        expect(new Set(server.keys()).size).toBe(1);
    });

    it.each([
        ["a recorded rollback", () => json({}, 500, "IDEMPOTENCY_FAILED")],
        ["a refusal before any work", () => json({ error: "ข้อมูลไม่ถูกต้อง" }, 400)],
        ["a rate limit", () => json({ error: "บ่อยเกินไป" }, 429)],
    ])("lets the user edit and resubmit after %s", async (_name, response) => {
        const { result } = mount();
        server.script.push(response);
        expect(await submit(result)).toMatchObject({ phase: "failed", message: expect.any(String) });
        expect(await submit(result, form({ name: "ข" }))).toMatchObject({ phase: "completed" });
        expect(new Set(server.keys()).size).toBe(2);
    });

    it("does not read a refusal as proof once an earlier attempt may have committed", async () => {
        const { result } = mount();
        server.script.push("lost", () => json({ error: "กรุณาเข้าสู่ระบบ" }, 401));
        await submit(result);
        expect(await retry(result)).toEqual({ phase: "unknown", detail: "กรุณาเข้าสู่ระบบ" });
        expect(await retry(result)).toMatchObject({ phase: "completed", replayed: true });
        expect(server.stored.size).toBe(1);
    });

    it("trusts a recorded rollback even after an unknown attempt", async () => {
        const { result } = mount();
        server.script.push(() => new Response(null, { status: 502 }), () => json({}, 409, "IDEMPOTENCY_FAILED"));
        await submit(result);
        expect(await retry(result)).toMatchObject({ phase: "failed" });
        expect(result.current.unresolved).toBeNull();
    });

    it("sends nothing when the form was edited, until the user decides", async () => {
        const { result } = mount();
        server.script.push("lost");
        await submit(result);
        expect(await submit(result, form({ name: "ข" }))).toMatchObject({ phase: "payload_conflict" });
        expect(server.attempts).toHaveLength(1);
        act(() => result.current.startNew());
        expect(await submit(result, form({ name: "ข" }))).toMatchObject({ phase: "completed" });
        expect(server.stored.size).toBe(2);
    });

    it("compares files by content, not by object or name", async () => {
        const file = (text: string) => new File([text], "signature.png", { type: "image/png" });
        const { result } = mount();
        server.script.push("lost");
        await submit(result, form({ file: file("aaaa") }));
        expect(await submit(result, form({ file: file("bbbb") }))).toMatchObject({ phase: "payload_conflict" });
        expect(await submit(result, form({ file: file("aaaa") }))).toMatchObject({ phase: "completed" });
        expect(server.stored.size).toBe(1);
    });

    it("sends once for repeated events in the same turn and during a retry", async () => {
        const { result } = mount();
        const results = await act(() => Promise.all([
            result.current.submit({ url: URL, content: form() }),
            result.current.submit({ url: URL, content: form() }),
            result.current.retry(),
        ]));
        expect(results.map((value) => value?.phase)).toEqual(["completed", undefined, undefined]);
        expect(server.attempts).toHaveLength(1);
    });

    it("cannot be abandoned while a request is running", async () => {
        const { result } = mount();
        let release = (): void => undefined;
        server.script.push((attempt) => new Promise((resolve) => {
            release = () => resolve(server.commit(attempt));
        }));
        await act(async () => {
            const pending = result.current.submit({ url: URL, content: form() });
            await vi.waitFor(() => expect(server.attempts).toHaveLength(1));
            result.current.startNew();
            expect(await result.current.submit({ url: URL, content: form() })).toBeNull();
            release();
            await pending;
        });
        expect(server.attempts).toHaveLength(1);
    });

    it("does not let another account inherit a pending operation", async () => {
        const { result, rerender } = mount();
        server.script.push("lost");
        await submit(result);
        rerender({ userId: "2" });
        expect(result.current.unresolved).toBeNull();
        expect(await retry(result)).toBeNull();
        await submit(result);
        expect(new Set(server.keys()).size).toBe(2);
        rerender({ userId: "1" });
        expect(result.current.unresolved?.phase).toBe("unknown");
    });

    it("warns after a reload, for the same account only, and stores nothing sensitive", async () => {
        const first = mount();
        server.script.push("lost");
        await submit(first.result, form({ name: "ข้อมูลส่วนบุคคล" }));
        const stored = JSON.stringify({ ...window.sessionStorage });
        expect(stored).not.toContain("ข้อมูลส่วนบุคคล");
        expect(stored).not.toContain(server.attempts[0].key);
        expect(window.localStorage).toHaveLength(0);
        first.unmount();

        expect(await submit(mount("2").result)).toMatchObject({ phase: "completed" });
        const { result } = mount();
        expect(await submit(result)).toEqual({ phase: "unverified", detail: null });
        expect(server.attempts).toHaveLength(2);
        act(() => result.current.startNew());
        expect(await submit(result)).toMatchObject({ phase: "completed" });
        expect(window.sessionStorage).toHaveLength(0);
    });

    it("expires the reload warning after a day", async () => {
        window.sessionStorage.setItem(`grant_pending_operation:1:${URL}`, String(Date.now() - 86_400_001));
        expect(await submit(mount().result)).toMatchObject({ phase: "completed" });
    });
});
