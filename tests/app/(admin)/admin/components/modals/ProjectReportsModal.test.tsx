import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPORT_STATUS, REPORT_TYPES } from "@/lib/shared/constants";
import type { AdminProject, AdminProjectReport } from "@/type/models";

const mocks = vi.hoisted(() => ({
    fetchProjects: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/app/(admin)/admin/contexts", () => ({
    useAdminDashboardContext: () => ({ fetchProjects: mocks.fetchProjects }),
}));

import { ProjectReportsModal } from "@/app/(admin)/admin/components/modals/ProjectReportsModal";

function makeProject(id: string): AdminProject {
    return {
        id,
        name: `โครงการ ${id}`,
        status: "กำลังดำเนินการ",
        version: 1,
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        userId: "7",
        userName: "เจ้าของ",
        userEmail: "owner@example.invalid",
        files: [],
        _count: { files: 0 },
    };
}

function makeReport(
    id: string,
    projectId: string,
    data: Partial<AdminProjectReport> = {},
): AdminProjectReport {
    return {
        id,
        projectId,
        userId: "7",
        fileId: `5${id}`,
        reportType: REPORT_TYPES.PROGRESS,
        status: REPORT_STATUS.PENDING_REVIEW,
        submittedAt: "2026-01-02T00:00:00.000Z",
        file: {
            id: `5${id}`,
            originalFileName: `report-${id}.pdf`,
            fileExtension: "pdf",
            downloadUrl: "/download",
            previewUrl: "/preview",
            created_at: "2026-01-02T00:00:00.000Z",
            updated_at: "2026-01-02T00:00:00.000Z",
        },
        projectName: `โครงการ ${projectId}`,
        userName: "ผู้ส่ง",
        userEmail: "sender@example.invalid",
        ...data,
    };
}

interface PendingRequest {
    url: string;
    method: string;
    body: Record<string, unknown> | null;
    answer: (status: number, body: unknown) => Promise<void>;
    fail: () => Promise<void>;
}
/** Every request waits until the test answers it, so the order is explicit. */
let requests: PendingRequest[];
const gets = (projectId: string): PendingRequest[] =>
    requests.filter(
        ({ url, method }) =>
            method === "GET" &&
            new URL(url, "http://test").searchParams.get("projectId") === projectId,
    );
const patches = (): PendingRequest[] =>
    requests.filter(({ method }) => method === "PATCH");

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.fetchProjects.mockResolvedValue(undefined);
    requests = [];
    vi.stubGlobal(
        "fetch",
        vi.fn(
            (url: string, init?: RequestInit) =>
                new Promise<Response>((resolve, reject) => {
                    requests.push({
                        url,
                        method: init?.method ?? "GET",
                        body: init?.body ? JSON.parse(String(init.body)) : null,
                        answer: (status, body) =>
                            act(async () => resolve(Response.json(body, { status }))),
                        fail: () =>
                            act(async () => reject(new TypeError("Failed to fetch"))),
                    });
                }),
        ),
    );
});
afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
});

function openModal() {
    const element = (project: AdminProject | null) => (
        <ProjectReportsModal
            isOpen={project !== null}
            project={project}
            onClose={() => undefined}
        />
    );
    const view = render(element(null));
    /** Shows the project and returns its newest, still unanswered request. */
    const show = async (id: string): Promise<PendingRequest> => {
        const before = gets(id).length;
        view.rerender(element(makeProject(id)));
        await waitFor(() => expect(gets(id).length).toBe(before + 1));
        return gets(id)[before];
    };
    const close = (): void => view.rerender(element(null));
    return { show, close };
}
const files = (): string[] =>
    screen.queryAllByText(/^report-\d+\.pdf$/).map((node) => node.textContent ?? "");
const approve = (): void => void fireEvent.click(screen.getByRole("button", { name: "อนุมัติ" }));
const refreshButton = (): HTMLElement => screen.getByRole("button", { name: "รีเฟรช" });
const EMPTY = "ยังไม่มีรายงานในโครงการนี้";
const reviewed = { error: "รายงานนี้ถูกตรวจแล้ว ไม่สามารถอัปเดตซ้ำได้" };

describe("ProjectReportsModal requests", () => {
    it.each([
        ["1", "1", "2", "2"],
        ["7041", "918", "7042", "927"],
    ])(
        "submits the report on screen after an older review of project %s is refused",
        async (projectA, reportA, projectB, reportB) => {
            const { show, close } = openModal();
            await (await show(projectA)).answer(200, { reports: [makeReport(reportA, projectA)] });
            approve();
            close();
            await (await show(projectB)).answer(200, { reports: [makeReport(reportB, projectB)] });

            await patches()[0].answer(409, reviewed);
            for (const late of gets(projectA).slice(1)) {
                await late.answer(200, { reports: [makeReport(reportA, projectA)] });
            }

            expect(files()).toEqual([`report-${reportB}.pdf`]);
            approve();
            expect(patches().map(({ body }) => body?.reportId)).toEqual([reportA, reportB]);
            expect(patches().map(({ body }) => body?.projectId)).toEqual([projectA, projectB]);
            expect(gets(projectA)).toHaveLength(1);
        },
    );

    it("ignores the list of a project that is no longer shown", async () => {
        const { show } = openModal();
        const listA = await show("7041");
        await (await show("7042")).answer(200, { reports: [makeReport("927", "7042")] });
        await listA.answer(200, { reports: [makeReport("918", "7041")] });
        expect(files()).toEqual(["report-927.pdf"]);
    });

    it("shows a retry instead of older rows or an empty project when loading fails", async () => {
        const { show, close } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        close();
        const failed = await show("7042");
        expect(files()).toEqual([]);
        await failed.answer(500, { error: "ไม่สามารถดึงรายงานได้" });

        expect(files()).toEqual([]);
        expect(screen.queryByText(EMPTY)).toBeNull();
        expect(screen.getByRole("alert")).toHaveTextContent("ไม่สามารถดึงรายงานได้");
        fireEvent.click(screen.getByRole("button", { name: "ลองใหม่อีกครั้ง" }));
        await gets("7042")[1].answer(200, { reports: [] });
        expect(screen.getByText(EMPTY)).toBeInTheDocument();
    });

    it("shows loading, not an empty project, before the first answer", async () => {
        const { show } = openModal();
        const list = await show("7041");
        expect(screen.queryByText(EMPTY)).toBeNull();
        await list.fail();
        expect(screen.queryByText(EMPTY)).toBeNull();
        expect(screen.getByRole("alert")).toBeInTheDocument();
    });

    it("keeps the newer request loading when an older one ends", async () => {
        const { show } = openModal();
        const listA = await show("7041");
        const listB = await show("7042");
        await listA.fail();
        expect(screen.queryByText(EMPTY)).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(mocks.toast.error).not.toHaveBeenCalled();
        expect(refreshButton()).toBeDisabled();
        await listB.answer(200, { reports: [makeReport("927", "7042")] });
        expect(files()).toEqual(["report-927.pdf"]);
    });

    it("ignores the previous opening of the same project", async () => {
        const { show, close } = openModal();
        const first = await show("7041");
        close();
        const second = await show("7041");
        await second.answer(200, { reports: [makeReport("919", "7041")] });
        await first.answer(200, { reports: [makeReport("918", "7041")] });
        expect(files()).toEqual(["report-919.pdf"]);
    });

    it.each<[string, unknown]>([
        ["another project", { reports: [makeReport("918", "7041"), makeReport("927", "7042")] }],
        ["no list", {}],
        ["an incomplete row", { reports: [{ id: "918", projectId: "7041" }] }],
    ])("does not make rows reviewable when the answer has %s", async (_case, body) => {
        const { show } = openModal();
        await (await show("7041")).answer(200, body);
        expect(files()).toEqual([]);
        expect(screen.queryByRole("button", { name: "อนุมัติ" })).toBeNull();
        expect(screen.queryByText(EMPTY)).toBeNull();
        expect(screen.getByRole("alert")).toBeInTheDocument();
    });
});

describe("ProjectReportsModal reviews", () => {
    it("does not touch another project when an older review succeeds", async () => {
        const { show, close } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        approve();
        close();
        const listB = await show("7042");
        await patches()[0].answer(200, {
            report: makeReport("918", "7041", { status: REPORT_STATUS.APPROVED }),
        });
        // The list of another project is still loading.
        expect(refreshButton()).toBeDisabled();
        expect(mocks.fetchProjects).toHaveBeenCalledOnce();
        await listB.answer(200, { reports: [makeReport("927", "7042")] });
        expect(files()).toEqual(["report-927.pdf"]);
        expect(screen.getByRole("button", { name: "อนุมัติ" })).toBeEnabled();
        expect(gets("7041")).toHaveLength(1);
    });

    it("keeps a newer review locked when an older one ends", async () => {
        const { show, close } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        approve();
        close();
        await (await show("7042")).answer(200, { reports: [makeReport("927", "7042")] });
        approve();
        expect(patches()).toHaveLength(2);
        await patches()[0].answer(500, { error: "ล้มเหลว" });
        expect(screen.getByRole("button", { name: "อนุมัติ" })).toBeDisabled();
        // The admin still learns the outcome, and for which project.
        expect(JSON.stringify(mocks.toast.error.mock.calls)).toContain("โครงการ 7041");
    });

    it("sends one request for a double click", async () => {
        const { show } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        const button = screen.getByRole("button", { name: "อนุมัติ" });
        act(() => {
            button.click();
            button.click();
        });
        expect(patches()).toHaveLength(1);
    });

    it.each([
        ["cleared", "", ""],
        ["replaced", "ข้อความใหม่", "ข้อความใหม่"],
        ["left alone", null, undefined],
    ])("sends a stored note that was %s", async (_case, typed, sent) => {
        const { show } = openModal();
        await (await show("7041")).answer(200, {
            reports: [makeReport("918", "7041", { adminNote: "กรุณาแก้ไขเอกสารแนบ" })],
        });
        const note = screen.getByRole("textbox");
        expect(note).toHaveValue("กรุณาแก้ไขเอกสารแนบ");
        if (typed !== null) fireEvent.change(note, { target: { value: typed } });
        approve();
        expect(patches()[0].body?.adminNote).toBe(sent);
    });

    it("locks every review button while one review is being sent", async () => {
        const { show } = openModal();
        const rows = [makeReport("918", "7041"), makeReport("919", "7041")];
        await (await show("7041")).answer(200, { reports: rows });
        const buttons = () => screen.getAllByRole("button", { name: /^(อนุมัติ|ให้แก้ไข)$/ });
        const notes = () => screen.getAllByRole("textbox");
        fireEvent.click(buttons()[0]);

        expect(buttons()).toHaveLength(4);
        buttons().forEach((button) => expect(button).toBeDisabled());
        // Only the note that was sent is locked. Only its row shows progress.
        expect(notes()[0]).toBeDisabled();
        expect(notes()[1]).toBeEnabled();
        expect(document.querySelectorAll("li .animate-spin")).toHaveLength(1);

        await patches()[0].answer(500, { error: "ล้มเหลว" });
        [...buttons(), ...notes()].forEach((control) => expect(control).toBeEnabled());
    });

    it("accepts the next review while the project list is still refreshing", async () => {
        const { show } = openModal();
        await (await show("7041")).answer(200, {
            reports: [makeReport("918", "7041"), makeReport("919", "7041")],
        });
        mocks.fetchProjects.mockReturnValue(new Promise(() => undefined));
        fireEvent.click(screen.getAllByRole("button", { name: "อนุมัติ" })[0]);
        await patches()[0].answer(200, {
            report: makeReport("918", "7041", { status: REPORT_STATUS.APPROVED }),
        });
        expect(mocks.fetchProjects).toHaveBeenCalledOnce();
        expect(refreshButton()).toBeEnabled();
        approve();
        expect(patches().map(({ body }) => body?.reportId)).toEqual(["918", "919"]);
    });

    it("refreshes after a refusal in the same opening and keeps unsent notes", async () => {
        const { show } = openModal();
        const rows = [makeReport("918", "7041"), makeReport("919", "7041")];
        await (await show("7041")).answer(200, { reports: rows });
        fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "ร่างที่ยังไม่ส่ง" } });
        fireEvent.click(screen.getAllByRole("button", { name: "อนุมัติ" })[0]);
        await patches()[0].answer(409, reviewed);
        await gets("7041")[1].answer(200, {
            reports: [{ ...rows[0], status: REPORT_STATUS.NEEDS_REVISION }, rows[1]],
        });
        expect(screen.getAllByRole("textbox")).toHaveLength(1);
        expect(screen.getByRole("textbox")).toHaveValue("ร่างที่ยังไม่ส่ง");
    });

    it("does not carry notes into another project or a new opening", async () => {
        const { show, close } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "ร่างของโครงการแรก" } });
        // The same report id proves that notes are not only keyed by report.
        await (await show("7042")).answer(200, { reports: [makeReport("918", "7042")] });
        expect(screen.getByRole("textbox")).toHaveValue("");
        close();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        expect(screen.getByRole("textbox")).toHaveValue("");
    });

    it("reports a saved review as saved when the project list cannot refresh", async () => {
        const { show } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        mocks.fetchProjects.mockRejectedValue(new Error("offline"));
        approve();
        await patches()[0].answer(200, {
            report: makeReport("918", "7041", { status: REPORT_STATUS.APPROVED }),
        });
        expect(screen.getByText(REPORT_STATUS.APPROVED)).toBeInTheDocument();
        expect(mocks.toast.success).toHaveBeenCalledOnce();
        expect(mocks.toast.warning).toHaveBeenCalledOnce();
        expect(mocks.toast.error).not.toHaveBeenCalled();
    });

    it("reloads instead of failing when a saved review has an unusable body", async () => {
        const { show } = openModal();
        await (await show("7041")).answer(200, { reports: [makeReport("918", "7041")] });
        approve();
        await patches()[0].answer(200, { success: true });
        expect(mocks.toast.error).not.toHaveBeenCalled();
        await gets("7041")[1].answer(200, {
            reports: [makeReport("918", "7041", { status: REPORT_STATUS.APPROVED })],
        });
        expect(screen.getByText(REPORT_STATUS.APPROVED)).toBeInTheDocument();
    });
});
