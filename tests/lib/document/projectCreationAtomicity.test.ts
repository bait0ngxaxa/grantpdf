import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ProjectServiceModule from "@/lib/services/projectService";

const mocks = vi.hoisted(() => ({
    transaction: vi.fn(),
    resolveDocumentProject: vi.fn(),
    projectCreate: vi.fn(),
    render: vi.fn(),
    writeBuffer: vi.fn(),
    readFile: vi.fn(),
    existsSync: vi.fn(),
    saveDocumentToStorage: vi.fn(),
}));

vi.mock("@/lib/server/db", () => ({
    prisma: { $transaction: mocks.transaction },
}));
vi.mock("@/lib/services/projectService", async (importOriginal) => ({
    ...(await importOriginal<typeof ProjectServiceModule>()),
    resolveDocumentProject: mocks.resolveDocumentProject,
}));
vi.mock("@/lib/document/templateRenderer", () => ({
    loadTemplate: vi.fn().mockResolvedValue(Buffer.from("template")),
    createDocxRenderer: vi.fn(() => ({
        render: mocks.render,
        getZip: () => ({ generate: () => new Uint8Array([1]) }),
    })),
}));
vi.mock("@/lib/document/storage", () => ({
    saveDocumentToStorage: mocks.saveDocumentToStorage,
}));
vi.mock("fs", () => ({ default: { existsSync: mocks.existsSync } }));
vi.mock("exceljs", () => ({
    default: {
        Workbook: class {
            calcProperties = {};
            xlsx = { readFile: mocks.readFile, writeBuffer: mocks.writeBuffer };
            getWorksheet(): { eachRow: () => void } {
                return { eachRow: (): void => undefined };
            }
        },
    },
}));

import { fixThaiDistributed } from "@/lib/document/fixThaiwordUtils";
import { resolveDocumentProjectFromForm } from "@/lib/document/projectService";
import { handleFormProjectGeneration } from "@/lib/document/handlers/formProjectHandler";
import { handleSummaryGeneration } from "@/lib/document/handlers/summaryHandler";

function createForm(fields: Record<string, string> = {}): FormData {
    const formData = new FormData();
    const text = "ข้อมูล";
    for (const [key, value] of Object.entries({
        projectName: "โครงการใหม่",
        fileName: "เอกสาร",
        programId: "3",
        contractNumber: text,
        organize: text,
        projectOwner: text,
        projectReview: text,
        coordinator: text,
        projectCode: text,
        projectActivity: text,
        projectNhf: text,
        projectCo: text,
        month: "3",
        timeline: text,
        sec1: "1",
        sec2: "2",
        sec3: "3",
        sum: "6",
        funds: text,
        ...fields,
    })) {
        formData.set(key, value);
    }
    return formData;
}

describe("document generation changes no project before persistence", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.existsSync.mockReturnValue(true);
        mocks.writeBuffer.mockResolvedValue(new ArrayBuffer(1));
        mocks.resolveDocumentProject.mockResolvedValue({
            projectId: null,
            name: "โครงการใหม่",
            programId: 3,
            description: "",
        });
    });

    it.each([
        ["template read", mocks.readFile],
        ["workbook serialization", mocks.writeBuffer],
    ])("stops before persistence when %s fails", async (_name, step) => {
        step.mockRejectedValueOnce(new Error("STEP_FAILED"));
        await expect(handleSummaryGeneration(createForm(), 7)).rejects.toThrow(
            "STEP_FAILED",
        );
        expect(mocks.saveDocumentToStorage).not.toHaveBeenCalled();
        expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("returns 404 without persistence when the workbook template is missing", async () => {
        mocks.existsSync.mockReturnValue(false);
        const response = await handleSummaryGeneration(createForm(), 7);
        expect(response.status).toBe(404);
        expect(mocks.saveDocumentToStorage).not.toHaveBeenCalled();
    });

    it("rejects inconsistent totals before any project lookup", async () => {
        const response = await handleSummaryGeneration(
            createForm({ sum: "6.01" }),
            7,
        );
        expect(response.status).toBe(400);
        expect(mocks.resolveDocumentProject).not.toHaveBeenCalled();
        expect(mocks.saveDocumentToStorage).not.toHaveBeenCalled();
    });

    it("rejects an amount submitted as a file", async () => {
        const formData = createForm();
        formData.set("sec1", new File(["1"], "sec1.txt"));
        const response = await handleSummaryGeneration(formData, 7);
        expect(response.status).toBe(400);
        expect(mocks.saveDocumentToStorage).not.toHaveBeenCalled();
    });

    it("stops before persistence when DOCX rendering fails", async () => {
        mocks.render.mockImplementationOnce(() => {
            throw new Error("RENDER_FAILED");
        });
        await expect(
            handleFormProjectGeneration(createForm(), 7),
        ).rejects.toThrow("RENDER_FAILED");
        expect(mocks.saveDocumentToStorage).not.toHaveBeenCalled();
    });

    it("propagates storage failures without a separate project mutation", async () => {
        mocks.saveDocumentToStorage.mockRejectedValueOnce(
            new Error("STORAGE_PUBLICATION_INVALID"),
        );
        await expect(
            handleFormProjectGeneration(createForm(), 7),
        ).rejects.toThrow("STORAGE_PUBLICATION_INVALID");
        expect(mocks.transaction).not.toHaveBeenCalled();
    });

    it("renders the resolved project name instead of the submitted text", async () => {
        mocks.resolveDocumentProject.mockResolvedValueOnce({
            projectId: 10,
            name: "ชื่อในระบบ",
            programId: 3,
            description: "",
        });
        mocks.saveDocumentToStorage.mockRejectedValueOnce(new Error("STOP"));
        await expect(
            handleFormProjectGeneration(createForm(), 7),
        ).rejects.toThrow("STOP");
        expect(mocks.render).toHaveBeenCalledWith(
            expect.objectContaining({
                projectName: fixThaiDistributed("ชื่อในระบบ"),
            }),
        );
    });
});

describe("submitted project identifiers", () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    const resolve = (formData: FormData) =>
        resolveDocumentProjectFromForm(formData, {
            userId: 7,
            projectName: "ก",
            documentTypeDescription: "ทดสอบ",
        });

    it.each(["abc", "0", "-1", "1.5", "0x10", "1e2", " ", "2147483648"])(
        "rejects explicit programId %j",
        async (programId) => {
            await expect(resolve(createForm({ programId }))).rejects.toMatchObject(
                { status: 400 },
            );
        },
    );

    it("treats a missing or empty programId as omitted", async () => {
        const missing = createForm();
        missing.delete("programId");
        await resolve(missing);
        await resolve(createForm({ programId: "" }));
        expect(mocks.resolveDocumentProject).toHaveBeenCalledTimes(2);
        for (const [input] of mocks.resolveDocumentProject.mock.calls) {
            expect(input.programId).toBeNull();
        }
    });

    it("rejects repeated conflicting identifiers and file values", async () => {
        const repeated = createForm({ projectId: "1" });
        repeated.append("projectId", "2");
        await expect(resolve(repeated)).rejects.toMatchObject({ status: 400 });
        const file = createForm();
        file.set("projectId", new File(["1"], "id"));
        await expect(resolve(file)).rejects.toMatchObject({ status: 400 });
    });
});
