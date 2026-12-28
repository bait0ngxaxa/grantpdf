import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock("@/app/(admin)/admin/contexts", () => ({
    useAdminDashboardContext: () => ({ fetchProjects: vi.fn() }),
}));

import { useProjectReports } from "@/app/(admin)/admin/hooks/useProjectReports";

const project = { id: "7041", name: "โครงการ" };
const list = (id: string): Response =>
    Response.json({
        reports: [
            {
                id,
                projectId: "7041",
                fileId: "1",
                status: "รอตรวจสอบ",
                reportType: "x",
                submittedAt: "2026-01-02T00:00:00.000Z",
                userName: "x",
                userEmail: "x",
                file: { originalFileName: "r.pdf" },
            },
        ],
    });

let answers: { resolve: (response: Response) => void; reject: (error: Error) => void }[];
beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    answers = [];
    // Ignores the abort signal, like an answer that arrived just before it.
    vi.stubGlobal(
        "fetch",
        vi.fn(() => new Promise((resolve, reject) => answers.push({ resolve, reject }))),
    );
});

describe("useProjectReports refreshes", () => {
    it("lets only the newest of two refreshes win, whatever the order", async () => {
        const { result } = renderHook(() => useProjectReports(project, true));
        act(() => result.current.refresh());
        act(() => result.current.refresh());
        expect(answers).toHaveLength(3);

        // Neither an older answer nor an older failure ends the loading state.
        await act(async () => answers[0].resolve(list("918")));
        await act(async () => answers[1].reject(new Error("offline")));
        expect(result.current.state).toEqual({ status: "loading" });
        await act(async () => answers[2].resolve(list("920")));
        expect(result.current.state).toMatchObject({ reports: [{ id: "920" }] });
    });

    it("keeps the newest answer when an older one arrives last", async () => {
        const { result } = renderHook(() => useProjectReports(project, true));
        act(() => result.current.refresh());
        await act(async () => answers[1].resolve(list("920")));
        await act(async () => answers[0].resolve(list("918")));
        expect(result.current.state).toMatchObject({ reports: [{ id: "920" }] });
    });

    it("does nothing once the modal is closed", async () => {
        const { result, rerender } = renderHook(
            ({ isOpen }) => useProjectReports(project, isOpen),
            { initialProps: { isOpen: true } },
        );
        rerender({ isOpen: false });
        await act(async () => answers[0].resolve(list("918")));
        act(() => result.current.refresh());
        await act(() => result.current.review("918", "อนุมัติแล้ว"));
        expect(result.current.state).toEqual({ status: "loading" });
        expect(answers).toHaveLength(1);
    });
});
