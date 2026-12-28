import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/type";

const mocks = vi.hoisted(() => ({
    context: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/app/(dashboard)/userdashboard/contexts", () => ({
    useUserDashboardContext: mocks.context,
}));

import { EditProjectModal } from "@/app/(dashboard)/userdashboard/components/modals/EditProjectModal";
import { useDashboardActions } from "@/app/(dashboard)/userdashboard/hooks/useDashboardActions";

function makeProject(id: string): Project {
    return {
        id,
        name: `ชื่อเดิม ${id}`,
        description: "คำอธิบายเดิม",
        status: "กำลังดำเนินการ",
        version: 1,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        files: [],
        _count: { files: 0 },
    };
}

type Dashboard = ReturnType<typeof useDashboardActions> & {
    projectToEdit: Project | null;
};
/** What the form received in its last render. */
function current(): Dashboard {
    const { results } = mocks.context.mock;
    return results[results.length - 1].value;
}

/** The real hook and form, with the state the dashboard contexts hold. */
function Harness(): React.JSX.Element {
    const [showEditProjectModal, setShowEditProjectModal] = useState(false);
    const [projectToEdit, setProjectToEdit] = useState<Project | null>(null);
    const [editProjectName, setEditProjectName] = useState("");
    const [editProjectDescription, setEditProjectDescription] = useState("");
    const state = {
        showEditProjectModal,
        setShowEditProjectModal,
        projectToEdit,
        setProjectToEdit,
        editProjectName,
        setEditProjectName,
        editProjectDescription,
        setEditProjectDescription,
    };
    const noop = (): void => undefined;
    const result = useDashboardActions({
        ...state,
        fetchUserData: async () => undefined,
        setShowDeleteModal: noop,
        setShowCreateProjectModal: noop,
        fileToDelete: null,
        setFileToDelete: noop,
        projectToDelete: null,
        setProjectToDelete: noop,
        newProjectName: "",
        setNewProjectName: noop,
        newProjectDescription: "",
        setNewProjectDescription: noop,
        selectedProgramId: null,
        setSelectedProgramId: noop,
    });
    mocks.context.mockReturnValue({ ...state, ...result });
    return <EditProjectModal />;
}

interface Held {
    url: string;
    answer: (status: number, body: unknown) => Promise<void>;
}
let reloads: Held[];
let saves: (Held & { body: Record<string, unknown> })[];
beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    reloads = [];
    saves = [];
    vi.stubGlobal(
        "fetch",
        vi.fn(
            (url: string, init?: RequestInit) =>
                new Promise<Response>((resolve) => {
                    const held: Held = {
                        url,
                        answer: (status, body) =>
                            act(async () => resolve(Response.json(body, { status }))),
                    };
                    if (init?.method === "PUT") {
                        saves.push({ ...held, body: JSON.parse(String(init.body)) });
                    } else {
                        reloads.push(held);
                    }
                }),
        ),
    );
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

const name = (): HTMLElement => screen.getByPlaceholderText("ระบุชื่อโครงการ");
const description = (): HTMLElement => screen.getByPlaceholderText(/ระบุคำอธิบาย/);
const saveButton = (): HTMLElement => screen.getByRole("button", { name: "บันทึกการแก้ไข" });
const reloadButton = (): HTMLElement => screen.getByRole("button", { name: "โหลดข้อมูลล่าสุด" });
const type = (field: HTMLElement, value: string): void => {
    fireEvent.change(field, { target: { value } });
};
const open = (id: string): void => act(() => current().handleEditProject(makeProject(id)));
const close = (): void => {
    fireEvent.click(screen.getByRole("button", { name: "ยกเลิก" }));
};
const conflict = { error: "ข้อมูลเปลี่ยน", code: "PROJECT_VERSION_CONFLICT" };
const latest = { name: "ชื่อล่าสุด", description: "คำอธิบายล่าสุด", version: 5 };

async function reachConflict(id = "17"): Promise<void> {
    open(id);
    type(name(), "draft1");
    fireEvent.click(saveButton());
    await saves[saves.length - 1].answer(409, conflict);
}

describe("conflict reload in the user form", () => {
    it.each([
        [200, { project: latest }, "คำอธิบายล่าสุด"],
        [500, { error: "ล้มเหลว" }, "คำอธิบายเดิม"],
    ])("locks the form while loading and unlocks after %s", async (status, body, text) => {
        render(<Harness />);
        await reachConflict();
        fireEvent.click(reloadButton());
        for (const control of [name(), description(), saveButton(), reloadButton()]) {
            expect(control).toBeDisabled();
        }
        await reloads[0].answer(status, body);
        expect(name()).toBeEnabled();
        expect(description()).toBeEnabled();
        expect(name()).toHaveValue("draft1");
        expect(description()).toHaveValue(text);
        expect(saves).toHaveLength(1);
    });

    it("keeps input that still arrives during the reload", async () => {
        render(<Harness />);
        await reachConflict();
        fireEvent.click(reloadButton());
        type(name(), "draft2");
        type(description(), "คำอธิบายใหม่");
        await reloads[0].answer(200, { project: latest });
        expect(name()).toHaveValue("draft2");
        expect(description()).toHaveValue("คำอธิบายใหม่");
    });

    it("allows one reload at a time and no save during it", async () => {
        render(<Harness />);
        await reachConflict();
        const { reloadProjectToEdit, onConfirmUpdateProject } = current();
        act(() => {
            void reloadProjectToEdit();
            void reloadProjectToEdit();
            void onConfirmUpdateProject();
        });
        await act(() => current().onConfirmUpdateProject());
        expect(reloads).toHaveLength(1);
        expect(saves).toHaveLength(1);
    });

    it("saves the reloaded version only on request and can conflict again", async () => {
        render(<Harness />);
        await reachConflict();
        fireEvent.click(reloadButton());
        await reloads[0].answer(200, { project: latest });
        fireEvent.click(saveButton());
        expect(saves[1].body).toEqual({
            expectedVersion: 5,
            name: "draft1",
            description: "คำอธิบายล่าสุด",
        });
        await saves[1].answer(409, conflict);
        expect(reloadButton()).toBeEnabled();
        expect(saveButton()).toBeDisabled();
    });

    it.each([
        ["closed", null],
        ["showing another project", "18"],
        ["reopened on the same project", "17"],
    ])("ignores a reload when the form is %s", async (_case, nextId) => {
        render(<Harness />);
        await reachConflict();
        fireEvent.click(reloadButton());
        close();
        if (nextId) {
            open(nextId);
            type(name(), "ฟอร์มใหม่");
        }
        await reloads[0].answer(200, { project: latest });
        if (!nextId) {
            expect(current().projectToEdit).toBeNull();
            expect(screen.queryByRole("dialog")).toBeNull();
            return;
        }
        expect(current().projectToEdit).toMatchObject({ id: nextId, version: 1 });
        expect(name()).toHaveValue("ฟอร์มใหม่");
        expect(description()).toHaveValue("คำอธิบายเดิม");
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("keeps a newer reload running when an older one ends", async () => {
        render(<Harness />);
        await reachConflict("17");
        fireEvent.click(reloadButton());
        close();
        await reachConflict("17");
        fireEvent.click(reloadButton());
        expect(reloads).toHaveLength(2);
        await reloads[0].answer(500, { error: "ล้มเหลว" });
        expect(name()).toBeDisabled();
        expect(mocks.toast.error.mock.calls.flat()).not.toContain("โหลดข้อมูลล่าสุดไม่สำเร็จ");
        await reloads[1].answer(200, { project: latest });
        expect(current().projectToEdit).toMatchObject({ version: 5 });
    });

    it.each([
        [200, { success: true }],
        [409, conflict],
    ])("does not let an older save answered %s close or mark a newer form", async (status, body) => {
        render(<Harness />);
        open("17");
        type(name(), "draft1");
        fireEvent.click(saveButton());
        // The buttons block this. The guard must not depend on them.
        open("18");
        type(name(), "ฟอร์มใหม่");
        await saves[0].answer(status, body);
        expect(screen.getByRole("dialog")).toBeInTheDocument();
        expect(name()).toHaveValue("ฟอร์มใหม่");
        expect(screen.queryByRole("alert")).toBeNull();
    });
});
