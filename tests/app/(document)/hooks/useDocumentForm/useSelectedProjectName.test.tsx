import { act, renderHook } from "@testing-library/react";
import type { ChangeEvent } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ useSWR: vi.fn() }));
vi.mock("swr", () => ({ default: mocks.useSWR }));
vi.mock("@/app/(document)/contexts/DocumentAuthContext", () => ({
    useDocumentAuth: () => ({ session: null }),
}));

import { useDocumentForm } from "@/app/(document)/hooks/useDocumentForm";

const options = {
    initialData: { projectName: "", fileName: "" },
    apiEndpoint: "/api/generate/tor",
    documentType: "TOR",
};

function change(name: string, value: string): ChangeEvent<HTMLInputElement> {
    const target = document.createElement("input");
    target.name = name;
    target.value = value;
    return { target } as ChangeEvent<HTMLInputElement>;
}

describe("selected project name in document forms", () => {
    beforeEach(() => {
        mocks.useSWR.mockReturnValue({
            data: { projects: [{ id: "10", name: "โครงการในระบบ" }] },
        });
    });

    it("shows the saved name without marking the form as edited", () => {
        const { result } = renderHook(() =>
            useDocumentForm({ ...options, projectId: "10" }),
        );
        expect(result.current.formData.projectName).toBe("โครงการในระบบ");
        expect(result.current.isDirty).toBe(false);
    });

    it("keeps what the user types, including an empty value", () => {
        const { result } = renderHook(() =>
            useDocumentForm({ ...options, projectId: "10" }),
        );
        act(() => result.current.handleChange(change("projectName", "")));
        expect(result.current.formData.projectName).toBe("");
        act(() => result.current.handleChange(change("projectName", "ใหม่")));
        expect(result.current.formData.projectName).toBe("ใหม่");
        act(() => result.current.resetForm());
        expect(result.current.formData.projectName).toBe("โครงการในระบบ");
    });

    it("does not load projects without a selection", () => {
        const { result } = renderHook(() => useDocumentForm(options));
        expect(mocks.useSWR).toHaveBeenLastCalledWith(null);
        expect(result.current.formData.projectName).toBe("");
    });
});
