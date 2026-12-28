import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/server/auth/guards", () => ({
    requireAdminSession: vi.fn(),
    isGuardError: vi.fn(),
}));

vi.mock("@/lib/services/projectService", () => ({
    updateAdminProjectWithAudit: vi.fn(),
}));

vi.mock("@/lib/services/userService", () => ({
    getCoOwnerUserOptions: vi.fn(),
}));

import { requireAdminSession, isGuardError } from "@/lib/server/auth/guards";
import {
    updateAdminProjectWithAudit,
} from "@/lib/services/projectService";
import { publicApiError } from "@/lib/shared/http/apiError";
import { getCoOwnerUserOptions } from "@/lib/services/userService";
import {
    GET,
    PUT,
} from "@/app/api/(admin)/admin/project-co-owners/route";

const mockedRequireAdminSession = vi.mocked(requireAdminSession);
const mockedIsGuardError = vi.mocked(isGuardError);
const mockedGetCoOwnerUserOptions = vi.mocked(getCoOwnerUserOptions);
const mockedUpdate = vi.mocked(updateAdminProjectWithAudit);

describe("admin project co-owners route", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockedIsGuardError.mockImplementation(
            (result): result is NextResponse => result instanceof NextResponse,
        );
        mockedRequireAdminSession.mockResolvedValue({
            session: {
                user: {
                    id: "1",
                    role: "admin",
                    email: "admin@test.com",
                },
            },
            userId: "1",
        } as never);
    });

    it("returns co-owner user options", async () => {
        mockedGetCoOwnerUserOptions.mockResolvedValue([
            {
                id: "1",
                name: "ผู้ดูแลระบบ",
                email: "admin@test.com",
            },
        ]);

        const response = await GET();
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.users).toEqual([
            {
                id: "1",
                name: "ผู้ดูแลระบบ",
                email: "admin@test.com",
            },
        ]);
    });

    it("updates project co-owners with actor id from session", async () => {
        mockedUpdate.mockResolvedValue({
            changed: true,
            project: {
                version: 4,
                allowCoOwners: true,
                coOwners: [
                    {
                        id: "2",
                        name: "แอดมินร่วม",
                        email: "co@test.com",
                    },
                ],
            },
        } as never);

        const request = new Request(
            "http://localhost/api/admin/project-co-owners",
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId: 10,
                    expectedVersion: 3,
                    allowCoOwners: true,
                    coOwnerUserIds: [2],
                }),
            },
        );

        const response = await PUT(request);
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(mockedUpdate).toHaveBeenCalledWith(
            {
                projectId: 10,
                expectedVersion: 3,
                allowCoOwners: true,
                coOwnerUserIds: [2],
            },
            expect.objectContaining({ actorUserId: "1" }),
        );
        expect(body).toMatchObject({ allowCoOwners: true, version: 4 });
        expect(body.message).toBe("อัปเดตเจ้าของร่วมโครงการสำเร็จ");
    });

    it("returns 400 for invalid co-owner payload", async () => {
        const request = new Request(
            "http://localhost/api/admin/project-co-owners",
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId: 10,
                    expectedVersion: 3,
                    allowCoOwners: true,
                    coOwnerUserIds: [0],
                }),
            },
        );

        const response = await PUT(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.error).toBe("รหัสผู้ใช้ไม่ถูกต้อง");
        expect(mockedUpdate).not.toHaveBeenCalled();
    });

    it("returns 400 when co-owners are enabled without selected admins", async () => {
        const request = new Request(
            "http://localhost/api/admin/project-co-owners",
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId: 10,
                    expectedVersion: 3,
                    allowCoOwners: true,
                    coOwnerUserIds: [],
                }),
            },
        );

        const response = await PUT(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.error).toBe("กรุณาเลือกเจ้าของร่วมอย่างน้อย 1 คน");
        expect(mockedUpdate).not.toHaveBeenCalled();
    });

    it("returns 400 when service rejects an unknown co-owner user", async () => {
        mockedUpdate.mockRejectedValue(
            publicApiError(400, "เลือกได้เฉพาะผู้ใช้ที่มีอยู่ในระบบเท่านั้น"),
        );

        const request = new Request(
            "http://localhost/api/admin/project-co-owners",
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId: 10,
                    expectedVersion: 3,
                    allowCoOwners: true,
                    coOwnerUserIds: [4],
                }),
            },
        );

        const response = await PUT(request);
        const body = await response.json();

        expect(response.status).toBe(400);
        expect(body.error).toBe("เลือกได้เฉพาะผู้ใช้ที่มีอยู่ในระบบเท่านั้น");
    });

    it("returns 404 when the project is archived", async () => {
        mockedUpdate.mockRejectedValue(
            new Error("PROJECT_NOT_FOUND"),
        );

        const request = new Request(
            "http://localhost/api/admin/project-co-owners",
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    projectId: 10,
                    expectedVersion: 3,
                    allowCoOwners: true,
                    coOwnerUserIds: [4],
                }),
            },
        );

        const response = await PUT(request);

        expect(response.status).toBe(404);
    });

    it("refuses the older request without a version", async () => {
        const response = await PUT(
            new Request("http://localhost/api/admin/project-co-owners", {
                method: "PUT",
                body: JSON.stringify({
                    projectId: 10,
                    allowCoOwners: false,
                    coOwnerUserIds: [],
                }),
            }),
        );
        expect(response.status).toBe(400);
        expect(mockedUpdate).not.toHaveBeenCalled();
    });
});
