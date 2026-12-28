import { act, renderHook, waitFor } from "@testing-library/react";
import type { FormEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFileUpload } from "@/app/(document)/hooks/useApprovalLogic/useFileUpload";
import { useFormSubmit } from "@/app/(document)/hooks/useApprovalLogic/useFormSubmit";
import { initialApprovalData } from "@/config/initialData";
import { FILE_UPLOAD } from "@/lib/shared/constants";
import { json, polyfillFileBuffers, stubServer, type Attempt } from "../../../../lib/client/upload/fakeServer";

polyfillFileBuffers();
const setMessage = vi.fn();
const setIsSuccessModalOpen = vi.fn();
const event = { preventDefault: () => undefined } as FormEvent<HTMLFormElement>;
const session = { user: { id: "1", email: "a@example.invalid" }, expires: "" };
const pdf = (content: string, name = "แนบ.pdf") => new File([content], name, { type: "application/pdf" });
const SIGNATURE = `data:image/png;base64,${btoa("signature")}`;

let server: ReturnType<typeof stubServer>;
const uploads = (): Attempt[] => server.attempts.filter(({ url }) => url === "/api/file-upload");
const approvals = (): Attempt[] => server.attempts.filter(({ url }) => url === "/api/generate/approval");
const deletions = (): string[] => server.attempts.filter(({ method }) => method === "DELETE").map(({ url }) => url);
const sentIds = (attempt: Attempt): string[] => JSON.parse(String(attempt.body.get("attachmentFileIds")));
const storedUploads = (): number => new Set(uploads().map(({ key }) => key).filter((key) => server.stored.has(key))).size;

beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(FILE_UPLOAD as { RETRY_BASE_DELAY_MS: number }, "RETRY_BASE_DELAY_MS", "get").mockReturnValue(1);
    server = stubServer((id, { url }) =>
        url === "/api/file-upload" ? { success: true, file: { id: `file-${id}` } } : { success: true, downloadUrl: "/d" });
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function mount(files: File[], userId = "1") {
    const view = renderHook(
        ({ attachmentFiles, detail, user }: { attachmentFiles: File[]; detail: string; user: string }) => {
            const current = { ...session, user: { ...session.user, id: user } };
            const attachments = useFileUpload({ session: current, projectId: "10" });
            return useFormSubmit({
                formData: { ...initialApprovalData, detail, attachments: attachmentFiles.map(() => "รายการ") },
                setFormData: vi.fn(), session: current, projectId: "10", isSubmitting: false,
                setMessage, setIsError: vi.fn(), setIsSubmitting: vi.fn(), setIsSuccessModalOpen,
                signatureFile: null, signatureCanvasData: SIGNATURE, attachmentFiles, ...attachments,
            });
        },
        { initialProps: { attachmentFiles: files, detail: "ก", user: userId } },
    );
    return { ...view, submit: () => act(() => view.result.current.handleApprovalSubmit(event)) };
}
/** Every automatic attempt of one upload fails without a response. */
const loseUpload = (stored: boolean): void => {
    for (let index = 0; index < FILE_UPLOAD.RETRY_MAX_ATTEMPTS; index += 1) {
        server.script.push(stored ? "lost" : () => Promise.reject(new TypeError("Failed to fetch")));
    }
};
const commit = (attempt: Attempt): Response => server.commit(attempt);

describe("approval attachment recovery", () => {
    it("uploads in order and gives same-named files separate identities", async () => {
        const view = mount([pdf("หนึ่ง"), pdf("สอง"), pdf("หนึ่ง")]);
        await view.submit();
        expect(new Set(uploads().map(({ key }) => key)).size).toBe(3);
        expect(sentIds(approvals()[0])).toEqual(["file-1", "file-2", "file-3"]);
        expect(approvals()[0].body.has("selectedAttachmentFile")).toBe(false);
        expect(setIsSuccessModalOpen).toHaveBeenCalledWith(true);
        expect(deletions()).toEqual([]);
    });

    it.each([true, false])("resumes at the failed attachment (stored: %s)", async (stored) => {
        const view = mount([pdf("หนึ่ง"), pdf("สอง"), pdf("สาม")]);
        server.script.push(commit);
        loseUpload(stored);
        await view.submit();
        expect(approvals()).toHaveLength(0);
        expect(deletions()).toEqual([]);
        expect(setMessage).toHaveBeenLastCalledWith(expect.stringContaining("ยังไม่สามารถยืนยันผลการอัปโหลดไฟล์แนบ"));

        await view.submit();
        expect(new Set(uploads().map(({ key }) => key)).size).toBe(3);
        expect(storedUploads()).toBe(3);
        expect(sentIds(approvals()[0])).toEqual(["file-1", "file-2", "file-3"]);
    });

    it("uploads again under a new key only after a confirmed upload failure", async () => {
        const view = mount([pdf("หนึ่ง"), pdf("สอง")]);
        server.script.push(commit, () => json({ error: "ไฟล์มีขนาดใหญ่เกินไป" }, 400));
        await view.submit();
        expect(setMessage).toHaveBeenLastCalledWith("ไฟล์มีขนาดใหญ่เกินไป");
        await view.submit();
        expect(new Set(uploads().map(({ key }) => key)).size).toBe(3);
        expect(storedUploads()).toBe(2);
        expect(deletions()).toEqual([]);
    });

    it("replays the parent with identical attachments and signature after a lost response", async () => {
        const files = [pdf("หนึ่ง"), pdf("สอง")];
        const view = mount(files);
        server.script.push(commit, commit, "lost");
        await view.submit();
        expect(view.result.current.recovery.unresolved?.phase).toBe("unknown");
        view.rerender({ attachmentFiles: [...files], detail: "ก", user: "1" });

        await view.submit();
        const [first, second] = approvals();
        expect(second.key).toBe(first.key);
        expect(second.body).toBe(first.body);
        expect(uploads()).toHaveLength(2);
        expect(server.stored.size).toBe(3);
        expect(deletions()).toEqual([]);
        expect(setIsSuccessModalOpen).toHaveBeenCalledWith(true);
    });

    it.each([
        ["STORAGE_COMMIT_UNKNOWN", 503], ["IDEMPOTENCY_IN_PROGRESS", 409], ["IDEMPOTENCY_RECOVERY_REQUIRED", 503],
    ])("never deletes attachments on %s, even when they are removed later", async (code, status) => {
        const view = mount([pdf("หนึ่ง")]);
        server.script.push(commit, () => json({}, status, code));
        await view.submit();
        view.rerender({ attachmentFiles: [pdf("ใหม่")], detail: "ก", user: "1" });
        await view.submit();
        expect(view.result.current.recovery.unresolved?.phase).toBe("payload_conflict");
        expect(approvals()).toHaveLength(1);
        act(() => view.result.current.recovery.onStartNew());
        await view.submit();
        expect(sentIds(approvals()[1])).toEqual(["file-2"]);
        expect(deletions()).toEqual([]);
        expect(console.warn).toHaveBeenCalledWith("ATTACHMENT_RETAINED", { fileId: "file-1" });
    });

    it("reuses kept files and deletes a removed one after a confirmed rollback", async () => {
        const [kept, removed] = [pdf("หนึ่ง"), pdf("สอง")];
        const view = mount([kept, removed]);
        server.script.push(commit, commit, () => json({}, 500, "IDEMPOTENCY_FAILED"));
        await view.submit();
        expect(deletions()).toEqual([]);
        view.rerender({ attachmentFiles: [kept], detail: "ก", user: "1" });
        await view.submit();
        expect(sentIds(approvals()[1])).toEqual(["file-1"]);
        expect(approvals()[1].key).not.toBe(approvals()[0].key);
        expect(uploads()).toHaveLength(2);
        expect(deletions()).toEqual(["/api/user-docs/file-2"]);
    });

    it("keeps a removed file whose upload was only confirmed by a replay", async () => {
        const view = mount([pdf("หนึ่ง")]);
        server.script.push("lost", commit, () => json({}, 500, "IDEMPOTENCY_FAILED"));
        await view.submit();
        view.rerender({ attachmentFiles: [], detail: "ก", user: "1" });
        await view.submit();
        expect(deletions()).toEqual([]);
        expect(console.warn).toHaveBeenCalledWith("ATTACHMENT_RETAINED", { fileId: "file-1" });
    });

    it("reports a failed cleanup and still submits", async () => {
        const view = mount([pdf("หนึ่ง")]);
        server.script.push(commit, () => json({}, 500, "IDEMPOTENCY_FAILED"));
        await view.submit();
        const send = fetch;
        vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
            init.method === "DELETE" ? Promise.resolve(json({}, 409)) : send(url, init));
        view.rerender({ attachmentFiles: [], detail: "ก", user: "1" });
        await view.submit();
        expect(approvals()).toHaveLength(2);
        await waitFor(() => expect(console.error).toHaveBeenCalledWith("Failed to clean up uploaded file file-1"));
    });

    it("uploads again after the server says an attachment is gone", async () => {
        const view = mount([pdf("หนึ่ง")]);
        server.script.push(commit, () => new Response(
            JSON.stringify({ error: "ไม่พบไฟล์แนบ", code: "ATTACHMENT_UNAVAILABLE" }),
            { status: 403, headers: { "Idempotency-Outcome": "IDEMPOTENCY_FAILED" } },
        ));
        await view.submit();
        expect(setMessage).toHaveBeenLastCalledWith("ไม่พบไฟล์แนบ");
        await view.submit();
        expect(sentIds(approvals()[1])).toEqual(["file-2"]);
    });

    it("does not delete anything when the form is closed", async () => {
        const view = mount([pdf("หนึ่ง")]);
        server.script.push(commit, "lost");
        await view.submit();
        view.unmount();
        expect(deletions()).toEqual([]);
    });

    it("keeps an uncertain upload for its own account, without deleting or repeating it", async () => {
        server.account.current = "1";
        const view = mount([pdf("หนึ่ง"), pdf("สอง")]);
        server.script.push(commit);
        loseUpload(true);
        await view.submit();
        server.account.current = "2";
        await view.submit();
        expect(setMessage).toHaveBeenLastCalledWith(expect.stringContaining("ด้วยบัญชีเดิม"));
        expect(server.stored.size).toBe(2);
        expect(approvals()).toHaveLength(0);

        server.account.current = "1";
        await view.submit();
        expect(sentIds(approvals()[0])).toEqual(["file-1", "file-2"]);
        expect(new Set(uploads().map(({ key }) => key)).size).toBe(2);
        expect(server.stored.size).toBe(3);
        expect(deletions()).toEqual([]);
    });

    it("stops when the account changes between two attachments", async () => {
        server.account.current = "1";
        const view = mount([pdf("หนึ่ง"), pdf("สอง")]);
        server.script.push((attempt) => {
            const response = commit(attempt);
            server.account.current = "2";
            return response;
        });
        await view.submit();
        expect(server.stored.size).toBe(1);
        expect(approvals()).toHaveLength(0);
        expect(deletions()).toEqual([]);

        server.account.current = "1";
        await view.submit();
        expect(sentIds(approvals()[0])).toEqual(["file-1", "file-2"]);
    });

    it("does not move a lost approval to another account", async () => {
        server.account.current = "1";
        const view = mount([pdf("หนึ่ง")]);
        server.script.push(commit, "lost");
        await view.submit();
        server.account.current = "2";
        await view.submit();
        expect(view.result.current.recovery.unresolved?.phase).toBe("account_mismatch");
        expect(server.stored.size).toBe(2);
        expect(deletions()).toEqual([]);
    });

    it("cleans up only in the name of the account that uploaded", async () => {
        const view = mount([pdf("หนึ่ง")]);
        server.script.push(commit, () => json({}, 500, "IDEMPOTENCY_FAILED"));
        await view.submit();
        view.rerender({ attachmentFiles: [], detail: "ก", user: "2" });
        await view.submit();
        expect(deletions()).toEqual([]);
        view.rerender({ attachmentFiles: [], detail: "ก", user: "1" });
        await view.submit();
        expect(server.attempts.filter(({ method }) => method === "DELETE").map(({ expectedUserId }) => expectedUserId)).toEqual(["1"]);
    });

    it("warns a reopened form about attachments of an interrupted preparation", async () => {
        const first = mount([pdf("หนึ่ง"), pdf("สอง")]);
        server.script.push(commit, () => json({ error: "ไฟล์ใหญ่เกินไป" }, 400));
        await first.submit();
        first.unmount();
        const second = mount([pdf("หนึ่ง")]);
        await second.submit();
        expect(second.result.current.recovery.unresolved?.phase).toBe("preparation_unverified");
        expect(uploads()).toHaveLength(2);
        act(() => second.result.current.recovery.onStartNew());
        await second.submit();
        expect(approvals()).toHaveLength(1);
    });

    it("does not warn when no attachment was stored", async () => {
        const first = mount([pdf("หนึ่ง")]);
        server.script.push(() => json({ error: "ไฟล์ใหญ่เกินไป" }, 400));
        await first.submit();
        first.unmount();
        await mount([pdf("หนึ่ง")]).submit();
        expect(approvals()).toHaveLength(1);
    });

    it("stops uploading, sending and deleting once another form replaced it", async () => {
        const first = mount([pdf("หนึ่ง"), pdf("สอง")]);
        let release = (): void => undefined;
        server.script.push((attempt) => new Promise((resolve) => {
            release = () => resolve(commit(attempt));
        }));
        let running: Promise<void> = Promise.resolve();
        act(() => {
            running = first.result.current.handleApprovalSubmit(event);
        });
        await waitFor(() => expect(uploads()).toHaveLength(1));

        const second = mount([pdf("ใหม่")]);
        await second.submit();
        expect(second.result.current.recovery.unresolved?.phase).toBe("preparation_unverified");
        act(() => second.result.current.recovery.onStartNew());
        await second.submit();
        expect(approvals()).toHaveLength(1);

        await act(async () => {
            release();
            await running;
        });
        expect(uploads()).toHaveLength(2);
        expect(approvals()).toHaveLength(1);
        expect(deletions()).toEqual([]);
    });
});
