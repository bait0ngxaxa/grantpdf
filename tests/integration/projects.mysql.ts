import { afterAll, expect, it } from "vitest";
import { prisma } from "@/lib/server/db";
import { updateAdminProjectWithAudit } from "@/lib/services/projectService/adminMutations";
import { userCanAccessProject } from "@/lib/services/projectService/projectAccess";
import { testDatabase } from "./target";

testDatabase(process.env);
afterAll(async () => {
    await prisma.$disconnect();
});

async function fixture(key: string) {
    const account = (name: string, role = "member") =>
        prisma.user.create({
            data: { name, role, email: `${name}-${key}@example.invalid`, password: "disabled" },
        });
    const admin = await account("admin", "admin");
    const owner = await account("owner");
    const member = await account("member");
    const data = { userId: owner.id, name: "ทุนวิจัย 🌱" };
    const project = await prisma.project.create({ data });
    const assign = async (ids: number[]) => {
        const { version } = await prisma.project.findUniqueOrThrow({ where: { id: project.id } });
        return updateAdminProjectWithAudit(
            {
                projectId: project.id,
                expectedVersion: version,
                allowCoOwners: ids.length > 0,
                coOwnerUserIds: ids,
            },
            { actorUserId: String(admin.id) },
        );
    };
    return { owner, member, project, assign, data };
}

it("commits one assignment and notification on retry and revokes access on removal", async () => {
    const { owner, member, project, assign, data } = await fixture("membership");
    expect(project.name).toBe(data.name);
    expect(await userCanAccessProject(project.id, owner.id)).toBe(true);
    expect(await userCanAccessProject(project.id, member.id)).toBe(false);
    await expect(assign([owner.id, member.id])).rejects.toMatchObject({ status: 400 });
    await assign([member.id, member.id]);
    await assign([member.id]);
    expect(await prisma.projectCoOwner.count({ where: { projectId: project.id } })).toBe(1);
    expect(
        await prisma.notificationRecipient.count({
            where: { recipientUserId: member.id, event: { projectId: project.id } },
        }),
    ).toBe(1);
    expect(await userCanAccessProject(project.id, member.id)).toBe(true);
    await assign([]);
    expect(await userCanAccessProject(project.id, member.id)).toBe(false);
    expect(await prisma.projectCoOwner.count({ where: { projectId: project.id } })).toBe(0);
});

it("rolls back the project flag when a requested member is missing", async () => {
    const { project, member, assign } = await fixture("rollback");
    await expect(assign([member.id, 2147483647])).rejects.toMatchObject({ status: 400 });
    expect(await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject({
        allowCoOwners: false,
        version: 1,
        updated_at: project.updated_at,
    });
    expect(await userCanAccessProject(project.id, member.id)).toBe(false);
});

it("enforces owner-scoped names, foreign keys and soft deletion", async () => {
    const { project, owner, member, data, assign } = await fixture("constraints");
    await expect(prisma.project.create({ data })).rejects.toMatchObject({ code: "P2002" });
    await prisma.project.create({ data: { ...data, userId: member.id } });
    await expect(
        prisma.project.create({ data: { ...data, userId: 2147483647 } }),
    ).rejects.toMatchObject({ code: "P2003" });
    await assign([member.id]);
    await prisma.project.update({ where: { id: project.id }, data: { deletedAt: new Date() } });
    expect(await userCanAccessProject(project.id, owner.id)).toBe(false);
    expect(await userCanAccessProject(project.id, member.id)).toBe(false);
    await expect(assign([])).rejects.toThrow("PROJECT_NOT_FOUND");
});
