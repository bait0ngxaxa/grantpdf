import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { afterAll, expect, it } from "vitest";
import { testDatabase } from "./target";

const target = new URL(testDatabase(process.env));
const password = process.env.TEST_READER_PASSWORD;
if (!password || !/^[a-f0-9]{64}$/.test(password)) throw Error("Missing isolated reader");
target.username = "diagnostic_reader";
target.password = password;
const db = new PrismaClient();
afterAll(async () => {
    await db.$disconnect();
});

it("rejects the disposable writer and sanitizes connection details", () => {
    const result = spawnSync(
        process.execPath,
        [
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "scripts/diagnostics/data-integrity-check.mjs",
            "--format=json",
        ],
        {
            encoding: "utf8",
            env: { ...process.env, DIAGNOSTICS_DATABASE_URL: testDatabase(process.env) },
        },
    );
    expect(result.status).toBe(2);
    expect(result.stdout + result.stderr).not.toMatch(/grant_test|mysql:|127\.0\.0\.1/);
    expect(JSON.parse(result.stdout).summary.incomplete).toBe(15);
});

function diagnose(...flags: string[]): Record<string, Record<string, unknown>> {
    const child = spawnSync(
        process.execPath,
        [
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "scripts/diagnostics/data-integrity-check.mjs",
            "--batch-size=1",
            "--format=json",
            ...flags,
        ],
        { encoding: "utf8", env: { ...process.env, DIAGNOSTICS_DATABASE_URL: target.href } },
    );
    expect(child.stdout).not.toMatch(/private-fixture|mysql:|@example|lease-secret/);
    const report: {
        checks: {
            id: string;
            executionStatus: string;
            reasons: string[];
            metrics: Record<string, unknown>;
        }[];
    } = JSON.parse(child.stdout);
    expect(report.checks.filter((c) => c.executionStatus === "INCOMPLETE")).toEqual([]);
    expect(child.stderr).toBe("");
    expect(child.status).toBe(1);
    return Object.fromEntries(report.checks.map((c) => [c.id, c.metrics]));
}

it("reads paged cross-owner history and unsigned quota through SELECT-only grants", async () => {
    const account = (name: string) =>
        db.user.create({ data: { name, email: name + "@example.invalid", password: "disabled" } });
    const owner = await account("diagnostics-owner");
    const member = await account("diagnostics-member");
    const userId = member.id;
    const waiting = await account("diagnostics-waiting");
    await db.user.update({
        where: { id: waiting.id },
        data: {
            status: "deleted",
            deletedAt: new Date(),
            purgeAfter: new Date(Date.now() + 30 * 86400000),
        },
    });
    const old = new Date("2020-01-01T00:00:00Z");
    await db.user.update({
        where: { id: userId },
        data: {
            status: "deleted",
            deletedAt: old,
            purgeAfter: old,
            storageUsedBytes: BigInt("9007199254740993"),
        },
    });
    const project = await db.project.create({
        data: { userId: owner.id, name: "private-fixture", deletedAt: old },
    });
    const data = {
        projectId: project.id,
        userId,
        originalFileName: "private-fixture",
        storagePath: "storage/reports/private-fixture",
        fileExtension: "pdf",
    };
    const file = await db.userFile.create({
        data: {
            ...data,
            attachmentFiles: {
                create: [3, 4].map((fileSize) => ({
                    fileSize,
                    fileName: "private-fixture",
                    filePath: "attachments/" + fileSize,
                    mimeType: "application/pdf",
                })),
            },
        },
    });
    await db.userFile.create({
        data: {
            ...data,
            storagePath: "reports/private-fixture",
            fileSize: 11,
            deletionStatus: "deleting",
            deletionAttempts: 2,
            deletionNextAttemptAt: old,
            deletionLastError: "private-fixture",
        },
    });
    await db.userFile.create({ data: { ...data, fileSize: 99, deletionStatus: "deleted" } });
    const report = {
        userId,
        projectId: project.id,
        fileId: file.id,
        reportType: "รายงานความก้าวหน้า",
    };
    await db.projectReport.create({ data: { ...report, reviewedAt: old } });
    await db.projectReport.create({ data: { ...report, status: "อนุมัติแล้ว" } });
    const key = { userId, documentType: "tor", idempotencyKey: "private-fixture" };
    await db.documentIdempotency.create({
        data: { ...key, leaseExpiresAt: old, leaseToken: "lease-secret" },
    });
    await db.documentIdempotency.create({
        data: {
            ...key,
            idempotencyKey: "second",
            status: "completed",
            responseBody: {},
            responseStatus: 200,
            completed_at: old,
            resourceType: "user_file",
            resourceId: file.id,
        },
    });
    await db.notificationEvent.create({
        data: {
            type: "PROJECT_REPORT_REVIEWED",
            title: "private-fixture",
            message: "private-fixture",
        },
    });
    await db.contractCounter.create({
        data: { contractType: "ABS", buddhistYear: 2560, currentNumber: 42 },
    });
    const snapshot = async () =>
        Promise.all([
            db.user.findMany(),
            db.userFile.findMany(),
            db.attachmentFile.findMany(),
            db.projectReport.findMany(),
            db.contractCounter.findMany(),
            db.documentIdempotency.findMany(),
            db.notificationEvent.findMany(),
        ]);
    const before = await snapshot();
    const m = diagnose();
    const root = await mkdtemp(join(tmpdir(), "integrity-"));
    try {
        for (const dir of ["documents", "reports", "attachments"]) await mkdir(join(root, dir));
        await writeFile(join(root, "reports/private-fixture"), "abc");
        const deep = diagnose("--mode=deep", "--storage-root=" + root);
        expect(deep.D06.missing).toBe(2);
        expect(deep.D09.observedDistinctReferencedBytes).toBe("3");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
    expect(await snapshot()).toEqual(before);
    expect(m.D01.files).toBe("3");
    expect(m.D02.waiting).toBe(1);
    expect(m.D02.eligible).toBe(1);
    expect(m.D03.eligible).toBe(3);
    expect(m.D04.submitterCascade).toBe(2);
    expect(m.D05.retryDue).toBe(1);
    expect(m.D08).toMatchObject({ sharedPath: 2, zeroWithAttachments: 1 });
    expect(m.D09).toMatchObject({
        recordedBytes: "9007199254740993",
        logicalBytes: "18",
        aboveMetadata: 1,
    });
    expect(m.D10.sharedFile).toBe(2);
    expect(m.D11).toMatchObject({ pendingWithEvidence: 1, missingReviewEvidence: 1 });
    expect(m.D12.archivedReports).toBe(2);
    expect(m.D13.expired).toBe(1);
    expect(m.D13.unresolvedResource).toBeUndefined();
    expect(m.D14.rows).toBe(4);
    expect(m.D15.historicalNullReport).toBe(1);
    expect(m.D17.applied).toContain("20260718152000_add_storage_quota");
}, 30000);
