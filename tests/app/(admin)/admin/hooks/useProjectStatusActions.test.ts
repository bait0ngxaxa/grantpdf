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

    const latest = { ...project, version: 9, status: "ปิดโครงการ" };
    /** Stops at a conflict and starts a reload that the test answers later. */
    async function startReload() {
        const result = await open();
        act(() => result.current.setStatusNote("draft1"));
        answer(409, conflict);
        await act(() => result.current.handleUpdateProjectStatus());
        const answers: ((response: Response) => void)[] = [];
        vi.mocked(fetch).mockImplementation(
            () => new Promise((resolve) => answers.push(resolve)),
        );
        act(() => void result.current.reloadLatestProject());
        const finish = (index: number, response: Response) =>
            act(async () => answers[index](response));
        return { result, answers, finish };
    }
    type Current = ReturnType<typeof useHarness>;
    const reopen = (current: Current, next: AdminProject) => {
        current.setSelectedProjectForStatus(next);
        current.setNewStatus(next.status);
        current.setStatusNote(next.statusNote ?? "");
        current.setSelectedProgramId(next.programId ?? "");
        current.setIsStatusModalOpen(true);
    };

    it.each<[string, (current: Current) => void, object]>([
        ["note", (c) => c.setStatusNote("draft2"), { statusNote: "draft2" }],
        ["status", (c) => c.setNewStatus("แก้ไข"), { newStatus: "แก้ไข" }],
        ["program", (c) => c.setSelectedProgramId("4"), { selectedProgramId: "4" }],
        [
            "co-owners",
            (c) => c.setSelectedCoOwnerUserIds(["8", "9"]),
            { selectedCoOwnerUserIds: ["8", "9"], allowCoOwners: true },
        ],
        ["co-owner switch", (c) => c.setAllowCoOwners(false), { allowCoOwners: false }],
    ])("keeps a %s changed while the latest project loads", async (_field, edit, kept) => {
        const { result, finish } = await startReload();
        act(() => edit(result.current));
        await finish(0, Response.json({ project: latest }));
        expect(result.current).toMatchObject({
            newStatus: "ปิดโครงการ",
            statusNote: "draft1",
            selectedProjectForStatus: { version: 9 },
            ...kept,
        });
    });

    it("runs one reload at a time and blocks saving during it", async () => {
        const { result, answers, finish } = await startReload();
        await act(async () => {
            void result.current.reloadLatestProject();
            void result.current.handleUpdateProjectStatus();
        });
        expect(answers).toHaveLength(1);
        await finish(0, Response.json({ error: "ล้มเหลว" }, { status: 500 }));
        expect(result.current).toMatchObject({
            statusNote: "draft1",
            isReloadingProject: false,
            conflict: { latest: null },
        });
    });

    it.each<[string, AdminProject | null]>([
        ["was closed", null],
        ["shows another project", { ...project, id: "11", statusNote: "ใหม่" }],
        ["was reopened on the same project", { ...project, statusNote: "ใหม่" }],
    ])("ignores a reload that finishes after the form %s", async (_case, next) => {
        const { result, finish } = await startReload();
        act(() => result.current.closeStatusModal());
        if (next) act(() => reopen(result.current, next));
        expect(result.current.isReloadingProject).toBe(false);
        await finish(0, Response.json({ project: latest }));
        expect(result.current.selectedProjectForStatus).toEqual(next);
        expect(result.current.statusNote).toBe(next?.statusNote ?? "");
        expect(result.current.conflict).toBeNull();
    });

    it.each([200, 409])(
        "does not let an older save answered %s close or mark a newer form",
        async (status) => {
            const result = await open();
            act(() => result.current.setNewStatus("อนุมัติ"));
            let respond: (response: Response) => void = () => undefined;
            vi.mocked(fetch).mockReturnValueOnce(
                new Promise((resolve) => {
                    respond = resolve;
                }),
            );
            act(() => void result.current.handleUpdateProjectStatus());
            act(() => result.current.closeStatusModal());
            act(() => reopen(result.current, project));
            await act(async () => respond(Response.json(conflict, { status })));
            expect(result.current.isStatusModalOpen).toBe(true);
            expect(result.current.conflict).toBeNull();
            expect(result.current.isUpdatingStatus).toBe(false);
        },
    );
});
