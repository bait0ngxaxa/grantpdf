import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ guard: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/server/auth/guards", () => ({
    requireAdminSession: mocks.guard,
    isGuardError: (value: unknown) => value instanceof NextResponse,
}));
vi.mock("@/lib/server/rate-limit/adminMutationRateLimit", () => ({
    applyAdminMutationRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/services/projectReportService", () => ({
    getProjectReportsForAdmin: vi.fn(),
    updateProjectReportStatusWithAudit: mocks.review,
}));

import { PATCH } from "@/app/api/(admin)/admin/reports/route";
import { publicApiError } from "@/lib/shared/http/apiError";

const body = { projectId: "7041", reportId: "918", status: "อนุมัติแล้ว" };
const send = (data: unknown) =>
    PATCH(
        new Request("http://test/api/admin/reports", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(data),
        }),
    );

describe("PATCH /api/admin/reports", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.guard.mockResolvedValue({ session: { user: { id: "3", role: "admin" } }, userId: "3" });
        mocks.review.mockResolvedValue({ id: "918", projectId: "7041" });
    });

    it("passes both ids and the reviewer from the session", async () => {
        const response = await send({ ...body, reviewedBy: 99 });
        expect(response.status).toBe(200);
        expect(mocks.review).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                projectId: 7041,
                reportId: 918,
                reviewedBy: 3,
                audit: expect.objectContaining({ actorUserId: "3" }),
            }),
        );
    });

    it.each([undefined, null, "abc", "7041x", 0])(
        "asks an older page that sends project %s to refresh",
        async (projectId) => {
            const response = await send({ ...body, projectId });
            expect(response.status).toBe(400);
            expect((await response.json()).error).toContain("กรุณารีเฟรชหน้า");
            expect(mocks.review).not.toHaveBeenCalled();
        },
    );

    it.each([
        ["a report of another project", publicApiError(404, "ไม่พบรายงาน"), 404],
        ["a former admin", publicApiError(403, "ไม่มีสิทธิ์"), 403],
        ["a finished review", new Error("PROJECT_REPORT_ALREADY_REVIEWED"), 409],
    ])("answers safely for %s", async (_case, error, status) => {
        mocks.review.mockRejectedValue(error);
        const response = await send(body);
        expect(response.status).toBe(status);
        expect(Object.keys(await response.json())).toEqual(["error"]);
    });
});
