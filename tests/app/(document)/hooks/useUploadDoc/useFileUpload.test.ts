import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFileUpload } from "@/app/(document)/hooks/useUploadDoc/useFileUpload";
import { FILE_UPLOAD } from "@/lib/shared/constants";
import { json, stubServer } from "../../../../lib/client/upload/fakeServer";

describe("useUploadDoc useFileUpload", () => {
    const setIsUploading = vi.fn();
    const setUploadMessage = vi.fn();
    const setUploadSuccess = vi.fn();
    const setSelectedFile = vi.fn();
    const file = new File(["content"], "เอกสาร.pdf", { type: "application/pdf" });
    let server: ReturnType<typeof stubServer>;

    const mount = () => {
        const fileInputRef = { current: { value: "selected.pdf" } } as React.RefObject<HTMLInputElement>;
        return renderHook(() => useFileUpload({
            userId: "1", selectedFile: file, selectedProjectId: "1", fileInputRef, isUploading: false,
            setIsUploading, setUploadMessage, setUploadSuccess, setSelectedFile,
        }));
    };

    beforeEach(() => {
        vi.clearAllMocks();
        window.sessionStorage.clear();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(FILE_UPLOAD as { RETRY_BASE_DELAY_MS: number }, "RETRY_BASE_DELAY_MS", "get").mockReturnValue(1);
        server = stubServer((id) => ({ success: true, file: { id: String(id), originalFileName: "เอกสาร.pdf" } }));
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("keeps one key through exhausted automatic retries and a manual retry", async () => {
        const { result } = mount();
        server.script.push("lost", "lost", "lost");
        await act(() => result.current.handleUpload());
        expect(server.attempts).toHaveLength(3);
        expect(result.current.recovery.unresolved?.phase).toBe("unknown");
        expect(setSelectedFile).not.toHaveBeenCalled();
        expect(setIsUploading).toHaveBeenLastCalledWith(false);

        await act(() => result.current.handleUpload());
        expect(new Set(server.keys()).size).toBe(1);
        expect(server.stored.size).toBe(1);
        expect(setUploadMessage).toHaveBeenLastCalledWith('อัพโหลดไฟล์ "เอกสาร.pdf" สำเร็จ!');
        expect(setSelectedFile).toHaveBeenCalledWith(null);
    });

    it("does not treat a refused automatic retry as proof that nothing was stored", async () => {
        const { result } = mount();
        server.script.push("lost", () => json({ error: "กรุณาเข้าสู่ระบบ" }, 401));
        await act(() => result.current.handleUpload());
        expect(result.current.recovery.unresolved).toEqual({ phase: "unknown", detail: "กรุณาเข้าสู่ระบบ" });
        await act(() => result.current.handleUpload());
        expect(server.stored.size).toBe(1);
    });

    it("shows a refusal and starts a new operation afterwards", async () => {
        const { result } = mount();
        server.script.push(() => json({ error: "ไฟล์มีขนาดใหญ่เกินไป" }, 400));
        await act(() => result.current.handleUpload());
        expect(setUploadMessage).toHaveBeenLastCalledWith("ไฟล์มีขนาดใหญ่เกินไป");
        await act(() => result.current.handleUpload());
        expect(new Set(server.keys()).size).toBe(2);
    });

    it("does not repeat a lost upload under another account", async () => {
        const { result } = mount();
        server.account.current = "1";
        server.script.push("lost", "lost", "lost");
        await act(() => result.current.handleUpload());
        server.account.current = "2";
        await act(() => result.current.handleUpload());
        expect(result.current.recovery.unresolved?.phase).toBe("account_mismatch");
        expect(server.stored.size).toBe(1);
        server.account.current = "1";
        await act(async () => result.current.recovery.onRetry());
        expect(setUploadSuccess).toHaveBeenLastCalledWith(true);
        expect(server.stored.size).toBe(1);
    });

    it("uploads once for a double click", async () => {
        const { result } = mount();
        await act(() => Promise.all([result.current.handleUpload(), result.current.handleUpload()]));
        expect(server.attempts).toHaveLength(1);
    });
});
