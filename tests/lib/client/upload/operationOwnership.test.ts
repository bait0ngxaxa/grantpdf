import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendDocumentRequest } from "@/app/(document)/hooks/documentRequest";
import { sendUploadRequest, useLogicalOperation } from "@/lib/client/upload";
import { FILE_UPLOAD } from "@/lib/shared/constants";
import { json, stubServer, type Attempt } from "./fakeServer";

const URL = "/api/generate/approval";
const PREFIX = "grant_pending_operation:";
const parse = (body: unknown): string | null =>
    typeof body === "object" && body !== null && "id" in body ? String(body.id) : null;
const form = (name = "ก"): FormData => {
    const data = new FormData();
    data.append("name", name);
    return data;
};
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });
    return { promise, resolve, reject };
}

let server: ReturnType<typeof stubServer>;
function mount({ userId = "1", scope = URL, send = sendDocumentRequest as typeof sendUploadRequest } = {}) {
    return renderHook(
        (props: { userId: string; scope: string }) =>
            useLogicalOperation<string>({ ...props, send, parseSuccess: parse, failureMessage: "ไม่สำเร็จ" }),
        { initialProps: { userId, scope } },
    );
}
type View = ReturnType<typeof mount>;
type Request = Parameters<View["result"]["current"]["submit"]>[0];
const submit = (view: View, request: Partial<Request> = {}) =>
    act(() => view.result.current.submit({ url: URL, content: form(), ...request }));
const startNew = (view: View) => act(() => view.result.current.startNew());
const phase = (view: View) => view.result.current.unresolved?.phase;
const marker = (id = `1:${URL}`) => window.sessionStorage.getItem(PREFIX + id);

/** Starts a submission and leaves it waiting for `gate`. */
function begin(view: View, request: Partial<Request> = {}) {
    let running!: ReturnType<View["result"]["current"]["submit"]>;
    act(() => {
        running = view.result.current.submit({ url: URL, content: form(), ...request });
        running.catch(() => undefined);
    });
    return async (open: () => void): Promise<void> => {
        await act(async () => {
            open();
            await running.catch(() => undefined);
        });
    };
}
/** Queues a response that the server has decided but not delivered yet. */
function delay(decide: (attempt: Attempt) => Response = (attempt) => server.commit(attempt)) {
    const gate = deferred<void>();
    server.script.push(async (attempt) => {
        const response = decide(attempt);
        await gate.promise;
        return response;
    });
    return gate;
}

function blockStorage(...methods: ("getItem" | "setItem" | "removeItem")[]): void {
    for (const method of methods) {
        vi.spyOn(Storage.prototype, method).mockImplementation(() => {
            throw new DOMException("denied", "SecurityError");
        });
    }
}

beforeEach(() => {
    window.sessionStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(FILE_UPLOAD as { RETRY_BASE_DELAY_MS: number }, "RETRY_BASE_DELAY_MS", "get").mockReturnValue(1);
    server = stubServer((id) => ({ id }));
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("account that owns an operation", () => {
    beforeEach(() => {
        server.account.current = "1";
    });

    it("refuses a retry after another account signs in, and replays for the original one", async () => {
        const view = mount({ send: sendUploadRequest });
        server.script.push("lost", "lost", "lost");
        expect(await submit(view)).toMatchObject({ phase: "unknown" });
        const before = marker();

        server.account.current = "2";
        const attempts = server.attempts.length;
        for (const again of [() => submit(view), () => act(() => view.result.current.retry())]) {
            expect(await again()).toEqual({ phase: "account_mismatch", detail: null });
        }
        expect(server.attempts).toHaveLength(attempts + 2);
        expect(server.stored.size).toBe(1);
        expect(marker()).toContain(JSON.parse(String(before)).operationToken);
        expect(phase(view)).toBe("account_mismatch");

        server.account.current = "1";
        expect(await act(() => view.result.current.retry())).toEqual({ phase: "completed", data: "1", replayed: true });
        expect(new Set(server.keys()).size).toBe(1);
        expect(new Set(server.attempts.map(({ body }) => body)).size).toBe(1);
        expect(server.stored.size).toBe(1);
    });

    it("stops when the account changes between automatic attempts", async () => {
        const view = mount({ send: sendUploadRequest });
        server.script.push((attempt) => {
            server.commit(attempt);
            server.account.current = "2";
            throw new TypeError("Failed to fetch");
        });
        expect(await submit(view)).toMatchObject({ phase: "account_mismatch" });
        expect(server.attempts).toHaveLength(2);
        expect(server.stored.size).toBe(1);
        expect(marker()).not.toBeNull();
    });

    it("keeps the first identity when the account changes during preparation", async () => {
        const view = mount();
        const body = deferred<FormData>();
        const finish = begin(view, { prepareBody: () => body.promise });
        await finish(() => {
            server.account.current = "2";
            body.resolve(form());
        });
        expect(server.attempts.map(({ expectedUserId }) => expectedUserId)).toEqual(["1"]);
        expect(server.stored.size).toBe(0);
    });

    it("reports a refusal that stored nothing as an ordinary failure", async () => {
        const view = mount();
        server.account.current = "2";
        expect(await submit(view)).toMatchObject({ phase: "failed", code: "OPERATION_ACCOUNT_MISMATCH" });
        expect(marker()).toBeNull();
        expect(server.stored.size).toBe(0);
    });

    it.each(["", "abc", "1.5", "-1", "01", "9007199254740993"])("sends nothing without a usable user ID (%s)", async (userId) => {
        const view = mount({ userId });
        expect(await submit(view)).toMatchObject({ phase: "failed" });
        expect(server.attempts).toHaveLength(0);
        expect(window.sessionStorage).toHaveLength(0);
    });
});

describe("ownership during preparation", () => {
    it("blocks a remounted form while the first one is still preparing", async () => {
        const first = mount();
        const body = deferred<FormData>();
        const finish = begin(first, { prepareBody: () => body.promise });
        first.unmount();

        const second = mount();
        expect(await submit(second)).toMatchObject({ phase: "preparation_unverified" });
        expect(server.attempts).toHaveLength(0);
        await finish(() => body.resolve(form()));
        expect(server.stored.size).toBe(1);
        expect(marker()).toBeNull();
        // The first operation finished meanwhile. Only the user may decide to add another.
        expect(await submit(second)).toMatchObject({ phase: "unverified" });
        expect(server.stored.size).toBe(1);
        startNew(second);
        expect(await submit(second)).toMatchObject({ phase: "completed", data: "2" });
    });

    it("lets only one of two mounted forms submit", async () => {
        const [first, second] = [mount(), mount()];
        const results = await act(() => Promise.all([first, second].map((view) =>
            view.result.current.submit({ url: URL, content: form(), prepareBody: async () => form() }))));
        expect(results.map((result) => result?.phase)).toEqual(["completed", "preparation_unverified"]);
        expect(server.stored.size).toBe(1);
    });

    it("never prepares twice for a double submit", async () => {
        const view = mount();
        const prepareBody = vi.fn(async () => form());
        await act(() => Promise.all([1, 2].map(() =>
            view.result.current.submit({ url: URL, content: form(), prepareBody }))));
        expect(prepareBody).toHaveBeenCalledOnce();
        expect(server.attempts).toHaveLength(1);
    });

    it.each([{ scope: "/api/generate/tor" }, { userId: "2" }])("leaves %o independent", async (other) => {
        const first = mount();
        const body = deferred<FormData>();
        const finish = begin(first, { prepareBody: () => body.promise });
        expect(await submit(mount(other))).toMatchObject({ phase: "completed" });
        expect(marker()).not.toBeNull();
        await finish(() => body.resolve(form()));
        expect(server.stored.size).toBe(2);
    });

    it("does not send or touch the marker after an explicit replacement", async () => {
        const first = mount();
        const body = deferred<FormData>();
        let isCurrent: (() => boolean) | undefined;
        const finish = begin(first, {
            prepareBody: (check) => {
                isCurrent = check;
                return body.promise;
            },
        });
        const second = mount();
        await submit(second);
        expect(isCurrent?.()).toBe(true);
        startNew(second);
        expect(isCurrent?.()).toBe(false);
        server.script.push("lost");
        await submit(second);
        const held = marker();

        await finish(() => body.resolve(form("เก่า")));
        expect(marker()).toBe(held);
        expect(server.attempts).toHaveLength(1);
        expect(phase(first)).toBe("unverified");
        expect(phase(second)).toBe("unknown");
        expect(await act(() => second.result.current.retry())).toMatchObject({ phase: "completed", replayed: true });
    });

    it("frees the form when preparation failed before anything could be stored", async () => {
        const view = mount();
        const request = { prepareBody: () => Promise.reject(new Error("PREPARE")), preparationMayHaveStored: () => false };
        await expect(submit(view, request)).rejects.toThrow("PREPARE");
        expect(marker()).toBeNull();
        expect(await submit(mount())).toMatchObject({ phase: "completed" });
    });

    it("keeps a warning, but not a block, when preparation may have stored something", async () => {
        const view = mount();
        const request = { prepareBody: () => Promise.reject(new Error("PREPARE")), preparationMayHaveStored: () => true };
        for (let index = 0; index < 3; index += 1) {
            await expect(submit(view, request)).rejects.toThrow("PREPARE");
        }
        expect(server.attempts).toHaveLength(0);
        expect(await submit(mount())).toMatchObject({ phase: "preparation_unverified" });
        // Nothing was sent, so the same form may still change its content.
        expect(await submit(view, { content: form("ข"), prepareBody: async () => form("ข") })).toMatchObject({ phase: "completed" });
        expect(server.stored.size).toBe(1);
        expect(marker()).toBeNull();
    });
});

describe("markers from elsewhere", () => {
    it("warns about an unexpired marker of an earlier version until the user decides", async () => {
        window.sessionStorage.setItem(`${PREFIX}1:${URL}`, String(Date.now() - 1_000));
        const view = mount();
        for (let index = 0; index < 2; index += 1) {
            expect(await submit(view)).toMatchObject({ phase: "unverified" });
        }
        expect(server.attempts).toHaveLength(0);
        startNew(view);
        expect(await submit(view)).toMatchObject({ phase: "completed" });
    });

    it("protects a remounted form, without locking it, when storage is blocked", async () => {
        blockStorage("getItem", "setItem", "removeItem");
        const first = mount();
        server.script.push("lost");
        await submit(first);
        first.unmount();
        const second = mount();
        expect(await submit(second)).toMatchObject({ phase: "unverified" });
        startNew(second);
        expect(await submit(second)).toMatchObject({ phase: "completed" });
        expect(await submit(second)).toMatchObject({ phase: "completed" });
    });
});

describe("storage that fails after the marker was written", () => {
    it.each([[["getItem"]], [["getItem", "setItem", "removeItem"]]] as const)("still warns a remounted form (%j)", async (methods) => {
        const first = mount();
        server.script.push("lost");
        await submit(first);
        first.unmount();
        blockStorage(...methods);
        const second = mount();
        expect(await submit(second)).toMatchObject({ phase: "unverified" });
        expect(server.stored.size).toBe(1);
        startNew(second);
        expect(await submit(second)).toMatchObject({ phase: "completed" });
        expect(await submit(second)).toMatchObject({ phase: "completed" });
    });

    it("does not stop the operation that is running", async () => {
        const view = mount({ send: sendUploadRequest });
        server.script.push(() => {
            blockStorage("getItem");
            return new Response(null, { status: 502 });
        });
        expect(await submit(view)).toMatchObject({ phase: "completed" });
        expect(server.attempts).toHaveLength(2);
        expect(await submit(mount())).toMatchObject({ phase: "completed" });
    });
});

describe("late results of a replaced operation", () => {
    /** A is stored with its response in flight. B then replaces it and loses its response. */
    async function replace(late: (attempt: Attempt) => Response) {
        const first = mount();
        const gate = delay(late);
        const finish = begin(first);
        await vi.waitFor(() => expect(server.attempts).toHaveLength(1));
        const second = mount();
        expect(await submit(second)).toMatchObject({ phase: "unverified" });
        startNew(second);
        server.script.push("lost");
        expect(await submit(second)).toMatchObject({ phase: "unknown" });
        return { first, second, held: marker(), finish: () => finish(() => gate.resolve()) };
    }

    it.each([
        ["success", (attempt: Attempt) => server.commit(attempt)],
        ["confirmed failure", () => json({}, 500, "IDEMPOTENCY_FAILED")],
        ["unknown outcome", () => json({}, 503, "STORAGE_COMMIT_UNKNOWN")],
    ])("a delayed %s leaves the newer marker alone", async (_name, late) => {
        const { second, held, finish } = await replace(late);
        await finish();
        expect(held).not.toBeNull();
        expect(marker()).toBe(held);
        expect(phase(second)).toBe("unknown");

        const stored = server.stored.size;
        expect(await submit(mount())).toMatchObject({ phase: "unverified" });
        expect(server.stored.size).toBe(stored);
    });

    it("cannot retry over the newer operation", async () => {
        const { first, held, finish } = await replace(() => json({}, 503, "STORAGE_COMMIT_UNKNOWN"));
        await finish();
        const attempts = server.attempts.length;
        expect(await act(() => first.result.current.retry())).toMatchObject({ phase: "unverified" });
        expect(server.attempts).toHaveLength(attempts);
        expect(marker()).toBe(held);
    });

    /** A fails without being stored. The user then gives it up in another form. */
    async function giveUp(send = sendDocumentRequest as typeof sendUploadRequest) {
        const first = mount({ send });
        server.script.push(() => json({}, 503, "STORAGE_COMMIT_UNKNOWN"));
        expect(await submit(first)).toMatchObject({ phase: "unknown" });
        const second = mount();
        expect(await submit(second)).toMatchObject({ phase: "unverified" });
        startNew(second);
        return { first, second };
    }
    const again = [
        ["retry", (view: View) => act(() => view.result.current.retry())],
        ["submit", (view: View) => submit(view)],
    ] as const;

    it.each(again)("cannot come back by %s after its replacement completed", async (_name, resend) => {
        const { first, second } = await giveUp();
        expect(await submit(second)).toMatchObject({ phase: "completed" });
        expect(marker()).toBeNull();
        for (let index = 0; index < 2; index += 1) {
            expect(await resend(first)).toMatchObject({ phase: "unverified" });
        }
        expect(server.attempts).toHaveLength(2);
        expect(server.stored.size).toBe(1);
        expect(marker()).toBeNull();

        // Only a deliberate new operation, under a new key, may follow.
        startNew(first);
        expect(await submit(first)).toMatchObject({ phase: "completed" });
        expect(new Set(server.keys()).size).toBe(3);
    });

    it.each(again)("cannot come back by %s after its replacement failed", async (_name, resend) => {
        const { first, second } = await giveUp();
        server.script.push(() => json({ error: "ข้อมูลไม่ถูกต้อง" }, 400));
        expect(await submit(second)).toMatchObject({ phase: "failed" });
        expect(await resend(first)).toMatchObject({ phase: "unverified" });
        expect(server.attempts).toHaveLength(2);
    });

    it.each(again)("cannot come back by %s once given up, even before a replacement starts", async (_name, resend) => {
        const { first } = await giveUp();
        expect(await resend(first)).toMatchObject({ phase: "unverified" });
        expect(server.attempts).toHaveLength(1);
    });

    it("cannot resume a failed preparation after its replacement completed", async () => {
        const first = mount();
        const failing = { prepareBody: () => Promise.reject(new Error("PREPARE")), preparationMayHaveStored: () => true };
        await expect(submit(first, failing)).rejects.toThrow("PREPARE");
        const second = mount();
        await submit(second);
        startNew(second);
        await submit(second);
        const prepareBody = vi.fn(async () => form());
        expect(await submit(first, { prepareBody })).toMatchObject({ phase: "unverified" });
        expect(prepareBody).not.toHaveBeenCalled();
        expect(server.stored.size).toBe(1);
    });

    it.each([false, true])("cannot come back when storage fails later (%s)", async (fails) => {
        const { first, second } = await giveUp();
        if (fails) blockStorage("getItem", "setItem", "removeItem");
        expect(await submit(second)).toMatchObject({ phase: "completed" });
        expect(await act(() => first.result.current.retry())).toMatchObject({ phase: "unverified" });
        expect(server.stored.size).toBe(1);
    });

    describe("after a day", () => {
        beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
        afterEach(() => vi.useRealTimers());
        const wait = () => vi.setSystemTime(Date.now() + 86_400_001);

        it("may still be checked under its own key while nothing replaced it", async () => {
            const view = mount();
            server.script.push("lost");
            await submit(view);
            wait();
            expect(await act(() => view.result.current.retry())).toMatchObject({ phase: "completed", replayed: true });
            expect(server.stored.size).toBe(1);
        });

        it("cannot come back when another operation took the expired scope", async () => {
            const first = mount();
            server.script.push(() => json({}, 503, "STORAGE_COMMIT_UNKNOWN"));
            await submit(first);
            wait();
            expect(await submit(mount())).toMatchObject({ phase: "completed" });
            expect(await act(() => first.result.current.retry())).toMatchObject({ phase: "unverified" });
            expect(server.stored.size).toBe(1);
        });

        it("cannot come back when its warning was dismissed after it expired", async () => {
            const first = mount();
            server.script.push(() => json({}, 503, "STORAGE_COMMIT_UNKNOWN"));
            await submit(first);
            const second = mount();
            await submit(second);
            wait();
            startNew(second);
            expect(await act(() => first.result.current.retry())).toMatchObject({ phase: "unverified" });
            expect(server.attempts).toHaveLength(1);
        });
    });

    it("cannot dismiss the newer operation before showing it", async () => {
        const { first, second, held, finish } = await replace(() => json({}, 503, "STORAGE_COMMIT_UNKNOWN"));
        await finish();
        startNew(first);
        expect(marker()).toBe(held);
        expect(phase(first)).toBe("unverified");
        startNew(first);
        expect(marker()).toBeNull();
        expect(phase(second)).toBe("unknown");
    });

    it("shows the new state when preparation turned into a sent request", async () => {
        const first = mount();
        const body = deferred<FormData>();
        const finish = begin(first, { prepareBody: () => body.promise });
        const second = mount();
        expect(await submit(second)).toMatchObject({ phase: "preparation_unverified" });
        server.script.push("lost");
        await finish(() => body.resolve(form()));
        const held = marker();
        startNew(second);
        expect(marker()).toBe(held);
        expect(phase(second)).toBe("unverified");
    });

    it("stops the automatic attempts of the replaced operation", async () => {
        const first = mount({ send: sendUploadRequest });
        const gate = delay(() => new Response(null, { status: 502 }));
        const finish = begin(first);
        await vi.waitFor(() => expect(server.attempts).toHaveLength(1));
        const second = mount();
        await submit(second);
        startNew(second);
        await finish(() => gate.resolve());
        expect(server.attempts).toHaveLength(1);
    });

    it("does not hand an old result to a form that moved to another scope", async () => {
        const view = mount();
        const gate = delay();
        let result: unknown = "pending";
        act(() => {
            void view.result.current.submit({ url: URL, content: form() }).then((value) => { result = value; });
        });
        view.rerender({ userId: "1", scope: "report:2" });
        await act(async () => {
            gate.resolve();
            await vi.waitFor(() => expect(result).not.toBe("pending"));
        });
        expect(result).toBeNull();
        expect(marker()).toBeNull();
        expect(view.result.current.unresolved).toBeNull();
    });
});
