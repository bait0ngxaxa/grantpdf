import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminProject } from "@/type/models";

const mocks = vi.hoisted(() => ({
    context: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/app/(admin)/admin/contexts", () => ({
    useAdminDashboardContext: mocks.context,
}));

import { AdminModals } from "@/app/(admin)/admin/components/AdminModals";

const people = ["8", "9", "12"].map((id) => ({
    id,
    name: `ผู้ใช้ ${id}`,
    email: `u${id}@example.invalid`,
}));
const stored: AdminProject = {
    id: "10",
    name: "โครงการ",
    status: "กำลังดำเนินการ",
    statusNote: "เดิม",
    programId: "3",
    version: 4,
    allowCoOwners: true,
    coOwners: [people[0]],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    userId: "7",
    userName: "เจ้าของ",
    userEmail: "owner@example.invalid",
    files: [],
    _count: { files: 0 },
};
const latest: AdminProject = {
    ...stored,
    version: 6,
    status: "อนุมัติ",
    statusNote: "ของคนอื่น",
    coOwners: [people[0], people[2]],
};
const programs = [
    { id: "3", name: "หลัก 3", isActive: true },
    { id: "4", name: "หลัก 4", isActive: true },
];

function Harness(): React.JSX.Element {
    const [isStatusModalOpen, setIsStatusModalOpen] = useState(true);
    const [selectedProjectForStatus, setSelectedProjectForStatus] =
        useState<AdminProject | null>(stored);
    const [newStatus, setNewStatus] = useState(stored.status);
    const [statusNote, setStatusNote] = useState("เดิม");
    const [selectedProgramId, setSelectedProgramId] = useState("3");
    mocks.context.mockReturnValue({
        fetchProjects: async () => undefined,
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
        isProjectFilesModalOpen: false,
        selectedProjectForFiles: null,
        isProjectReportsModalOpen: false,
        selectedProjectForReports: null,
    });
    return <AdminModals />;
}

let reloads: { answer: (status: number, body: unknown) => Promise<void> }[];
let saves: Record<string, unknown>[];
beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    reloads = [];
    saves = [];
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
            if (init?.method === "PUT") {
                saves.push(JSON.parse(String(init.body)));
                return Response.json(
                    { error: "ข้อมูลเปลี่ยน", code: "PROJECT_VERSION_CONFLICT" },
                    { status: 409 },
                );
            }
            if (url.endsWith("/projects/10")) {
                return new Promise<Response>((resolve) => {
                    reloads.push({
                        answer: (status, body) =>
                            act(async () => resolve(Response.json(body, { status }))),
                    });
                });
            }
            return Response.json({ programs, users: people });
        }),
    );
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

const note = (): HTMLElement => screen.getByPlaceholderText(/เพิ่มคำอธิบาย/);
const saveButton = (): HTMLElement => screen.getByRole("button", { name: "บันทึกการเปลี่ยนแปลง" });
const reloadButton = (): HTMLElement => screen.getByRole("button", { name: "โหลดข้อมูลล่าสุด" });
function editControls(): HTMLElement[] {
    return [
        ...screen.getAllByRole("combobox"),
        note(),
        ...screen.getAllByRole("checkbox"),
        screen.getByRole("searchbox"),
        screen.getByRole("button", { name: "ล้างทั้งหมด" }),
        screen.getByRole("button", { name: "ผู้ใช้ 8" }),
    ];
}

/** Opens the form, edits it, and stops at the conflict notice. */
async function reachConflict(edit: () => void): Promise<void> {
    render(<Harness />);
    await act(async () => undefined);
    edit();
    await act(async () => fireEvent.click(saveButton()));
    expect(saves).toHaveLength(1);
}

describe("conflict reload in the admin form", () => {
    it.each([
        [200, { project: latest }],
        [500, { error: "ล้มเหลว" }],
    ])("locks every control while loading and unlocks after %s", async (status, body) => {
        await reachConflict(() => fireEvent.change(note(), { target: { value: "draft1" } }));
        expect(editControls().length).toBeGreaterThanOrEqual(9);
        editControls().forEach((control) => expect(control).toBeEnabled());

        fireEvent.click(reloadButton());
        editControls().forEach((control) => expect(control).toBeDisabled());
        expect(saveButton()).toBeDisabled();
        expect(reloadButton()).toBeDisabled();
        // Closing stays possible.
        expect(screen.getByRole("button", { name: "ยกเลิก" })).toBeEnabled();

        await reloads[0].answer(status, body);
        editControls().forEach((control) => expect(control).toBeEnabled());
        expect(note()).toHaveValue("draft1");
        expect(saves).toHaveLength(1);
    });

    it("lists who a kept member list would add and remove", async () => {
        await reachConflict(() =>
            fireEvent.click(screen.getByRole("checkbox", { name: /ผู้ใช้ 9/ })),
        );
        fireEvent.click(reloadButton());
        await reloads[0].answer(200, { project: latest });

        const notice = within(screen.getByRole("alert"));
        const value = (label: string) => notice.getByText(label).nextSibling?.textContent;
        expect(value("เจ้าของร่วม")).toBe("ผู้ใช้ 8, ผู้ใช้ 12");
        expect(value("ถ้าบันทึก จะเพิ่มเจ้าของร่วม")).toBe("ผู้ใช้ 9");
        expect(value("ถ้าบันทึก จะนำเจ้าของร่วมออก")).toBe("ผู้ใช้ 12");

        // Another save is needed, uses the version on screen and can conflict again.
        expect(saves).toHaveLength(1);
        await act(async () => fireEvent.click(saveButton()));
        expect(saves[1]).toEqual({ projectId: "10", expectedVersion: 6, coOwnerUserIds: [8, 9] });
        expect(reloadButton()).toBeEnabled();
        expect(saveButton()).toBeDisabled();
    });

    it("does not announce member changes the admin did not make", async () => {
        await reachConflict(() => fireEvent.change(note(), { target: { value: "draft1" } }));
        fireEvent.click(reloadButton());
        await reloads[0].answer(200, { project: latest });
        expect(screen.queryByText(/^ถ้าบันทึก/)).toBeNull();
    });
});
