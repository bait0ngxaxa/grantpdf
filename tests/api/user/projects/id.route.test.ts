import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/auth/session", () => ({
    auth: vi.fn(),
}));

vi.mock("@/lib/server/rate-limit/rateLimit", () => ({
    applyRateLimit: vi.fn(),
}));

vi.mock("@/lib/services/projectService", () => ({
    updateProjectWithAudit: vi.fn(),
    deleteProjectWithAudit: vi.fn(),
    getEditableProject: vi.fn(),
}));

import { auth } from "@/lib/server/auth/session";
import { applyRateLimit } from "@/lib/server/rate-limit/rateLimit";
import {
    deleteProjectWithAudit,
    getEditableProject,
    updateProjectWithAudit,
} from "@/lib/services/projectService";
import { publicApiError } from "@/lib/shared/http/apiError";
import { DELETE, GET, PUT } from "@/app/api/(user)/projects/[id]/route";

const mockedAuth = vi.mocked(auth);
const mockedApplyRateLimit = vi.mocked(applyRateLimit);
const mockedDeleteProjectWithAudit = vi.mocked(deleteProjectWithAudit);

function buildParams(id: string): Promise<{ id: string }> {
    return Promise.resolve({ id });
}

describe("user projects [id] route DELETE", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockedAuth.mockResolvedValue({
            user: {
                id: "7",
                email: "co-owner@example.com",
            },
        } as never);
        mockedApplyRateLimit.mockResolvedValue({
            success: true,
            headers: new Headers(),
        } as never);
    });

    it("returns 403 when a co-owner tries to delete a project", async () => {
        mockedDeleteProjectWithAudit.mockRejectedValue(
            new Error("PROJECT_DELETE_FORBIDDEN"),
        );

        const request = new Request("http://localhost/api/projects/10?expectedVersion=3", {
            method: "DELETE",
        });
        const response = await DELETE(request as never, {
            params: buildParams("10"),
        });
        const body = await response.json();

        expect(response.status).toBe(403);
        expect(body).toEqual({
            error: "เฉพาะเจ้าของโครงการเท่านั้นที่ลบโครงการได้",
        });
        expect(mockedDeleteProjectWithAudit).toHaveBeenCalledWith(
            10,
            7,
            3,
            expect.objectContaining({
                actorUserId: "7",
                actorEmail: "co-owner@example.com",
            }),
        );
    });

    it("allows the project owner to delete a project", async () => {
        mockedDeleteProjectWithAudit.mockResolvedValue(undefined);

        const request = new Request("http://localhost/api/projects/10?expectedVersion=3", {
            method: "DELETE",
        });
        const response = await DELETE(request as never, {
            params: buildParams("10"),
        });
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body).toEqual({ message: "ลบโครงการสำเร็จ" });
        expect(mockedDeleteProjectWithAudit).toHaveBeenCalledWith(
            10,
            7,
            3,
            expect.objectContaining({
                actorUserId: "7",
                actorEmail: "co-owner@example.com",
            }),
        );
    });

    it.each(["", "?expectedVersion=", "?expectedVersion=0", "?expectedVersion=1.5", "?expectedVersion=true", "?expectedVersion=9999999999"])(
        "refuses to delete without a valid version (%s)",
        async (query) => {
            const response = await DELETE(
                new Request(`http://localhost/api/projects/10${query}`, { method: "DELETE" }) as never,
                { params: buildParams("10") },
            );
            expect(response.status).toBe(400);
            expect((await response.json()).error).toContain("กรุณารีเฟรชหน้า");
            expect(mockedDeleteProjectWithAudit).not.toHaveBeenCalled();
        },
    );

    const put = (body: unknown): Promise<Response> =>
        PUT(
            new Request("http://localhost/api/projects/10", {
                method: "PUT",
                body: JSON.stringify(body),
            }) as never,
            { params: buildParams("10") },
        );

    it("refuses an edit from a page that sends no version", async () => {
        const response = await put({ name: "โครงการ" });
        expect(response.status).toBe(400);
        expect(vi.mocked(updateProjectWithAudit)).not.toHaveBeenCalled();
    });

    it("tells a version conflict apart from a name conflict", async () => {
        const body = { name: "โครงการ", expectedVersion: 3 };
        vi.mocked(updateProjectWithAudit).mockRejectedValueOnce(
            publicApiError(409, "ข้อมูลเปลี่ยน", "PROJECT_VERSION_CONFLICT"),
        );
        const stale = await put(body);
        expect(stale.status).toBe(409);
        expect(await stale.json()).toEqual({
            error: "ข้อมูลเปลี่ยน",
            code: "PROJECT_VERSION_CONFLICT",
        });

        vi.mocked(updateProjectWithAudit).mockRejectedValueOnce(
            new Error("PROJECT_NAME_CONFLICT"),
        );
        const duplicate = await put(body);
        expect(duplicate.status).toBe(409);
        expect(await duplicate.json()).toEqual({ error: "มีชื่อโครงการนี้อยู่แล้ว" });
    });

    it("hides inaccessible projects from the edit form lookup", async () => {
        vi.mocked(getEditableProject).mockResolvedValue(null);
        const response = await GET(new Request("http://localhost") as never, {
            params: buildParams("10"),
        });
        expect(response.status).toBe(404);
        expect(vi.mocked(getEditableProject)).toHaveBeenCalledWith(10, 7);
    });
});
