import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/server/db", () => ({
    prisma: {
        $transaction: vi.fn(),
    },
}));

import { prisma } from "@/lib/server/db";
import { deleteProjectWithAudit } from "@/lib/services/projectService/mutations";

interface MockTransactionClient {
    $queryRaw: ReturnType<typeof vi.fn>;
    project: {
        findUnique: ReturnType<typeof vi.fn>;
        update: ReturnType<typeof vi.fn>;
        updateMany: ReturnType<typeof vi.fn>;
        delete: ReturnType<typeof vi.fn>;
    };
    auditLog: {
        create: ReturnType<typeof vi.fn>;
    };
}

function createTransactionClient(): MockTransactionClient {
    return {
        $queryRaw: vi
            .fn()
            .mockResolvedValueOnce([{ status: "active", deletedAt: null }])
            .mockResolvedValue([{ id: 10 }]),
        project: {
            findUnique: vi.fn(),
            update: vi.fn(),
            updateMany: vi.fn(),
            delete: vi.fn(),
        },
        auditLog: {
            create: vi.fn(),
        },
    };
}

const lockState = {
    version: 3,
    deletedAt: null,
    allowCoOwners: true,
    coOwners: [{ id: 1, coOwnerUserId: 7 }],
};

const mockedTransaction = vi.mocked(prisma.$transaction);

describe("deleteProjectWithAudit", () => {
    let tx: MockTransactionClient;

    beforeEach(() => {
        vi.clearAllMocks();
        tx = createTransactionClient();
        mockedTransaction.mockImplementation(async (callback) =>
            callback(tx as never),
        );
        tx.project.findUnique.mockResolvedValue({
            ...lockState,
            id: 10,
            name: "โครงการอ้างอิง",
            description: "ใช้เก็บเอกสารอ้างอิง",
            userId: 7,
        });
        tx.project.update.mockResolvedValue({ id: 10 });
        tx.project.updateMany.mockResolvedValue({ count: 1 });
        tx.auditLog.create.mockResolvedValue({ id: BigInt(1) });
    });

    it("archives the project instead of deleting it so reports and files stay linked", async () => {
        await deleteProjectWithAudit(10, 7, 3, {
            actorUserId: "7",
            actorEmail: "owner@example.com",
        });

        expect(tx.project.delete).not.toHaveBeenCalled();
        expect(tx.project.updateMany).toHaveBeenCalledWith({
            where: { id: 10, userId: 7, deletedAt: null, version: 3 },
            data: {
                name: "โครงการอ้างอิง__deleted_10",
                deletedAt: expect.any(Date),
                version: { increment: 1 },
            },
        });
        expect(tx.auditLog.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    action: "PROJECT_DELETE",
                    targetId: "10",
                }),
            }),
        );
    });

    it("releases the original name so the owner can create a new project with it", async () => {
        await deleteProjectWithAudit(10, 7, 3, { actorUserId: "7" });

        expect(tx.project.updateMany).toHaveBeenCalledWith({
            where: { id: 10, userId: 7, deletedAt: null, version: 3 },
            data: {
                name: "โครงการอ้างอิง__deleted_10",
                deletedAt: expect.any(Date),
                version: { increment: 1 },
            },
        });
    });

    it("keeps an archived name within the database limit", async () => {
        tx.project.findUnique.mockResolvedValue({
            ...lockState,
            id: 10,
            name: "ก".repeat(255),
            description: "ใช้เก็บเอกสารอ้างอิง",
            userId: 7,
        });

        await deleteProjectWithAudit(10, 7, 3, { actorUserId: "7" });

        expect(tx.project.updateMany).toHaveBeenCalledWith({
            where: { id: 10, userId: 7, deletedAt: null, version: 3 },
            data: {
                name: `${"ก".repeat(243)}__deleted_10`,
                deletedAt: expect.any(Date),
                version: { increment: 1 },
            },
        });
    });

    it("throws PROJECT_NOT_FOUND when the active project is missing", async () => {
        tx.project.findUnique.mockResolvedValue(null);

        await expect(
            deleteProjectWithAudit(10, 7, 3, { actorUserId: "7" }),
        ).rejects.toThrow("PROJECT_NOT_FOUND");

        expect(tx.project.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("does not audit success when the project is archived during the transaction", async () => {
        tx.project.updateMany.mockResolvedValueOnce({ count: 0 });

        await expect(
            deleteProjectWithAudit(10, 7, 3, { actorUserId: "7" }),
        ).rejects.toMatchObject({ code: "PROJECT_VERSION_CONFLICT" });

        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("rejects co-owner project deletion while keeping other project access intact", async () => {
        tx.project.findUnique.mockResolvedValue({
            ...lockState,
            id: 10,
            name: "โครงการอ้างอิง",
            description: "ใช้เก็บเอกสารอ้างอิง",
            userId: 8,
        });

        await expect(
            deleteProjectWithAudit(10, 7, 3, { actorUserId: "7" }),
        ).rejects.toThrow("PROJECT_DELETE_FORBIDDEN");

        expect(tx.project.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });

    it("does not archive a project that changed after the page was loaded", async () => {
        await expect(
            deleteProjectWithAudit(10, 7, 2, { actorUserId: "7" }),
        ).rejects.toMatchObject({ status: 409, code: "PROJECT_VERSION_CONFLICT" });
        expect(tx.project.updateMany).not.toHaveBeenCalled();
        expect(tx.auditLog.create).not.toHaveBeenCalled();
    });
});
