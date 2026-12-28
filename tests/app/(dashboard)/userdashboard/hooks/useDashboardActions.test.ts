import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useDashboardActions } from "@/app/(dashboard)/userdashboard/hooks/useDashboardActions";
import { API_ROUTES } from "@/lib/shared/constants";

const { toastSuccess, toastError, toastWarning } = vi.hoisted(() => ({
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    toastWarning: vi.fn(),
}));

vi.mock("sonner", () => ({
    toast: {
        success: toastSuccess,
        error: toastError,
        warning: toastWarning,
    },
}));

function createBaseParams() {
    return {
        fetchUserData: vi.fn().mockResolvedValue(undefined),
        setShowDeleteModal: vi.fn(),
        setShowEditProjectModal: vi.fn(),
        setShowCreateProjectModal: vi.fn(),
        fileToDelete: null,
        setFileToDelete: vi.fn(),
        projectToDelete: null,
        setProjectToDelete: vi.fn(),
        projectToEdit: {
            id: "17",
            name: "โครงการเดิม",
            description: "รายละเอียดเดิม",
            status: "กำลังดำเนินการ",
            created_at: "2024-01-01T00:00:00.000Z",
            version: 1,
            updated_at: "2024-01-01T00:00:00.000Z",
            files: [],
            _count: { files: 0 },
        },
        setProjectToEdit: vi.fn(),
        editProjectName: "โครงการเดิม",
        setEditProjectName: vi.fn(),
        editProjectDescription: "   ",
        setEditProjectDescription: vi.fn(),
        newProjectName: "โครงการใหม่",
        setNewProjectName: vi.fn(),
        newProjectDescription: "   ",
        setNewProjectDescription: vi.fn(),
        selectedProgramId: 1,
        setSelectedProgramId: vi.fn(),
    };
}

describe("useDashboardActions", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue({
                ok: true,
                json: vi.fn().mockResolvedValue({}),
            }),
        );
    });

    it("omits an empty description when creating a project", async () => {
        const params = createBaseParams();
        const { result } = renderHook(() => useDashboardActions(params));

        await act(async () => {
            await result.current.onCreateProject();
        });

        expect(fetch).toHaveBeenCalledWith(
            API_ROUTES.PROJECTS,
            expect.objectContaining({
                method: "POST",
                headers: { "Content-Type": "application/json" },
            }),
        );

        const [, requestInit] = vi.mocked(fetch).mock.calls[0] ?? [];
        const body = JSON.parse(String(requestInit?.body));

        expect(body).toEqual({
            programId: 1,
            name: "โครงการใหม่",
        });
        expect(params.fetchUserData).toHaveBeenCalledTimes(1);
        expect(params.setShowCreateProjectModal).toHaveBeenCalledWith(false);
        expect(params.setNewProjectName).toHaveBeenCalledWith("");
        expect(params.setNewProjectDescription).toHaveBeenCalledWith("");
        expect(params.setSelectedProgramId).toHaveBeenCalledWith(null);
        expect(toastSuccess).toHaveBeenCalledWith("สร้างโครงการสำเร็จ");
    });

    it("omits an empty description when updating a project", async () => {
        const params = createBaseParams();
        const { result } = renderHook(() => useDashboardActions(params));

        await act(async () => {
            await result.current.onConfirmUpdateProject();
        });

        expect(fetch).toHaveBeenCalledWith(
            `${API_ROUTES.PROJECTS}/17`,
            expect.objectContaining({
                method: "PUT",
                headers: { "Content-Type": "application/json" },
            }),
        );

        const [, requestInit] = vi.mocked(fetch).mock.calls[0] ?? [];
        const body = JSON.parse(String(requestInit?.body));

        expect(body).toEqual({
            expectedVersion: 1,
            name: "โครงการเดิม",
        });
        expect(params.fetchUserData).toHaveBeenCalledTimes(1);
        expect(params.setShowEditProjectModal).toHaveBeenCalledWith(false);
        expect(params.setProjectToEdit).toHaveBeenCalledWith(null);
        expect(params.setEditProjectName).toHaveBeenCalledWith("");
        expect(params.setEditProjectDescription).toHaveBeenCalledWith("");
        expect(toastSuccess).toHaveBeenCalledWith("อัปเดตโครงการสำเร็จ");
    });

    it("refreshes project metadata after deleting a file", async () => {
        const params = {
            ...createBaseParams(),
            fileToDelete: "42",
        };
        const { result } = renderHook(() => useDashboardActions(params));

        await act(async () => {
            await result.current.onConfirmDeleteFile();
        });

        expect(fetch).toHaveBeenCalledWith(`${API_ROUTES.USER_DOCS}/42`, {
            method: "DELETE",
        });
        expect(params.fetchUserData).toHaveBeenCalledTimes(1);
        expect(params.setShowDeleteModal).toHaveBeenCalledWith(false);
        expect(params.setFileToDelete).toHaveBeenCalledWith(null);
        expect(toastSuccess).toHaveBeenCalledWith("ลบไฟล์สำเร็จ");
    });

    function respond(status: number, body: unknown): void {
        vi.mocked(fetch).mockResolvedValueOnce(
            new Response(JSON.stringify(body), { status }),
        );
    }
    const conflict = { error: "ข้อมูลเปลี่ยน", code: "PROJECT_VERSION_CONFLICT" };

    it("keeps input after a conflict and saves again only after a reload", async () => {
        const params = { ...createBaseParams(), editProjectName: "ชื่อที่ผู้ใช้แก้" };
        const { result, rerender } = renderHook(
            (props: ReturnType<typeof createBaseParams>) => useDashboardActions(props),
            { initialProps: params },
        );
        respond(409, conflict);
        await act(() => result.current.onConfirmUpdateProject());

        expect(result.current.editConflict).toEqual({ latest: null });
        expect(params.setEditProjectName).not.toHaveBeenCalled();
        expect(params.setShowEditProjectModal).not.toHaveBeenCalled();
        expect(toastSuccess).not.toHaveBeenCalled();
        await act(() => result.current.onConfirmUpdateProject());
        expect(fetch).toHaveBeenCalledTimes(1);

        respond(200, { project: { name: "ชื่อใหม่ในระบบ", description: "ใหม่", version: 5 } });
        await act(() => result.current.reloadProjectToEdit());
        expect(params.setEditProjectName).not.toHaveBeenCalled();
        const latest = params.setProjectToEdit.mock.calls[0][0];
        expect(latest).toMatchObject({ name: "ชื่อใหม่ในระบบ", version: 5 });
        expect(fetch).toHaveBeenCalledTimes(2);

        rerender({ ...params, projectToEdit: latest });
        await act(() => result.current.onConfirmUpdateProject());
        const body = JSON.parse(String(vi.mocked(fetch).mock.calls[2][1]?.body));
        expect(body).toMatchObject({ expectedVersion: 5, name: "ชื่อที่ผู้ใช้แก้" });
    });

    it("treats a duplicate name as its own error", async () => {
        const params = createBaseParams();
        const { result } = renderHook(() => useDashboardActions(params));
        respond(409, { error: "มีชื่อโครงการนี้อยู่แล้ว" });
        await act(() => result.current.onConfirmUpdateProject());
        expect(result.current.editConflict).toBeNull();
        expect(toastError).toHaveBeenCalledWith("อัปเดตโครงการไม่สำเร็จ", {
            description: "มีชื่อโครงการนี้อยู่แล้ว",
        });
    });

    it("does not call a committed edit a failure when the refresh fails", async () => {
        const params = createBaseParams();
        params.fetchUserData.mockRejectedValue(new Error("offline"));
        const { result } = renderHook(() => useDashboardActions(params));
        await act(() => result.current.onConfirmUpdateProject());
        expect(toastSuccess).toHaveBeenCalledWith("อัปเดตโครงการสำเร็จ");
        expect(toastWarning).toHaveBeenCalledOnce();
        expect(toastError).not.toHaveBeenCalled();
    });

    it("sends one request for a double click", async () => {
        const { result } = renderHook(() => useDashboardActions(createBaseParams()));
        await act(async () => {
            await Promise.all([
                result.current.onConfirmUpdateProject(),
                result.current.onConfirmUpdateProject(),
            ]);
        });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("deletes the version that was shown and asks again after a conflict", async () => {
        const params = {
            ...createBaseParams(),
            projectToDelete: { id: "17", version: 6 },
        };
        const { result } = renderHook(() => useDashboardActions(params));
        respond(409, conflict);
        await act(() => result.current.onConfirmDeleteProject());
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
            `${API_ROUTES.PROJECTS}/17?expectedVersion=6`,
            { method: "DELETE" },
        );
        expect(params.setProjectToDelete).toHaveBeenCalledWith(null);
        expect(params.fetchUserData).toHaveBeenCalledOnce();
        expect(toastSuccess).not.toHaveBeenCalled();
    });
});
