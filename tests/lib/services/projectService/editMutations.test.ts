import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    transaction: vi.fn(),
    invalidateDashboardStats: vi.fn(),
}));

vi.mock("@/lib/server/db", () => ({
    prisma: { $transaction: mocks.transaction },
}));

vi.mock("@/lib/services/dashboardStatsCache", () => ({
    invalidateDashboardStats: mocks.invalidateDashboardStats,
}));

import {
    deleteProjectWithAudit,
    updateProjectWithAudit,
} from "@/lib/services/projectService/editMutations";

const activeProject = {
    id: 10,
    name: "โครงการเดิม",
    description: "รายละเอียดเดิม",
    status: "กำลังดำเนินการ",
    statusNote: null,
    programId: 1,
    allowCoOwners: true,
    userId: 7,
    version: 3,
    deletedAt: null as Date | null,
    coOwners: [{ id: 1, coOwnerUserId: 8 }],
};

function createTransactionClient(project: typeof activeProject) {
    return {
        $queryRaw: vi
            .fn()
            .mockResolvedValueOnce([{ status: "active", deletedAt: null }])
            .mockResolvedValue([{ id: 10 }]),
        project: {
            findUnique: vi.fn().mockResolvedValue(project),
            findUniqueOrThrow: vi.fn().mockResolvedValue({
                ...project,
                name: "โครงการใหม่",
                description: "รายละเอียดใหม่",
                version: 4,
                created_at: new Date("2026-01-01T00:00:00.000Z"),
                updated_at: new Date("2026-01-02T00:00:00.000Z"),
                _count: { files: 0 },
            }),
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        auditLog: { create: vi.fn().mockResolvedValue({ id: BigInt(1) }) },
    };
}

describe("updateProjectWithAudit", () => {
    let tx: ReturnType<typeof createTransactionClient>;

    function use(project: Partial<typeof activeProject> = {}): void {
        tx = createTransactionClient({ ...activeProject, ...project });
        mocks.transaction.mockImplementation(async (callback) => callback(tx));
    }
    const edit = (
        userId = 7,
        version = 3,
        name = " โครงการใหม่ ",
        description = " รายละเอียดใหม่ ",
    ) =>
        updateProjectWithAudit(10, userId, version, name, description, {
            actorUserId: String(userId),
        });
    function expectNoEffects(): void {
        expect(tx.auditLog.create).not.toHaveBeenCalled();
        expect(mocks.invalidateDashboardStats).not.toHaveBeenCalled();
    }

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.invalidateDashboardStats.mockResolvedValue(undefined);
        use();
    });

    it.each([
        ["archived", 7, { deletedAt: new Date() }],
        ["co-owner access is off", 8, { allowCoOwners: false }],
        ["the user is not a member", 9, {}],
    ])("rejects without a write when %s", async (_case, userId, project) => {
        use(project);
        await expect(edit(userId)).rejects.toThrow("PROJECT_NOT_FOUND");
        expect(tx.project.updateMany).not.toHaveBeenCalled();
        expectNoEffects();
    });

    it.each([
        ["inactive", [{ status: "inactive", deletedAt: null }]],
        ["soft-deleted", [{ status: "active", deletedAt: new Date() }]],
        ["missing", []],
    ])("stops an owner whose account is %s before any project write", async (_case, rows) => {
        const remove = () =>
            deleteProjectWithAudit(10, 7, 3, { actorUserId: "7" });
        for (const mutate of [remove, () => edit()]) {
            use();
            tx.$queryRaw.mockReset();
            tx.$queryRaw.mockResolvedValueOnce(rows).mockResolvedValue([{ id: 10 }]);
            // Even a stale version must not reveal that the project exists.
            await expect(mutate()).rejects.toThrow("PROJECT_NOT_FOUND");
            expect(tx.project.updateMany).toHaveBeenCalledTimes(0);
            expectNoEffects();
        }
    });

    it("rejects a stale version and a lost compare-and-swap as conflicts", async () => {
        await expect(edit(7, 2)).rejects.toMatchObject({
            status: 409,
            code: "PROJECT_VERSION_CONFLICT",
        });
        expect(tx.project.updateMany).not.toHaveBeenCalled();

        use();
        tx.project.updateMany.mockResolvedValueOnce({ count: 0 });
        await expect(edit()).rejects.toMatchObject({
            code: "PROJECT_VERSION_CONFLICT",
        });
        expectNoEffects();
    });

    it.each([7, 8])("lets owner and co-owner (%s) edit and audits versions", async (userId) => {
        const result = await edit(userId);

        expect(result).toMatchObject({ name: "โครงการใหม่", version: 4 });
        expect(tx.project.updateMany).toHaveBeenCalledWith({
            where: { id: 10, userId: 7, deletedAt: null, version: 3 },
            data: {
                name: "โครงการใหม่",
                description: "รายละเอียดใหม่",
                version: { increment: 1 },
            },
        });
        expect(tx.auditLog.create).toHaveBeenCalledOnce();
        expect(tx.auditLog.create.mock.calls[0][0].data.details).toMatchObject({
            previousVersion: 3,
            newVersion: 4,
            previousName: "โครงการเดิม",
        });
        expect(mocks.invalidateDashboardStats).toHaveBeenCalledWith([7, 8]);
    });

    it("writes nothing when the submitted text is unchanged", async () => {
        await edit(7, 3, "โครงการเดิม", "รายละเอียดเดิม");
        expect(tx.project.updateMany).not.toHaveBeenCalled();
        expectNoEffects();
    });

    it("reports success when only the cache fails after commit", async () => {
        vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
        mocks.invalidateDashboardStats.mockRejectedValueOnce(new Error("cache"));
        await expect(edit()).resolves.toMatchObject({ version: 4 });
    });
});
