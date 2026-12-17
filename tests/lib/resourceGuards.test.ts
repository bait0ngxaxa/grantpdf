// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
    requireResourceOwner,
    requireResourceOwnerOrAdmin,
    requireUserSession,
} from "@/lib/server/auth/guards";
import { auth } from "@/lib/server/auth/session";

vi.mock("@/lib/server/auth/session", () => ({ auth: vi.fn() }));

const member = {
    userId: 7,
    session: { user: { id: "7", role: "member" }, expires: "2030-01-01T00:00:00Z" },
};

it("denies unauthenticated requests and invalid session IDs", async () => {
    vi.mocked(auth)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...member.session, user: { id: "0" } });
    expect(await requireUserSession()).toMatchObject({ status: 401 });
    expect(await requireUserSession()).toMatchObject({ status: 401 });
});

it("accepts matching owners and denies malformed or foreign ownership", () => {
    expect(requireResourceOwner(member, "7", "Denied")).toBeNull();
    for (const owner of [null, "7x", 7.5, 8]) {
        expect(requireResourceOwnerOrAdmin(member, owner, "Denied")?.status).toBe(403);
    }
});

it("permits an admin override only for the policy that grants it", () => {
    const admin = { ...member, session: { ...member.session, user: { id: "7", role: "admin" } } };
    expect(requireResourceOwner(admin, 8, "Denied")?.status).toBe(403);
    expect(requireResourceOwnerOrAdmin(admin, 8, "Denied")).toBeNull();
});
