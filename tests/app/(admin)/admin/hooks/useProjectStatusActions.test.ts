import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminProject } from "@/type/models";

const mocks = vi.hoisted(() => ({
    context: vi.fn(),
    fetchProjects: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/app/(admin)/admin/contexts", () => ({
    useAdminDashboardContext: mocks.context,
}));

import { useProjectStatusActions } from "@/app/(admin)/admin/hooks/useProjectStatusActions";

const project: AdminProject = {
    id: "10",
    name: "โครงการ",
    status: "กำลังดำเนินการ",
    statusNote: "เดิม",
    programId: "3",
    version: 4,
    allowCoOwners: true,
    coOwners: [{ id: "8", name: "ผู้ร่วม", email: "co@example.invalid" }],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    userId: "7",
    userName: "เจ้าของ",
    userEmail: "owner@example.invalid",
    files: [],
    _count: { files: 0 },
};

function useHarness() {
    const [isStatusModalOpen, setIsStatusModalOpen] = useState(true);
    const [selectedProjectForStatus, setSelectedProjectForStatus] =
        useState<AdminProject | null>(project);
    const [newStatus, setNewStatus] = useState(project.status);
    const [statusNote, setStatusNote] = useState(project.statusNote ?? "");
    const [selectedProgramId, setSelectedProgramId] = useState("3");
    const context = {
        fetchProjects: mocks.fetchProjects,
        isStatusModalOpen,
        setIsStatusModalOpen,
        selectedProjectForStatus,
        setSelectedProjectForStatus,
        newStatus,
        setNewStatus,
        statusNote,
        setStatusNote,
        selectedProgramId,
        setSelectedProgramId,
    };
    mocks.context.mockReturnValue(context);
    return { ...context, ...useProjectStatusActions() };
}

let answers: Response[];
function writes(): Record<string, unknown>[] {
    return vi
        .mocked(fetch)
        .mock.calls.filter(([, init]) => init?.method === "PUT")
        .map(([, init]) => JSON.parse(String(init?.body)));
}
const answer = (status: number, body: unknown) =>
    answers.push(new Response(JSON.stringify(body), { status }));
const conflict = { error: "ข้อมูลเปลี่ยน", code: "PROJECT_VERSION_CONFLICT" };

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetchProjects.mockResolvedValue(undefined);
    answers = [];
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
            if (init?.method !== "PUT" && !url.endsWith("/projects/10")) {
                return Response.json({ programs: [], users: [] });
            }
            return answers.shift() ?? Response.json({ success: true });
        }),
    );
});

async function open() {
    const view = renderHook(useHarness);
    await act(async () => undefined);
    return view.result;
}

describe("useProjectStatusActions", () => {
    it("saves metadata and co-owners with one request and refreshes", async () => {
        const result = await open();
        act(() => {
            result.current.setNewStatus("อนุมัติ");
            result.current.setSelectedCoOwnerUserIds(["8", "9"]);
        });
        await act(() => result.current.handleUpdateProjectStatus());

        expect(writes()).toEqual([
            {
                projectId: "10",
                expectedVersion: 4,
                status: "อนุมัติ",
                coOwnerUserIds: [8, 9],
            },
        ]);
        expect(mocks.fetchProjects).toHaveBeenCalledOnce();
        expect(result.current.isStatusModalOpen).toBe(false);
    });

    it("sends one request for a double click", async () => {
        const result = await open();
        act(() => result.current.setNewStatus("อนุมัติ"));
        await act(async () => {
            await Promise.all([
                result.current.handleUpdateProjectStatus(),
                result.current.handleUpdateProjectStatus(),
            ]);
        });
        expect(writes()).toHaveLength(1);
    });

    it("keeps the form after a failure", async () => {
        const result = await open();
        act(() => result.current.setStatusNote("ข้อความที่พิมพ์"));
        answer(400, { error: "ไม่ถูกต้อง" });
        await act(() => result.current.handleUpdateProjectStatus());
        expect(result.current.statusNote).toBe("ข้อความที่พิมพ์");
        expect(result.current.isStatusModalOpen).toBe(true);
        expect(result.current.conflict).toBeNull();
        expect(mocks.toast.error.mock.calls[0][1].description).toBe("ไม่ถูกต้อง");
    });

    it("does not call a committed save a failure when the refresh fails", async () => {
        const result = await open();
        act(() => result.current.setNewStatus("อนุมัติ"));
        mocks.fetchProjects.mockRejectedValue(new Error("offline"));
        await act(() => result.current.handleUpdateProjectStatus());
        expect(mocks.toast.success).toHaveBeenCalledOnce();
        expect(mocks.toast.warning).toHaveBeenCalledOnce();
        expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    it("needs a reload and a second click after a conflict, keeping edited fields only", async () => {
        const result = await open();
        act(() => result.current.setStatusNote("ของฉัน"));
        answer(409, conflict);
        await act(() => result.current.handleUpdateProjectStatus());
        expect(result.current.conflict).toEqual({ latest: null });
        await act(() => result.current.handleUpdateProjectStatus());
        expect(writes()).toHaveLength(1);

        const latest = {
            ...project,
            version: 6,
            status: "ปิดโครงการ",
            statusNote: "ของคนอื่น",
            coOwners: [],
            allowCoOwners: false,
        };
        answer(200, { project: latest });
        await act(() => result.current.reloadLatestProject());
        expect(result.current).toMatchObject({
            statusNote: "ของฉัน",
            newStatus: "ปิดโครงการ",
            allowCoOwners: false,
            selectedCoOwnerUserIds: [],
            conflict: { latest },
        });
        expect(writes()).toHaveLength(1);

        await act(() => result.current.handleUpdateProjectStatus());
        expect(writes()[1]).toEqual({
            projectId: "10",
            expectedVersion: 6,
            statusNote: "ของฉัน",
        });
    });

    it("lets metadata be saved when every stored co-owner is hidden", async () => {
        const result = await open();
        act(() =>
            result.current.setSelectedProjectForStatus({ ...project, coOwners: [] }),
        );
        act(() => {
            result.current.setSelectedCoOwnerUserIds([]);
            result.current.setSelectedProgramId("");
        });
        expect(result.current.coOwnerSelectionError).toBeNull();
        await act(() => result.current.handleUpdateProjectStatus());
        expect(writes()).toEqual([
            { projectId: "10", expectedVersion: 4, programId: null },
        ]);
    });

    it("requires a selection when co-owners are changed to nobody", async () => {
        const result = await open();
        act(() => result.current.setSelectedCoOwnerUserIds([]));
        await act(() => result.current.handleUpdateProjectStatus());
        expect(result.current.coOwnerSelectionError).toContain("อย่างน้อย 1 คน");
        expect(writes()).toHaveLength(0);
    });

    it("ignores a reload that finishes after the form was closed", async () => {
        const result = await open();
        act(() => result.current.setNewStatus("อนุมัติ"));
        answer(409, conflict);
        await act(() => result.current.handleUpdateProjectStatus());
        let respond: (response: Response) => void = () => undefined;
        vi.mocked(fetch).mockReturnValueOnce(
            new Promise((resolve) => {
                respond = resolve;
            }),
        );
        let reload = Promise.resolve();
        act(() => {
            reload = result.current.reloadLatestProject();
        });
        act(() => result.current.closeStatusModal());
        await act(async () => {
            respond(Response.json({ project: { ...project, version: 9 } }));
            await reload;
        });
        expect(result.current.selectedProjectForStatus).toBeNull();
        expect(result.current.conflict).toBeNull();
    });
});
