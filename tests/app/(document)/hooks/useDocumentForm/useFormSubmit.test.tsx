import { act, renderHook } from "@testing-library/react";
import type { FormEvent } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useFormSubmit } from "@/app/(document)/hooks/useDocumentForm/useFormSubmit";
import { json, stubServer } from "../../../../lib/client/upload/fakeServer";

const spies = {
    onSuccess: vi.fn(), setIsSubmitting: vi.fn(), setMessage: vi.fn(), setIsError: vi.fn(),
    setGeneratedFileUrl: vi.fn(), setIsSuccessModalOpen: vi.fn(),
};
const event = { preventDefault: () => undefined } as FormEvent<HTMLFormElement>;
let server: ReturnType<typeof stubServer>;

beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    server = stubServer((id) => ({
        success: true, downloadUrl: `/api/user-docs/download/${id}`, project: { name: "โครงการเอ" },
    }));
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function mount(type: string) {
    return renderHook(
        ({ formData }: { formData: Record<string, string> }) =>
            useFormSubmit({
                session: { user: { id: "1", email: "a@example.invalid" }, expires: "" },
                formData, apiEndpoint: `/api/generate/${type}`, documentType: "Word", projectId: "9",
                prepareFormData: (_data, body) => body.set("contractnumber", "ABS"),
                isSubmitting: false, ...spies,
            }),
        { initialProps: { formData: { fileName: "สัญญา" } } },
    );
}

it.each(["tor", "contract", "formproject", "summary"])("replays a lost %s response on a manual resubmit", async (type) => {
    const { result } = mount(type);
    server.script.push("lost");
    await act(() => result.current.handleSubmit(event));
    expect(result.current.recovery.unresolved?.phase).toBe("unknown");
    expect(spies.setIsSuccessModalOpen).not.toHaveBeenCalled();

    await act(() => result.current.handleSubmit(event));
    expect(server.stored.size).toBe(1);
    expect(new Set(server.keys()).size).toBe(1);
    expect(server.attempts[0].url).toBe(`/api/generate/${type}`);
    expect(Object.fromEntries(server.attempts[1].body)).toEqual({
        fileName: "สัญญา", userId: "1", userEmail: "a@example.invalid", projectId: "9", contractnumber: "ABS",
    });
    expect(spies.setGeneratedFileUrl).toHaveBeenLastCalledWith("/api/user-docs/download/1");
    expect(spies.onSuccess).toHaveBeenCalledOnce();
    expect(result.current.recovery.unresolved).toBeNull();
});

it("sends one request for a double submit in the same turn", async () => {
    const { result } = mount("contract");
    await act(() => Promise.all([result.current.handleSubmit(event), result.current.handleSubmit(event)]));
    expect(server.attempts).toHaveLength(1);
    expect(spies.setIsSubmitting.mock.calls).toEqual([[true], [false]]);
});

it("does not allocate a second contract when the edited form is submitted", async () => {
    const { result, rerender } = mount("contract");
    server.script.push("lost");
    await act(() => result.current.handleSubmit(event));
    rerender({ formData: { fileName: "สัญญาแก้ไข" } });
    await act(() => result.current.handleSubmit(event));
    expect(result.current.recovery.unresolved?.phase).toBe("payload_conflict");
    expect(server.attempts).toHaveLength(1);
    await act(async () => result.current.recovery.onRetry());
    expect(server.stored.size).toBe(1);
    expect(server.attempts[1].body.get("fileName")).toBe("สัญญา");
});

it("shows the server message, not raw JSON, after a confirmed failure", async () => {
    const { result } = mount("tor");
    server.script.push(() => json({ error: "ชื่อโครงการซ้ำ" }, 400));
    await act(() => result.current.handleSubmit(event));
    expect(spies.setMessage).toHaveBeenLastCalledWith("เกิดข้อผิดพลาด: ชื่อโครงการซ้ำ");
    expect(spies.setIsError).toHaveBeenLastCalledWith(true);
    expect(result.current.recovery.unresolved).toBeNull();
});
