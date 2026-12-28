import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import { updateAdminProjectWithAudit } from "@/lib/services/projectService/adminMutations";
import { bindDocumentProject } from "@/lib/services/projectService/documentProject";
import {
    deleteProjectWithAudit,
    updateProjectWithAudit,
} from "@/lib/services/projectService/editMutations";
import { createUserFileRecord } from "@/lib/document/projectService";
import type { UpdateAdminProjectParams } from "@/lib/services/projectService/types";
import {
    createUser,
    injectFaults,
    missingUserId,
    overlapOnProject,
    projectState,
    recipientsOf,
    removeFixtures,
    type Faults,
} from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);
afterAll(async () => {
    await prisma.$disconnect();
});
afterEach(async () => {
    vi.restoreAllMocks();
    await removeFixtures();
    await prisma.program.deleteMany({ where: { id: { in: [programId, otherProgramId] } } });
});

const conflict = { status: 409, code: "PROJECT_VERSION_CONFLICT" };
const APPROVED = "อนุมัติ";
const CLOSED = "ปิดโครงการ";
let admin: number, owner: number, kept: number, removed: number, added: number;
let projectId: number, programId: number, otherProgramId: number;

type Changes = Omit<UpdateAdminProjectParams, "projectId" | "expectedVersion">;
const save = (changes: Changes, expectedVersion = 1) =>
    updateAdminProjectWithAudit(
        { projectId, expectedVersion, ...changes },
        { actorUserId: String(admin), requestId: "request-1" },
    );
const edit = (userId: number, name: string, expectedVersion = 1) =>
    updateProjectWithAudit(projectId, userId, expectedVersion, name, undefined, {
        actorUserId: String(userId),
    });
const details = (audit: { details: unknown } | undefined) => audit?.details;

beforeEach(async () => {
    [admin, owner, kept, removed, added] = [
        await createUser({ role: "admin" }),
        await createUser(),
        await createUser(),
        await createUser(),
        await createUser(),
    ];
    programId = (await prisma.program.create({ data: { name: randomUUID() } })).id;
    otherProgramId = (await prisma.program.create({ data: { name: randomUUID(), isActive: false } })).id;
    projectId = (
        await prisma.project.create({
            data: {
                userId: owner,
                programId,
                name: randomUUID(),
                statusNote: "หมายเหตุเดิม",
                allowCoOwners: true,
                coOwners: {
                    create: [
                        { coOwnerUserId: kept, assignedById: owner },
                        { coOwnerUserId: removed, assignedById: owner },
                    ],
                },
            },
        })
    ).id;
});

describe("one admin save", () => {
    it("commits status, note, program and members as one version", async () => {
        const before = await projectState(projectId);
        const { changed, project } = await save({
            status: APPROVED,
            statusNote: "ใหม่",
            programId: otherProgramId,
            coOwnerUserIds: [added, kept, kept],
        });
        const after = await projectState(projectId);

        expect(changed).toBe(true);
        expect(JSON.parse(JSON.stringify(project))).toMatchObject({ version: 2, status: APPROVED });
        expect(after.project).toMatchObject({
            version: 2,
            status: APPROVED,
            statusNote: "ใหม่",
            programId: otherProgramId,
        });
        // The unchanged member keeps its row, assigner and date.
        expect(after.project.coOwners[0]).toEqual(before.project.coOwners[0]);
        expect(after.project.coOwners.map((c) => [c.coOwnerUserId, c.assignedById])).toEqual([
            [kept, owner],
            [added, admin],
        ]);

        expect(after.audits.map((a) => a.action)).toEqual([
            "ADMIN_PROJECT_UPDATE",
            "ADMIN_PROJECT_CO_OWNER_UPDATE",
        ]);
        expect(after.audits.every((a) => a.actorUserId === admin && a.requestId === "request-1")).toBe(true);
        expect(details(after.audits[0])).toMatchObject({
            previousVersion: 1,
            newVersion: 2,
            previousStatus: "กำลังดำเนินการ",
            newStatus: APPROVED,
            previousStatusNote: "หมายเหตุเดิม",
            statusNote: "ใหม่",
            previousProgramId: programId,
            programId: otherProgramId,
        });
        expect(details(after.audits[1])).toMatchObject({
            previousVersion: 1,
            newVersion: 2,
            previousAllowCoOwners: true,
            allowCoOwners: true,
            addedCoOwnerUserIds: [added],
            removedCoOwnerUserIds: [removed],
        });

        const [status, assigned] = after.events;
        expect(after.events).toHaveLength(2);
        expect(recipientsOf(status)).toEqual([owner, kept, added]);
        expect(recipientsOf(assigned)).toEqual([added]);
    });

    it.each<[string, () => Changes, () => object]>([
        ["status", () => ({ status: APPROVED }), () => ({ status: APPROVED })],
        ["note", () => ({ statusNote: "ใหม่" }), () => ({ statusNote: "ใหม่" })],
        ["cleared note", () => ({ statusNote: "" }), () => ({ statusNote: null })],
        ["program", () => ({ programId: otherProgramId }), () => ({ programId: otherProgramId })],
        ["cleared program", () => ({ programId: null }), () => ({ programId: null })],
    ])("changes only the %s and leaves the rest and hidden members alone", async (_field, changes, expected) => {
        await prisma.user.update({ where: { id: removed }, data: { status: "deleted", deletedAt: new Date() } });
        const before = await projectState(projectId);
        await save(changes());
        const after = await projectState(projectId);

        expect(after.project).toEqual({
            ...before.project,
            ...expected(),
            version: 2,
            updated_at: expect.any(Date),
        });
        expect(after.audits.map((a) => a.action)).toEqual(["ADMIN_PROJECT_UPDATE"]);
        // An inactive member keeps the row but no longer hears about the project.
        expect(after.events.map(recipientsOf)).toEqual([[owner, kept]]);
    });

    it("changes only members without a status event or a repeated assignment event", async () => {
        await save({ coOwnerUserIds: [kept, added] });
        const after = await projectState(projectId);
        expect(after.project).toMatchObject({ version: 2, statusNote: "หมายเหตุเดิม", programId });
        expect(after.audits.map((a) => a.action)).toEqual(["ADMIN_PROJECT_CO_OWNER_UPDATE"]);
        expect(after.events.map((e) => [e.type, recipientsOf(e)])).toEqual([
            ["PROJECT_CO_OWNER_ASSIGNED", [added]],
        ]);
    });

    it("keeps hidden inactive members on replacement and clears all of them on disable", async () => {
        await prisma.user.update({ where: { id: removed }, data: { status: "deleted", deletedAt: new Date() } });
        await save({ coOwnerUserIds: [kept, added] });
        const replaced = await projectState(projectId);
        expect(replaced.project.coOwners.map((c) => c.coOwnerUserId)).toEqual([kept, removed, added]);
        expect(details(replaced.audits[0])).toMatchObject({ inactiveCoOwnerUserIds: [removed] });

        await save({ allowCoOwners: false, status: APPROVED }, 2);
        const disabled = await projectState(projectId);
        expect(disabled.project).toMatchObject({ version: 3, allowCoOwners: false, coOwners: [] });
        expect(recipientsOf(disabled.events.find((e) => e.type === "PROJECT_STATUS_UPDATED"))).toEqual([owner]);

        await save({ allowCoOwners: true, coOwnerUserIds: [kept] }, 3);
        const enabled = await projectState(projectId);
        expect(enabled.project).toMatchObject({ version: 4, allowCoOwners: true });
        // A new assignment after a removal is a new event, not a duplicate.
        expect(enabled.events.filter((e) => recipientsOf(e).join() === String(kept))).toHaveLength(1);
    });

    it("writes nothing for a request that matches the stored state", async () => {
        const before = await projectState(projectId);
        const { changed, project } = await save({
            status: before.project.status,
            statusNote: "หมายเหตุเดิม",
            programId,
            allowCoOwners: true,
            coOwnerUserIds: [removed, kept],
        });
        expect([changed, project.version]).toEqual([false, 1]);
        expect(await projectState(projectId)).toEqual(before);
    });

    it.each<[string, () => Changes]>([
        ["an unknown program", () => ({ status: APPROVED, programId: missingUserId })],
        ["an unknown member", () => ({ status: APPROVED, coOwnerUserIds: [kept, missingUserId] })],
        ["the owner as a member", () => ({ status: APPROVED, coOwnerUserIds: [kept, owner] })],
        ["an empty member list while enabled", () => ({ status: APPROVED, coOwnerUserIds: [] })],
        ["members while disabled", () => ({ allowCoOwners: false, coOwnerUserIds: [kept] })],
        ["too many members", () => ({ coOwnerUserIds: Array.from({ length: 21 }, (_, i) => missingUserId - i) })],
    ])("rejects %s without a trace", async (_case, changes) => {
        const before = await projectState(projectId);
        await expect(save(changes())).rejects.toMatchObject({ status: 400 });
        expect(await projectState(projectId)).toEqual(before);
    });

    it.each([
        { status: "inactive", deletedAt: null },
        { status: "deleted", deletedAt: new Date() },
    ])("refuses to assign an account that is $status", async (data) => {
        await prisma.user.update({ where: { id: added }, data });
        const before = await projectState(projectId);
        await expect(save({ status: APPROVED, coOwnerUserIds: [kept, added] })).rejects.toMatchObject({ status: 400 });
        expect(await projectState(projectId)).toEqual(before);
    });

    it("refuses archived projects", async () => {
        await prisma.project.update({ where: { id: projectId }, data: { deletedAt: new Date() } });
        await expect(save({ status: APPROVED })).rejects.toThrow("PROJECT_NOT_FOUND");
    });
});

const stop = async (): Promise<never> => {
    throw new Error("INJECTED");
};
const faults: [string, Faults][] = [
    ["after the project update", { "project.updateMany": async (run, args) => (await run(args), stop()) }],
    ["after members are deleted", { "projectCoOwner.deleteMany": async (run, args) => (await run(args), stop()) }],
    [
        "while members are inserted",
        {
            "projectCoOwner.createMany": (run, args) => {
                const rows = args.data as object[];
                return run({ data: [...rows, { ...rows[0], coOwnerUserId: missingUserId }] });
            },
        },
    ],
    [
        "while the audit is written",
        {
            "auditLog.create": (run, args) => run({ data: { ...(args.data as object), action: "x".repeat(300) } }),
        },
    ],
    [
        "while the second audit is written",
        {
            "auditLog.create": (run, args) =>
                (args.data as { action: string }).action === "ADMIN_PROJECT_CO_OWNER_UPDATE" ? stop() : run(args),
        },
    ],
    [
        "while the event is stored",
        {
            "notificationEvent.create": (run, args) => run({ data: { ...(args.data as object), title: "x".repeat(300) } }),
        },
    ],
    [
        "while recipients are stored",
        {
            "notificationEvent.create": (run, args) =>
                run({
                    data: {
                        ...(args.data as object),
                        recipients: { create: [{ recipientUserId: owner }, { recipientUserId: missingUserId }] },
                    },
                }),
        },
    ],
];

it.each(faults)("rolls everything back on a failure %s", async (_phase, fault) => {
    const before = await projectState(projectId);
    injectFaults(fault);
    await expect(
        save({ status: APPROVED, programId: otherProgramId, coOwnerUserIds: [kept, added] }),
    ).rejects.toThrow();
    vi.restoreAllMocks();
    expect(await projectState(projectId)).toEqual(before);
});

it("fails instead of dropping recipients when the event key already exists", async () => {
    await prisma.notificationEvent.create({
        data: { type: "PROJECT_STATUS_UPDATED", title: "x", message: "x", dedupeKey: `project-status:${projectId}:v2` },
    });
    const before = await projectState(projectId);
    await expect(save({ status: APPROVED })).rejects.toMatchObject({ code: "P2002" });
    expect(await projectState(projectId)).toEqual(before);
});

describe("concurrent writers of one version", () => {
    const races: [string, () => (() => Promise<unknown>)[]][] = [
        ["two admins", () => [() => save({ status: APPROVED }), () => save({ status: CLOSED })]],
        ["two users", () => [() => edit(owner, "ของเจ้าของ"), () => edit(kept, "ของผู้ร่วม")]],
        ["admin and owner", () => [() => save({ status: APPROVED }), () => edit(owner, "ของเจ้าของ")]],
        [
            "admin and archive",
            () => [
                () => save({ status: APPROVED }),
                () => deleteProjectWithAudit(projectId, owner, 1, { actorUserId: String(owner) }),
            ],
        ],
        ["members and status", () => [() => save({ coOwnerUserIds: [kept] }), () => save({ status: APPROVED })]],
        ["two member lists", () => [() => save({ coOwnerUserIds: [kept] }), () => save({ coOwnerUserIds: [added] })]],
    ];

    it.each(races)("lets exactly one of %s win", async (_case, operations) => {
        const before = await projectState(projectId);
        const results = await overlapOnProject(projectId, operations());
        const refused = results.filter((result) => result.status === "rejected");
        expect(refused).toHaveLength(1);
        const reason: unknown = refused[0].reason;
        if (reason instanceof Error) expect(reason.message).toBe("PROJECT_NOT_FOUND");
        else expect(reason).toMatchObject(conflict);

        const after = await projectState(projectId);
        expect(after.project.version).toBe(2);
        expect(after.audits).toHaveLength(1);
        expect(details(after.audits[0])).toMatchObject({ previousVersion: 1, newVersion: 2 });
        expect(after.events.length).toBeLessThanOrEqual(before.events.length + 1);
    });

    it("sees a commit that happened while it waited for the lock", async () => {
        const [result] = await overlapOnProject(
            projectId,
            [() => save({ status: APPROVED })],
            (tx) =>
                tx.project.update({
                    where: { id: projectId },
                    data: { statusNote: "ระหว่างรอ", version: { increment: 1 } },
                }),
        );
        expect(result).toMatchObject({ status: "rejected", reason: conflict });
        // The next save audits the committed state, not an older snapshot.
        await save({ status: APPROVED }, 2);
        expect(details((await projectState(projectId)).audits[0])).toMatchObject({ previousStatusNote: "ระหว่างรอ" });
    });

    it("hides the project from a member removed during the edit", async () => {
        const [result] = await overlapOnProject(projectId, [() => edit(removed, "แก้ช้าไป")], async (tx) => {
            await tx.projectCoOwner.deleteMany({ where: { projectId, coOwnerUserId: removed } });
        });
        expect(result.status === "rejected" && result.reason).toMatchObject({ message: "PROJECT_NOT_FOUND" });
        await expect(edit(added, "คนนอก")).rejects.toThrow("PROJECT_NOT_FOUND");
        await expect(
            deleteProjectWithAudit(projectId, kept, 1, { actorUserId: String(kept) }),
        ).rejects.toThrow("PROJECT_DELETE_FORBIDDEN");
        expect((await projectState(projectId)).audits).toEqual([]);
    });
});

describe("versions outside the edit forms", () => {
    it("adds one when a document restores the project and refuses the older page", async () => {
        const { name } = await prisma.project.update({
            where: { id: projectId },
            data: { deletedAt: new Date() },
        });
        await prisma.$transaction((tx) =>
            bindDocumentProject(tx, owner, { projectId: null, name, programId, description: "" }),
        );
        expect((await projectState(projectId)).project).toMatchObject({ version: 2, deletedAt: null });
        await expect(edit(owner, "หน้าเก่า")).rejects.toMatchObject(conflict);
    });

    it("stays the same when a file is added, so an open form still saves", async () => {
        await prisma.$transaction(async (tx) => {
            await bindDocumentProject(tx, kept, {
                projectId,
                name: (await tx.project.findUniqueOrThrow({ where: { id: projectId } })).name,
                programId,
                description: "",
            });
            await createUserFileRecord({
                projectId,
                userId: kept,
                storagePath: `storage/documents/${randomUUID()}`,
                originalFileName: "a.pdf",
                fileSize: 1,
                transaction: tx,
            });
        });
        expect((await projectState(projectId)).project.version).toBe(1);
        await expect(save({ status: APPROVED })).resolves.toMatchObject({ project: { version: 2 } });
    });
});
