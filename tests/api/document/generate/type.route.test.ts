import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ValidationSchemas from "@/lib/validation/schemas";
import { POST } from "@/app/api/(document)/generate/[type]/route";

vi.mock("@/lib/document", () => ({
    handleDocumentError: vi.fn((error: unknown) =>
        Response.json(
            {
                error:
                    error instanceof Error
                        ? error.message
                        : "unknown_error",
            },
            { status: 500 },
        ),
    ),
}));

vi.mock("@/lib/server/auth/session", () => ({
    auth: vi.fn(),
}));

vi.mock("@/lib/server/rate-limit/rateLimit", () => ({
    applyRateLimit: vi.fn(() => ({
        success: true,
        remaining: 10,
        resetTime: Date.now() + 60_000,
        headers: { "x-test-rate-limit": "ok" },
    })),
}));

vi.mock("@/lib/server/audit/auditLog", () => ({
    logAudit: vi.fn(),
}));

vi.mock("@/lib/services/documentIdempotencyService", () => ({
    getRequestIdempotencyKey: vi.fn((request: Request) =>
        request.headers.get("idempotency-key"),
    ),
    normalizeIdempotencyKey: vi.fn((key: string) => key),
    startDocumentIdempotency: vi.fn(),
    completeDocumentIdempotency: vi.fn(),
    failDocumentIdempotency: vi.fn(),
    markDocumentIdempotencyRecoveryRequired: vi.fn(),
    startDocumentIdempotencyHeartbeat: vi.fn(),
}));

vi.mock("@/lib/services/documentRequestFingerprint", () => ({
    createDocumentRequestHash: vi.fn().mockResolvedValue("a".repeat(64)),
}));

vi.mock("@/lib/document/handlers", () => ({
    handleTorGeneration: vi.fn(),
    handleApprovalGeneration: vi.fn(),
    handleContractGeneration: vi.fn(),
    handleFormProjectGeneration: vi.fn(),
    handleSummaryGeneration: vi.fn(),
}));

vi.mock("@/lib/validation/schemas", async (importOriginal) => {
    const actual = await importOriginal<
        typeof ValidationSchemas
    >();
    const ok = { safeParse: vi.fn(() => ({ success: true })) };
    return {
        ...actual,
        torSchema: ok,
        approvalSchema: ok,
        contractSchema: ok,
        formProjectSchema: ok,
        summarySchema: ok,
    };
});

import { auth } from "@/lib/server/auth/session";
import {
    startDocumentIdempotency,
    completeDocumentIdempotency,
    failDocumentIdempotency,
    markDocumentIdempotencyRecoveryRequired,
} from "@/lib/services/documentIdempotencyService";
import {
    handleApprovalGeneration,
    handleContractGeneration,
    handleTorGeneration,
} from "@/lib/document/handlers";
import { createDocumentRequestHash } from "@/lib/services/documentRequestFingerprint";
import { StorageCommitUnknown } from "@/lib/services/filePersistence";

const mockedAuth = vi.mocked(auth);
const mockedStartDocumentIdempotency = vi.mocked(startDocumentIdempotency);
const mockedCompleteDocumentIdempotency = vi.mocked(completeDocumentIdempotency);
const mockedFailDocumentIdempotency = vi.mocked(failDocumentIdempotency);
const mockedHandleApprovalGeneration = vi.mocked(
    handleApprovalGeneration,
);
const mockedHandleContractGeneration = vi.mocked(handleContractGeneration);
const mockedHandleTorGeneration = vi.mocked(handleTorGeneration);
const mockedCreateDocumentRequestHash = vi.mocked(createDocumentRequestHash);

function buildParams(type: string): Promise<{ type: string }> {
    return Promise.resolve({ type });
}

function buildRequest(
    idempotencyKey?: string,
    activities = "[]",
    contractNumber = "TEST-001",
): Request {
    const formData = new FormData();
    formData.set("projectName", "โครงการทดสอบ");
    formData.set("fileName", "เอกสารทดสอบ");
    formData.set("owner", "ผู้รับผิดชอบ");
    formData.set("address", "ที่อยู่");
    formData.set("email", "tester@example.com");
    formData.set("tel", "0812345678");
    formData.set("timeline", "3 เดือน");
    formData.set("contractnumber", contractNumber);
    formData.set("cost", "1000");
    formData.set("topic1", "หัวข้อ");
    formData.set("objective1", "วัตถุประสงค์");
    formData.set("target", "กลุ่มเป้าหมาย");
    formData.set("zone", "พื้นที่");
    formData.set("plan", "แผน");
    formData.set("projectmanage", "การจัดการ");
    formData.set("partner", "ภาคี");
    formData.set("date", "2026-04-07");
    formData.set("activities", activities);

    const headers = new Headers({
        "x-forwarded-for": "203.0.113.20",
        "x-request-id": "req-test-001",
    });
    if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);

    return new Request("http://localhost/api/generate/tor", {
        method: "POST",
        headers,
        body: formData,
    });
}

function buildApprovalRequest(
    attachments: string,
    idempotencyKey = "idem-key-approval",
): Request {
    const formData = new FormData();
    formData.set("head", "เลขที่หนังสือ");
    formData.set("fileName", "หนังสือขออนุมัติ");
    formData.set("projectName", "โครงการทดสอบ");
    formData.set("date", "2026-04-07");
    formData.set("topicdetail", "รายละเอียดเรื่อง");
    formData.set("todetail", "รายละเอียดถึง");
    formData.set("attachments", attachments);
    formData.set("attachmentFileIds", "[]");
    formData.set("detail", "รายละเอียด");
    formData.set("name", "ผู้ลงนาม");
    formData.set("depart", "หน่วยงาน");
    formData.set("coor", "ผู้ประสานงาน");
    formData.set("tel", "0812345678");
    formData.set("email", "tester@example.com");
    formData.set("accept", "ผู้อนุมัติ");

    return new Request("http://localhost/api/generate/approval", {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: formData,
    });
}

describe("document generate route idempotency", () => {
    beforeEach(() => {
        vi.clearAllMocks();

        mockedAuth.mockResolvedValue({
            user: {
                id: "1",
                email: "tester@example.com",
            },
        } as never);

        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "started",
            recordId: BigInt(1),
            leaseToken: "lease-token-1",
        } as never);
        mockedCompleteDocumentIdempotency.mockResolvedValue(undefined);
        mockedFailDocumentIdempotency.mockResolvedValue(undefined);

        mockedHandleApprovalGeneration.mockResolvedValue(
            Response.json({ success: true }, { status: 200 }),
        );
        mockedHandleTorGeneration.mockResolvedValue(
            Response.json(
                {
                    success: true,
                    fileId: "41",
                    downloadUrl: "/api/user-docs/download/41",
                    previewUrl: "/api/preview?fileId=41&type=userFile",
                    project: {
                        id: "1",
                        name: "โครงการทดสอบ",
                        description: null,
                    },
                },
                { status: 200 },
            ),
        );
    });

    it("stores completion when request starts and succeeds", async () => {
        mockedHandleTorGeneration.mockImplementationOnce(
            async (_formData, _userId, idempotency) => {
                await idempotency?.complete(
                    {} as never,
                    101,
                    { success: true },
                );
                return Response.json({ success: true }, { status: 200 });
            },
        );

        const response = await POST(buildRequest("idem-key-001"), {
            params: buildParams("tor"),
        });
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(body.success).toBe(true);
        expect(mockedCompleteDocumentIdempotency).toHaveBeenCalledOnce();
        expect(mockedFailDocumentIdempotency).not.toHaveBeenCalled();
    });

    it("rejects requests without an idempotency key before generation", async () => {
        const response = await POST(buildRequest(), {
            params: buildParams("tor"),
        });

        expect(response.status).toBe(400);
        expect(mockedStartDocumentIdempotency).not.toHaveBeenCalled();
        expect(mockedCreateDocumentRequestHash).not.toHaveBeenCalled();
        expect(mockedHandleTorGeneration).not.toHaveBeenCalled();
    });

    it("replays cached response when key already completed", async () => {
        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "replay",
            replay: {
                statusCode: 200,
                responseBody: {
                    success: true,
                    fileId: "42",
                    downloadUrl: "/api/user-docs/download/42",
                    previewUrl: "/api/preview?fileId=42&type=userFile",
                    project: { id: "1", name: "replayed", description: null },
                },
            },
        } as never);

        const response = await POST(buildRequest("idem-key-replay"), {
            params: buildParams("tor"),
        });
        const body = await response.json();

        expect(response.status).toBe(200);
        expect(response.headers.get("Idempotent-Replayed")).toBe("true");
        expect(body.fileId).toBe("42");
        expect(body.downloadUrl).toBe("/api/user-docs/download/42");
        expect(mockedHandleTorGeneration).not.toHaveBeenCalled();
    });

    it("replays a completed contract without entering number allocation", async () => {
        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "replay",
            replay: {
                statusCode: 200,
                responseBody: {
                    success: true,
                    fileId: "52",
                    project: {
                        id: "1",
                        name: "โครงการทดสอบ",
                        description: null,
                    },
                },
            },
        } as never);

        const response = await POST(
            buildRequest("idem-contract-replay", "[]", "ABS"),
            { params: buildParams("contract") },
        );

        expect(response.status).toBe(200);
        expect(mockedStartDocumentIdempotency).toHaveBeenCalledWith(
            expect.objectContaining({ documentType: "contract" }),
        );
        expect(mockedHandleContractGeneration).not.toHaveBeenCalled();
    });

    it("rejects a reused key when the request payload differs", async () => {
        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "payload_mismatch",
        } as never);

        const response = await POST(buildRequest("idem-key-payload"), {
            params: buildParams("tor"),
        });
        const body = await response.json();

        expect(response.status).toBe(409);
        expect(body.error).toContain("ข้อมูลคำขออื่น");
        expect(mockedCreateDocumentRequestHash).toHaveBeenCalledOnce();
        expect(mockedHandleTorGeneration).not.toHaveBeenCalled();
    });

    it("returns 409 when same key is still processing", async () => {
        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "in_progress",
        } as never);

        const response = await POST(buildRequest("idem-key-processing"), {
            params: buildParams("tor"),
        });
        const body = await response.json();

        expect(response.status).toBe(409);
        expect(typeof body.error).toBe("string");
        expect(mockedHandleTorGeneration).not.toHaveBeenCalled();
    });

    it.each([
        ["in_progress", 409, "IDEMPOTENCY_IN_PROGRESS"],
        ["payload_mismatch", 409, "IDEMPOTENCY_PAYLOAD_MISMATCH"],
        ["failed", 409, "IDEMPOTENCY_FAILED"],
        ["recovery_required", 503, "IDEMPOTENCY_RECOVERY_REQUIRED"],
    ] as const)("identifies %s without internal details", async (type, status, code) => {
        mockedStartDocumentIdempotency.mockResolvedValue({ type } as never);
        const response = await POST(buildRequest("idem-key-code"), {
            params: buildParams("tor"),
        });
        const body = await response.json();
        expect(response.status).toBe(status);
        expect(response.headers.get("Idempotency-Outcome")).toBe(code);
        expect(body).toEqual({
            error: expect.any(String),
            code,
            ...(type === "recovery_required" ? { recoveryRequired: true } : {}),
        });
    });

    it.each([
        ["handler refusal", "IDEMPOTENCY_FAILED"],
        ["rolled back error", "IDEMPOTENCY_FAILED"],
        ["lost lease", "STORAGE_COMMIT_UNKNOWN"],
        ["unknown commit", "STORAGE_COMMIT_UNKNOWN"],
        ["error after commit", "STORAGE_COMMIT_UNKNOWN"],
    ])("reports the outcome of a %s", async (kind, code) => {
        mockedHandleTorGeneration.mockImplementation(async (_form, _user, idempotency) => {
            if (kind === "handler refusal") {
                return Response.json({ error: "refused" }, { status: 400 });
            }
            if (kind === "unknown commit") throw new StorageCommitUnknown("UNKNOWN");
            if (kind === "error after commit") {
                await idempotency?.complete({} as never, 1, { success: true });
            }
            throw new Error("generate_failed");
        });
        if (kind === "lost lease") {
            mockedFailDocumentIdempotency.mockRejectedValue(new Error("IDEMPOTENCY_LEASE_LOST"));
            vi.mocked(markDocumentIdempotencyRecoveryRequired).mockResolvedValue(undefined);
        }
        const response = await POST(buildRequest("idem-key-outcome"), {
            params: buildParams("tor"),
        });
        expect(response.ok).toBe(false);
        expect(response.headers.get("Idempotency-Outcome")).toBe(code);
    });

    it("refuses a form opened by another account before using its key", async () => {
        const request = buildRequest("idem-key-account");
        const formData = await request.formData();
        formData.set("userId", "2");
        vi.spyOn(request, "formData").mockResolvedValue(formData);
        const response = await POST(request, { params: buildParams("tor") });
        expect(response.status).toBe(403);
        expect(mockedStartDocumentIdempotency).not.toHaveBeenCalled();
    });

    it("sends no outcome when the request is refused before the key is used", async () => {
        const response = await POST(buildRequest("idem-key-invalid", "{"), {
            params: buildParams("tor"),
        });
        expect(response.status).toBe(400);
        expect(response.headers.get("Idempotency-Outcome")).toBeNull();
    });

    it("returns 409 when same key is marked failed", async () => {
        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "failed",
        } as never);

        const response = await POST(buildRequest("idem-key-failed"), {
            params: buildParams("tor"),
        });
        const body = await response.json();

        expect(response.status).toBe(409);
        expect(typeof body.error).toBe("string");
        expect(mockedHandleTorGeneration).not.toHaveBeenCalled();
    });

    it.each(["{", JSON.stringify({})])(
        "rejects malformed approval attachments (%s)",
        async (attachments) => {
            const response = await POST(buildApprovalRequest(attachments), {
                params: buildParams("approval"),
            });

            expect(response.status).toBe(400);
            expect(mockedHandleApprovalGeneration).not.toHaveBeenCalled();
        },
    );

    it.each(["{", JSON.stringify({})])(
        "rejects malformed TOR activities (%s)",
        async (activities) => {
            const response = await POST(
                buildRequest("idem-invalid-activities", activities),
                { params: buildParams("tor") },
            );

            expect(response.status).toBe(400);
            expect(mockedHandleTorGeneration).not.toHaveBeenCalled();
        },
    );

    it("marks idempotency as failed when handler throws", async () => {
        mockedStartDocumentIdempotency.mockResolvedValue({
            type: "started",
            recordId: BigInt(99),
            leaseToken: "lease-token-99",
        } as never);
        mockedHandleTorGeneration.mockRejectedValue(
            new Error("generate_failed"),
        );

        const response = await POST(buildRequest("idem-key-throw"), {
            params: buildParams("tor"),
        });
        const body = await response.json();

        expect(response.status).toBe(500);
        expect(body.error).toBe("generate_failed");
        expect(mockedFailDocumentIdempotency).toHaveBeenCalledWith({
            recordId: BigInt(99),
            leaseToken: "lease-token-99",
            errorMessage: "generate_failed",
        });
        expect(mockedCompleteDocumentIdempotency).not.toHaveBeenCalled();
    });
});
