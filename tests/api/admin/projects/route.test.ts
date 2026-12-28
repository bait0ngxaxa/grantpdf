import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/server/auth/guards", () => ({
    requireAdminSession: vi.fn(),
    isGuardError: vi.fn(),
}));

vi.mock("@/lib/services/projectService", () => ({
    getAllProjectsPaginated: vi.fn(),
    updateAdminProjectWithAudit: vi.fn(),
}));

import { requireAdminSession, isGuardError } from "@/lib/server/auth/guards";
import {
    getAllProjectsPaginated,
    updateAdminProjectWithAudit,
} from "@/lib/services/projectService";
import { GET, PUT } from "@/app/api/(admin)/admin/projects/route";
import { PAGINATION } from "@/lib/shared/constants";
import { publicApiError } from "@/lib/shared/http/apiError";

const mockedRequireAdminSession = vi.mocked(requireAdminSession);
const mockedIsGuardError = vi.mocked(isGuardError);
const mockedGetAllProjectsPaginated = vi.mocked(getAllProjectsPaginated);
const mockedUpdate = vi.mocked(updateAdminProjectWithAudit);

describe("admin projects route GET", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockedIsGuardError.mockImplementation(
            (result): result is NextResponse => result instanceof NextResponse,
        );
    });

    it("forwards search filters and clamps oversized limits", async () => {
        mockedRequireAdminSession.mockResolvedValue({
            session: { user: { id: "1", role: "admin" } },
            userId: "1",
        } as never);
        mockedGetAllProjectsPaginated.mockResolvedValue({
            projects: [],
            totalFiles: 0,
            total: 0,
            page: 1,
            totalPages: 0,
        });

        const request = new Request(
            "http://localhost/api/admin/projects?page=1&limit=999&search=budget&status=อนุมัติ&fileType=pdf&programId=12&sortBy=createdAtAsc",
        );
        const response = await GET(request as never);

        expect(response.status).toBe(200);
        expect(mockedGetAllProjectsPaginated).toHaveBeenCalledWith({
            page: 1,
            limit: PAGINATION.ADMIN_PROJECTS_API_PAGE_LIMIT,
            programId: 12,
            search: "budget",
            status: "อนุมัติ",
            fileType: "pdf",
            sortBy: "createdAtAsc",
        });
    });
});

describe("admin projects route PUT", () => {
    const put = (body: unknown): Promise<Response> =>
        PUT(
            new Request("http://localhost/api/admin/projects", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
            }),
        );

    beforeEach(() => {
        vi.clearAllMocks();
        mockedIsGuardError.mockImplementation(
            (result): result is NextResponse => result instanceof NextResponse,
        );
        mockedRequireAdminSession.mockResolvedValue({
            session: { user: { id: "1", role: "admin", email: "admin@test.com" } },
            userId: "1",
        } as never);
    });

    it("passes exactly the submitted fields to one combined mutation", async () => {
        mockedUpdate.mockResolvedValue({
            changed: true,
            project: { id: "10", version: 4 },
        } as never);

        const response = await put({
            projectId: "10",
            expectedVersion: 3,
            status: "อนุมัติ",
            statusNote: "",
            programId: null,
            allowCoOwners: true,
            coOwnerUserIds: [2],
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            success: true,
            changed: true,
            project: { version: 4 },
        });
        expect(mockedUpdate).toHaveBeenCalledExactlyOnceWith(
            {
                projectId: 10,
                expectedVersion: 3,
                status: "อนุมัติ",
                statusNote: "",
                programId: null,
                allowCoOwners: true,
                coOwnerUserIds: [2],
            },
            expect.objectContaining({
                actorUserId: "1",
                actorEmail: "admin@test.com",
            }),
        );
    });

    it("refuses the request of a page opened before versions existed", async () => {
        const response = await put({
            projectId: "10",
            status: "อนุมัติ",
            statusNote: "",
            programId: 3,
        });
        expect(response.status).toBe(400);
        expect((await response.json()).error).toContain("กรุณารีเฟรชหน้า");
        expect(mockedUpdate).not.toHaveBeenCalled();
    });

    it("stops non-admins before the mutation", async () => {
        mockedRequireAdminSession.mockResolvedValue(
            NextResponse.json({}, { status: 403 }),
        );
        const response = await put({ projectId: 10, expectedVersion: 3, status: "อนุมัติ" });
        expect(response.status).toBe(403);
        expect(mockedUpdate).not.toHaveBeenCalled();
    });

    it.each([
        [new Error("PROJECT_NOT_FOUND"), 404, { error: "ไม่พบโครงการ" }],
        [
            publicApiError(400, "โครงการหลักที่เลือกไม่ถูกต้อง"),
            400,
            { error: "โครงการหลักที่เลือกไม่ถูกต้อง" },
        ],
        [
            publicApiError(409, "ข้อมูลเปลี่ยน", "PROJECT_VERSION_CONFLICT"),
            409,
            { error: "ข้อมูลเปลี่ยน", code: "PROJECT_VERSION_CONFLICT" },
        ],
    ])("maps service refusals", async (error, status, body) => {
        mockedUpdate.mockRejectedValue(error);
        const response = await put({ projectId: 10, expectedVersion: 3, programId: 3 });
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual(body);
    });
});
