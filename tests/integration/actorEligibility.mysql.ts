import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import { updateProjectReportStatusWithAudit } from "@/lib/services/projectReportService";
import { updateAdminProjectWithAudit } from "@/lib/services/projectService/adminMutations";
import { deleteProjectWithAudit, updateProjectWithAudit } from "@/lib/services/projectService/editMutations";
import { softDeleteUser } from "@/lib/services/userService/softDelete";
import { updateUser } from "@/lib/services/userService/mutations";
import { REPORT_STATUS } from "@/lib/shared/constants";
import { createUser, injectFaults, missingUserId, projectState, removeFixtures, waitForStatement } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);
afterAll(async () => {
    await prisma.$disconnect();
});
afterEach(async () => {
    vi.restoreAllMocks();
    await removeFixtures();
});

let admin: number, owner: number, member: number, added: number, projectId: number, reportId: number;
beforeEach(async () => {
    [admin, owner, member, added] = [
        await createUser({ role: "admin" }),
        await createUser(),
        await createUser(),
        await createUser(),
    ];
    projectId = (
        await prisma.project.create({
            data: {
                userId: owner,
                name: randomUUID(),
                allowCoOwners: true,
                coOwners: { create: { coOwnerUserId: member } },
            },
        })
    ).id;
    const file = await prisma.userFile.create({
        data: {
            userId: member,
            projectId,
            originalFileName: "r.pdf",
            storagePath: `storage/reports/${randomUUID()}`,
            fileExtension: "pdf",
        },
    });
    reportId = (
        await prisma.projectReport.create({
            data: { userId: member, projectId, fileId: file.id, reportType: "รายงานความก้าวหน้า" },
        })
    ).id;
});

// Each action starts where a route is after its session guard has passed.
type Action = (actorId: number) => Promise<unknown>;
const audit = (actorId: number) => ({ actorUserId: String(actorId) });
const edit: Action = (id) => updateProjectWithAudit(projectId, id, 1, "ชื่อใหม่", undefined, audit(id));
const archive: Action = (id) => deleteProjectWithAudit(projectId, id, 1, audit(id));
const setStatus: Action = (id) =>
    updateAdminProjectWithAudit({ projectId, expectedVersion: 1, status: "อนุมัติ" }, audit(id));
const setMembers: Action = (id) =>
    updateAdminProjectWithAudit({ projectId, expectedVersion: 1, coOwnerUserIds: [added] }, audit(id));
const review: Action = (id) =>
    updateProjectReportStatusWithAudit({
        projectId,
        reportId,
        status: REPORT_STATUS.APPROVED,
        reviewedBy: id,
        audit: audit(id),
    });

const userActions: [string, Action][] = [["edit", edit], ["archive", archive]];
const adminActions: [string, Action][] = [["status", setStatus], ["members", setMembers], ["review", review]];
const hidden = { message: "PROJECT_NOT_FOUND" };
const forbidden = { status: 403 };

const inactive: Prisma.UserUpdateInput = { status: "inactive" };
const deleted: Prisma.UserUpdateInput = { status: "deleted", deletedAt: new Date("2026-01-01T00:00:00Z") };
const accountStates: [string, Prisma.UserUpdateInput][] = [
    ["inactive", inactive],
    ["soft-deleted", deleted],
    ["marked deleted by date only", { deletedAt: new Date("2026-01-01T00:00:00Z") }],
];
const setAccount = (id: number, data: Prisma.UserUpdateInput) => prisma.user.update({ where: { id }, data });

/** The refusal must leave the project, report, audits and events untouched. */
async function expectRefusal(action: Action, actorId: number, error: object): Promise<void> {
    const before = await projectState(projectId);
    await expect(action(actorId)).rejects.toMatchObject(error);
    expect(await projectState(projectId)).toEqual(before);
}

describe("eligible actors", () => {
    it.each<[string, () => number, Action]>([
        ["owner edits", () => owner, edit],
        ["owner archives", () => owner, archive],
        ["co-owner edits", () => member, edit],
        ["admin changes the status", () => admin, setStatus],
        ["admin changes members", () => admin, setMembers],
        ["admin reviews", () => admin, review],
    ])("lets an active %s", async (_case, actor, action) => {
        await action(actor());
        const state = await projectState(projectId);
        expect(state.audits.map((row) => row.actorUserId)).toEqual([actor()]);
    });

    it("still refuses to let a co-owner archive", async () => {
        await expectRefusal(archive, member, { message: "PROJECT_DELETE_FORBIDDEN" });
    });
});

describe.each(accountStates)("an actor whose account is %s", (_state, data) => {
    it.each(userActions)("cannot %s as the owner", async (_name, action) => {
        await setAccount(owner, data);
        await expectRefusal(action, owner, hidden);
    });
    it("cannot edit as a co-owner", async () => {
        await setAccount(member, data);
        await expectRefusal(edit, member, hidden);
    });
    it.each(adminActions)("cannot save %s as an admin", async (_name, action) => {
        await setAccount(admin, data);
        await expectRefusal(action, admin, forbidden);
    });
});

describe("an actor without the required access", () => {
    it("cannot edit after the co-owner was removed", async () => {
        await prisma.projectCoOwner.deleteMany({ where: { projectId, coOwnerUserId: member } });
        await expectRefusal(edit, member, hidden);
    });
    it.each(adminActions)("cannot save %s after losing the admin role", async (_name, action) => {
        await setAccount(admin, { role: "member" });
        await expectRefusal(action, admin, forbidden);
    });
    it.each(adminActions)("cannot save %s as the project owner", async (_name, action) => {
        await expectRefusal(action, owner, forbidden);
    });
    it.each(userActions)("cannot %s when the account no longer exists", async (_name, action) => {
        await expectRefusal(action, missingUserId, hidden);
    });
    it.each(adminActions)("cannot save %s when the account no longer exists", async (_name, action) => {
        await expectRefusal(action, missingUserId, forbidden);
    });
    it("gets the same answer whether or not the project exists", async () => {
        await setAccount(admin, { role: "member" });
        await expect(
            updateAdminProjectWithAudit(
                { projectId: missingUserId, expectedVersion: 1, status: "อนุมัติ" },
                audit(admin),
            ),
        ).rejects.toMatchObject(forbidden);
    });
});

describe("account changes that overlap a mutation", () => {
    const races: [string, () => number, Action, Prisma.UserUpdateInput | null, object][] = [
        ["edit after deactivation", () => owner, edit, null, hidden],
        ["archive after deactivation", () => owner, archive, null, hidden],
        ["admin save after deactivation", () => admin, setStatus, null, forbidden],
        ["review after deactivation", () => admin, review, null, forbidden],
        ["admin save after a role downgrade", () => admin, setStatus, { role: "member" }, forbidden],
        ["review after a role downgrade", () => admin, review, { role: "member" }, forbidden],
    ];
    it.each(races)("refuses an %s that commits first", async (_case, actor, action, change, error) => {
        const before = await projectState(projectId);
        let waiting: Promise<unknown> = Promise.resolve();
        await prisma.$transaction(async (tx) => {
            if (change) await tx.user.update({ where: { id: actor() }, data: change });
            else await softDeleteUser(tx, actor(), null);
            waiting = action(actor()).then(
                () => null,
                (reason: unknown) => reason,
            );
            // The mutation is queued on the user row this transaction changed.
            await waitForStatement("FROM User WHERE id =", "FOR SHARE");
        });
        expect(await waiting).toMatchObject(error);
        expect(await projectState(projectId)).toEqual(before);
    });

    it.each<[string, () => number, Action, string, (id: number) => Promise<unknown>]>([
        [
            "archive before a deactivation",
            () => owner,
            archive,
            "project.updateMany",
            (id) => prisma.$transaction((tx) => softDeleteUser(tx, id, null)),
        ],
        [
            "review before a role downgrade",
            () => admin,
            review,
            "projectReport.updateMany",
            (id) => updateUser(id, { role: "member" }),
        ],
    ])("commits an %s that waits for it", async (_case, actor, action, write, changeAccount) => {
        const order: string[] = [];
        let change: Promise<unknown> = Promise.resolve();
        injectFaults({
            [write]: async (run, args) => {
                // The mutation already holds the actor's lock here.
                change = changeAccount(actor()).then(() => order.push("account"));
                await waitForStatement("UPDATE", "User", "SET");
                expect(order).toEqual([]);
                return run(args);
            },
        });
        await action(actor()).then(() => order.push("mutation"));
        await change;
        expect(order).toHaveLength(2);

        const state = await projectState(projectId);
        expect(state.audits.map((row) => row.actorUserId)).toEqual([actor()]);
        const account = await prisma.user.findUniqueOrThrow({ where: { id: actor() } });
        expect([account.status, account.role]).not.toEqual(["active", "admin"]);
        // From now on the same actor is refused.
        await expect(action(actor())).rejects.toBeDefined();
    });
});
