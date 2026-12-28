import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPORT_STATUS, REPORT_TYPES } from "@/lib/shared/constants";
import type { Project, ProjectReport } from "@/type";

const toastMocks = vi.hoisted(() => ({
    success: vi.fn(),
    error: vi.fn(),
}));

vi.mock("sonner", () => ({
    toast: toastMocks,
}));

import { ProjectReportModal } from "@/app/(dashboard)/userdashboard/components/modals/ProjectReportModal";
import { FILE_UPLOAD } from "@/lib/shared/constants";
import { json, stubServer } from "../../../../../lib/client/upload/fakeServer";

const project: Project = {
    id: "88",
    name: "โครงการทดสอบ",
    description: "รายละเอียด",
    status: "กำลังดำเนินการ",
    created_at: "2026-01-01T00:00:00.000Z",
    version: 1,
    updated_at: "2026-01-01T00:00:00.000Z",
    files: [],
    reports: [],
    _count: {
        files: 0,
    },
};

const submittedReport: ProjectReport = {
    id: "9001",
    projectId: "88",
    userId: "7",
    fileId: "501",
    reportType: REPORT_TYPES.PROGRESS,
    status: REPORT_STATUS.PENDING_REVIEW,
    note: "",
    submittedAt: "2026-01-02T00:00:00.000Z",
    file: {
        id: "501",
        originalFileName: "report.pdf",
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
        fileExtension: ".pdf",
        downloadUrl: "/api/user-docs/download/501",
        previewUrl: "/api/preview?fileId=501&type=userFile",
    },
};

describe("ProjectReportModal", () => {
    let server: ReturnType<typeof stubServer>;
    const submissions = () => server.attempts.filter(({ method }) => method === "POST");

    beforeEach(() => {
        vi.clearAllMocks();
        window.sessionStorage.clear();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(FILE_UPLOAD as { RETRY_BASE_DELAY_MS: number }, "RETRY_BASE_DELAY_MS", "get").mockReturnValue(1);
        server = stubServer((id) => ({
            report: { ...submittedReport, id: String(id) },
            message: "ส่งรายงานโครงการสำเร็จ",
        }));
        const send = fetch;
        vi.stubGlobal("fetch", (url: string, init?: RequestInit) =>
            init?.method === "POST" ? send(url, init) : Promise.resolve(json({ reports: [] })));
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function selectFile(content = "report"): void {
        const input = document.querySelector<HTMLInputElement>('input[type="file"]');
        if (!input) throw new Error("File input is missing");
        fireEvent.change(input, {
            target: { files: [new File([content], "report.pdf", { type: "application/pdf" })] },
        });
    }
    const clickSubmit = (): void => {
        fireEvent.click(screen.getByRole("button", { name: /ส่งรายงาน$/ }));
    };

    it("replays a lost submission after the modal is closed and reopened", async () => {
        const onClose = vi.fn();
        const modal = (isOpen: boolean, current = project) => (
            <ProjectReportModal isOpen={isOpen} project={current} userId="7" onClose={onClose} />
        );
        const { rerender } = render(modal(true));
        selectFile();
        server.script.push("lost", "lost", "lost");
        clickSubmit();
        expect(await screen.findByText("ยังไม่สามารถยืนยันผลการบันทึกได้")).toBeInTheDocument();
        expect(toastMocks.success).not.toHaveBeenCalled();

        rerender(modal(false));
        rerender(modal(true, { ...project, id: "89" }));
        expect(screen.queryByRole("alert")).toBeNull();
        rerender(modal(true));
        fireEvent.click(screen.getByRole("button", { name: "ตรวจสอบคำขอเดิมอีกครั้ง" }));
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(new Set(submissions().map(({ key }) => key)).size).toBe(1);
        expect(server.stored.size).toBe(1);
    });

    it("does not repeat a lost report under a co-owner who signed in meanwhile", async () => {
        const onClose = vi.fn();
        render(<ProjectReportModal isOpen project={project} userId="7" onClose={onClose} />);
        server.account.current = "7";
        selectFile();
        server.script.push("lost", "lost", "lost");
        clickSubmit();
        await screen.findByText("ยังไม่สามารถยืนยันผลการบันทึกได้");
        server.account.current = "8";
        fireEvent.click(screen.getByRole("button", { name: "ตรวจสอบคำขอเดิมอีกครั้ง" }));
        expect(await screen.findByText("บัญชีที่เข้าสู่ระบบเปลี่ยนไปแล้ว")).toBeInTheDocument();
        expect(server.stored.size).toBe(1);
        expect(onClose).not.toHaveBeenCalled();

        server.account.current = "7";
        fireEvent.click(screen.getByRole("button", { name: "ตรวจสอบคำขอเดิมอีกครั้ง" }));
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(server.stored.size).toBe(1);
    });

    it("submits once for a double click and allows an identical later report", async () => {
        const onClose = vi.fn();
        render(<ProjectReportModal isOpen project={project} userId="7" onClose={onClose} />);
        for (const count of [1, 2]) {
            selectFile();
            await waitFor(() => expect(screen.getByRole("button", { name: /ส่งรายงาน$/ })).toBeEnabled());
            const button = screen.getByRole("button", { name: /ส่งรายงาน$/ });
            act(() => {
                button.click();
                button.click();
            });
            await waitFor(() => expect(onClose).toHaveBeenCalledTimes(count));
            expect(server.stored.size).toBe(count);
        }
        expect(submissions()).toHaveLength(2);
    });

    it("does not present a stored report as failed when the dashboard refresh fails", async () => {
        const onClose = vi.fn();
        render(
            <ProjectReportModal isOpen project={project} userId="7" onClose={onClose}
                onReportSubmitted={() => Promise.reject(new Error("REFRESH_FAILED"))} />,
        );
        selectFile();
        clickSubmit();
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(toastMocks.error).not.toHaveBeenCalled();
        expect(toastMocks.success).toHaveBeenCalledOnce();
    });

    it("refreshes project metadata after a report is submitted", async () => {
        const onClose = vi.fn();
        const onReportSubmitted = vi.fn().mockResolvedValue(undefined);
        render(
            <ProjectReportModal
                isOpen
                project={project}
                userId="7"
                onClose={onClose}
                onReportSubmitted={onReportSubmitted}
            />,
        );

        const fileInput = document.querySelector<HTMLInputElement>(
            'input[type="file"]',
        );
        expect(fileInput).not.toBeNull();

        fireEvent.change(fileInput as HTMLInputElement, {
            target: {
                files: [
                    new File(["report"], "report.pdf", {
                        type: "application/pdf",
                    }),
                ],
            },
        });
        fireEvent.click(screen.getByRole("button", { name: /ส่งรายงาน$/ }));

        await waitFor(() => {
            expect(onReportSubmitted).toHaveBeenCalledOnce();
        });
        expect(onClose).toHaveBeenCalledOnce();
        expect(toastMocks.success).toHaveBeenCalledWith(
            "ส่งรายงานโครงการสำเร็จ",
        );
    });
});
