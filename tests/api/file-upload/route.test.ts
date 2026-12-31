import { unlink } from "fs/promises";
import { logAudit } from "@/lib/server/audit/auditLog";
import { invalidateDashboardStats } from "@/lib/services/dashboardStatsCache";
import { NextResponse } from "next/server";
vi.mock("@/lib/server/storage/publish", () => ({ publishFile: vi.fn(async (source, path) => ({ ...source, path })) }));
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

vi.mock("@/lib/server/auth/guards", () => ({
    isGuardError: vi.fn(),
    requireUserSession: vi.fn(),
}));

vi.mock("@/lib/server/rate-limit/rateLimit", () => ({
    applyRateLimit: vi.fn(),
}));

vi.mock("@/lib/server/db", () => ({
    prisma: {
        project: {
            findFirst: vi.fn(),
        },
        $transaction: vi.fn(),
    },
}));

vi.mock("@/lib/services/projectService", () => ({
    buildProjectAccessWhere: vi.fn(),
}));

vi.mock("@/lib/server/storage", () => ({
    ensureStorageDir: vi.fn(),
    getRelativeStoragePath: vi.fn(),
    getStoragePath: vi.fn(),
    streamFileToPath: vi.fn(),
    validateDetectedFileMime: vi.fn(),
}));

vi.mock("@/lib/server/audit/auditLog", () => ({
    logAudit: vi.fn(),
}));

vi.mock("@/lib/server/storage/uploadIdempotency", () => ({
    completeUploadIdempotency: vi.fn(),
    failUploadIdempotency: vi.fn(),
    startUploadIdempotency: vi.fn(),
}));

vi.mock("@/lib/services/dashboardStatsCache", () => ({
    invalidateDashboardStats: vi.fn(),
}));

vi.mock("@/lib/services/notificationEventService", () => ({
    notifyProjectDocumentUploaded: vi.fn(),
}));

vi.mock("@/lib/services/documentRequestFingerprint", () => ({
    createDocumentRequestHash: vi.fn(),
    hashFileContent: vi.fn(async () => "content-hash"),
}));

vi.mock("@/lib/services/documentIdempotencyService", () => ({
    completeDocumentIdempotency: vi.fn(),
    getRequestIdempotencyKey: vi.fn((request: Request) =>
        request.headers.get("idempotency-key"),
    ),
    markDocumentIdempotencyRecoveryRequired: vi.fn(),
    startDocumentIdempotencyHeartbeat: vi.fn(() => vi.fn()),
}));

vi.mock("fs/promises", () => {
    const rename = vi.fn().mockResolvedValue(undefined);
    const unlink = vi.fn().mockResolvedValue(undefined);
    return {
        default: { rename, unlink, lstat: async () => ({ isDirectory: () => true, isFile: () => true, dev: BigInt(1), ino: BigInt(1) }) },
        rename,
        unlink,
    };
});


import { POST } from "@/app/api/(file)/file-upload/route";
import { RATE_LIMIT } from "@/lib/shared/constants";
import { applyRateLimit } from "@/lib/server/rate-limit/rateLimit";
import { prisma } from "@/lib/server/db";
import {
    ensureStorageDir,
    getRelativeStoragePath,
    getStoragePath,
    streamFileToPath,
    validateDetectedFileMime,
} from "@/lib/server/storage";
import {
    failUploadIdempotency,
    startUploadIdempotency,
} from "@/lib/server/storage/uploadIdempotency";
import { createDocumentRequestHash } from "@/lib/services/documentRequestFingerprint";
import { publishFile } from "@/lib/server/storage/publish";
import { completeDocumentIdempotency, startDocumentIdempotencyHeartbeat } from "@/lib/services/documentIdempotencyService";

const mockedApplyRateLimit = vi.mocked(applyRateLimit);
const mockedProjectFindFirst = vi.mocked(prisma.project.findFirst);
const mockedTransaction = vi.mocked(prisma.$transaction);
const mockedGetRelativeStoragePath = vi.mocked(getRelativeStoragePath);
const mockedGetStoragePath = vi.mocked(getStoragePath);
const mockedStreamFileToPath = vi.mocked(streamFileToPath);
const mockedValidateDetectedFileMime = vi.mocked(validateDetectedFileMime);
const mockedStartUploadIdempotency = vi.mocked(startUploadIdempotency);
const mockedFailUploadIdempotency = vi.mocked(failUploadIdempotency);
const mockedCreateDocumentRequestHash = vi.mocked(createDocumentRequestHash);
const mockedCompleteDocumentIdempotency = vi.mocked(
    completeDocumentIdempotency,
);

describe("file upload route resource guards", () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        mockedTransaction.mockImplementation(async (callback) =>
            callback({ $queryRaw: vi.fn().mockResolvedValue([{ id: 7 }]), project: { findUnique: vi.fn().mockResolvedValue({ userId: 7 }) }, } as never),
        );
        mockedGetStoragePath.mockImplementation(
            (type, fileName) => `${type}/${fileName}`,
        );
        mockedGetRelativeStoragePath.mockImplementation(
            (type, fileName) => `storage/${type}/${fileName}`,
        );
        mockedStreamFileToPath.mockResolvedValue({
            staged: { path: "tmp/owned", dev: BigInt(1), ino: BigInt(1) },
            contentHash: "content-hash",
            detectedMime: "application/pdf",
        });
        mockedValidateDetectedFileMime.mockReturnValue({
            valid: true,
            detectedMime: "application/pdf",
        });
        mockedCreateDocumentRequestHash.mockResolvedValue("request-hash");
        mockedStartUploadIdempotency.mockResolvedValue({
            type: "started",
            recordId: BigInt(1),
            leaseToken: "lease-token",
        });
        mockedFailUploadIdempotency.mockResolvedValue(undefined);
        mockedCompleteDocumentIdempotency.mockResolvedValue(undefined);
        const { requireUserSession } = await import("@/lib/server/auth/guards");
        vi.mocked(requireUserSession).mockResolvedValue({
            userId: 7,
            session: { user: { email: "tester@example.com" } },
        } as never);
    });

    function upload(size = 3): Promise<NextResponse> {
        mockedApplyRateLimit.mockResolvedValue({ success: true, remaining: 9, resetTime: Date.now(), headers: {} });
        mockedProjectFindFirst.mockResolvedValue({ id: 12 } as never);
        const form = new FormData();
        const file = new File(["abc"], "file.pdf");
        Object.defineProperty(file, "size", { value: size });
        form.set("file", file);
        form.set("projectId", "12");
        return POST({
            headers: new Headers({ "idempotency-key": "upload-test" }),
            formData: async () => form,
        } as unknown as NextRequest);
    }

    it.each([200, 409, 503])("returns non-admitted %i without storage work", async status => {
        const response = NextResponse.json({ status }, { status });
        mockedStartUploadIdempotency.mockResolvedValueOnce({ type: "response", response });
        expect(await upload()).toBe(response);
        expect(startDocumentIdempotencyHeartbeat).not.toHaveBeenCalled();
        expect(ensureStorageDir).not.toHaveBeenCalled();
        expect(streamFileToPath).not.toHaveBeenCalled();
        expect(publishFile).not.toHaveBeenCalled();
        expect(mockedTransaction).not.toHaveBeenCalled();
        expect(logAudit).not.toHaveBeenCalled();
    });

    it.each([0, 15 * 1024 * 1024 + 1])("rejects %i bytes before hashing", async size => {
        expect((await upload(size)).status).toBe(400);
        expect(mockedCreateDocumentRequestHash).not.toHaveBeenCalled();
        expect(startUploadIdempotency).not.toHaveBeenCalled();
        expect(ensureStorageDir).not.toHaveBeenCalled();
        expect(streamFileToPath).not.toHaveBeenCalled();
    });

    it.each(["directory", "stream", "digest", "mime", "publish"])("closes the lease on %s failure", async phase => {
        const stop = vi.fn();
        vi.mocked(startDocumentIdempotencyHeartbeat).mockReturnValueOnce(stop);
        if (phase === "directory") vi.mocked(ensureStorageDir).mockRejectedValueOnce(Error("mkdir"));
        if (phase === "stream") mockedStreamFileToPath.mockRejectedValueOnce(Error("stream"));
        if (phase === "digest") mockedStreamFileToPath.mockResolvedValueOnce({
            staged: { path: "tmp/owned", dev: BigInt(1), ino: BigInt(1) },
            detectedMime: "application/pdf", contentHash: "different",
        });
        if (phase === "mime") mockedValidateDetectedFileMime.mockReturnValueOnce({
            valid: false, error: "invalid", detectedMime: "image/png",
        });
        if (phase === "publish") vi.mocked(publishFile).mockRejectedValueOnce(Error("publish"));
        const response = await upload();
        expect(response.status).toBe(phase === "mime" ? 400 : 500);
        if (phase === "mime") expect(await response.json()).toEqual({ error: "invalid", detectedMime: "image/png" });
        expect(response.headers.get("Idempotency-Outcome")).toBe("IDEMPOTENCY_FAILED");
        expect(mockedFailUploadIdempotency).toHaveBeenCalledWith(BigInt(1), "lease-token", expect.anything());
        expect(stop).toHaveBeenCalledOnce();
        expect(mockedTransaction).not.toHaveBeenCalled();
        if (phase !== "publish") expect(publishFile).not.toHaveBeenCalled();
        if (["digest", "mime", "publish"].includes(phase)) expect(unlink).toHaveBeenCalledWith("tmp/owned");
    });

    it("rejects requests without an idempotency key before reading the upload", async () => {
        const formData = vi.fn();
        const request = {
            url: "http://localhost/api/file-upload",
            method: "POST",
            headers: new Headers({ "x-real-ip": "203.0.113.10" }),
            formData,
        } as unknown as NextRequest;

        mockedApplyRateLimit.mockResolvedValue({
            success: true,
            remaining: 9,
            resetTime: Date.now() + 30_000,
            headers: {},
        });

        const response = await POST(request);

        expect(response.status).toBe(400);
        expect(formData).not.toHaveBeenCalled();
        expect(mockedStartUploadIdempotency).not.toHaveBeenCalled();
        expect(mockedTransaction).not.toHaveBeenCalled();
    });

    it("rejects rate-limited requests before parsing multipart data", async () => {
        const formData = vi.fn();
        const request = {
            url: "http://localhost/api/file-upload",
            method: "POST",
            headers: new Headers({ "x-real-ip": "203.0.113.10" }),
            formData,
        } as unknown as NextRequest;

        mockedApplyRateLimit.mockResolvedValue({
            success: false,
            remaining: 0,
            resetTime: Date.now() + 30_000,
            retryAfter: 30,
            headers: {
                "Retry-After": "30",
            },
        });

        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(429);
        expect(body.retryAfter).toBe(30);
        expect(formData).not.toHaveBeenCalled();
        expect(mockedApplyRateLimit).toHaveBeenCalledWith({
            request,
            routeKey: RATE_LIMIT.USER.FILE_UPLOAD.ROUTE_KEY,
            limit: RATE_LIMIT.USER.FILE_UPLOAD.LIMIT,
            windowMs: RATE_LIMIT.USER.FILE_UPLOAD.WINDOW_MS,
            identifier: "7",
        });
    });

    it.each(["completion", "unknown", "cache", "audit", "response"])("protects upload ownership on %s failure", async phase => {
        const formData = new FormData();
        const file = new File(["file-content"], "document.pdf", {
            type: "application/pdf",
        });
        formData.set("file", file);
        formData.set("projectId", "12");

        mockedApplyRateLimit.mockResolvedValue({
            success: true,
            remaining: 9,
            resetTime: Date.now() + 30_000,
            headers: {},
        });
        mockedProjectFindFirst.mockResolvedValue({
            id: 12,
            name: "test-project",
            description: null,
        } as never);
        vi.mocked(invalidateDashboardStats).mockResolvedValue(undefined);
        if (phase === "completion") mockedCompleteDocumentIdempotency.mockRejectedValueOnce(new Error("COMPLETION_UNAVAILABLE"));
        if (phase === "cache") vi.mocked(invalidateDashboardStats).mockRejectedValueOnce(new Error("CACHE"));
        if (phase === "audit") vi.mocked(logAudit).mockImplementationOnce(() => { throw Error("AUDIT"); });
        if (phase === "response") vi.spyOn(NextResponse, "json").mockImplementationOnce(() => { throw Error("RESPONSE"); });
        mockedTransaction.mockImplementation(async (callback) => {
            const result = await callback({
                project: { findUnique: vi.fn().mockResolvedValue({ userId: 7 }) },
                $queryRaw: vi.fn().mockResolvedValue([{ id: 7 }]),
                userFile: {
                    create: vi.fn().mockResolvedValue({
                        id: 88,
                        originalFileName: file.name,
                        storagePath: "storage/attachments/document.pdf",
                    }),
                },
            } as never);
            if (phase === "unknown") throw Error("LOST_COMMIT_ACK");
            return result;
        });

        const request = {
            url: "http://localhost/api/file-upload",
            method: "POST",
            headers: new Headers({
                "x-real-ip": "203.0.113.10",
                "idempotency-key": "upload-key-001",
            }),
            formData: vi.fn().mockResolvedValue(formData),
        } as unknown as NextRequest;

        const response = await POST(request);

        expect(mockedCompleteDocumentIdempotency).toHaveBeenCalledOnce();
        if (phase !== "completion") {
            expect(response.status).toBe(phase === "cache" || phase === "audit" ? 200 : phase === "unknown" ? 503 : 500);
            expect(response.headers.get("Idempotency-Outcome")).toBe(
                response.ok ? null : "STORAGE_COMMIT_UNKNOWN",
            );
            expect(unlink).not.toHaveBeenCalled();
            expect(mockedFailUploadIdempotency).not.toHaveBeenCalled();
            return;
        }
        expect(response.status).toBe(500);
        expect(response.headers.get("Idempotency-Outcome")).toBe("IDEMPOTENCY_FAILED");
        expect(unlink).toHaveBeenCalledWith(expect.stringContaining("attachments/"));
        expect(mockedFailUploadIdempotency).toHaveBeenCalledWith(
            BigInt(1),
            "lease-token",
            expect.any(Error),
        );
    });

    it("rejects insufficient staging capacity before publication", async () => {
        const formData = new FormData();
        const file = new File(["file-content"], "document.pdf", {
            type: "application/pdf",
        });
        formData.set("file", file);
        formData.set("projectId", "12");

        mockedApplyRateLimit.mockResolvedValue({
            success: true,
            remaining: 9,
            resetTime: Date.now() + 30_000,
            headers: {},
        });
        mockedProjectFindFirst.mockResolvedValue({
            id: 12,
            name: "โครงการทดสอบ",
            description: null,
        } as never);
        mockedStreamFileToPath.mockRejectedValueOnce({
            kind: "public_api_error", status: 507, code: "STORAGE_CAPACITY_INSUFFICIENT",
            publicMessage: "พื้นที่จัดเก็บของระบบไม่เพียงพอ กรุณาติดต่อผู้ดูแลระบบ",
        });

        const request = {
            url: "http://localhost/api/file-upload",
            method: "POST",
            headers: new Headers({
                "x-real-ip": "203.0.113.10",
                "idempotency-key": "upload-key-capacity",
            }),
            formData: vi.fn().mockResolvedValue(formData),
        } as unknown as NextRequest;

        const response = await POST(request);
        const body = await response.json();

        expect(response.status).toBe(507);
        expect(body).toEqual({ error: "พื้นที่จัดเก็บของระบบไม่เพียงพอ กรุณาติดต่อผู้ดูแลระบบ", code: "STORAGE_CAPACITY_INSUFFICIENT" });
    });
});
