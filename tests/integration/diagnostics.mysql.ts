import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, expect, it } from "vitest";
import { inspectDatabase } from "../../scripts/diagnostics/database.mjs";
import { createChecks } from "../../scripts/diagnostics/report.mjs";
import { parse } from "../../scripts/diagnostics/data-integrity-check.mjs";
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

interface Check {
    id: string;
    executionStatus: string;
    reasons: string[];
    severity: string;
    findingCount: number;
    samples: Record<string, unknown>[];
    metrics: Record<string, unknown>;
}
function execute(flags: string[], code: number, format = "json"): string {
    const child = spawnSync(
        process.execPath,
        [
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            "scripts/diagnostics/data-integrity-check.mjs",
            "--batch-size=1",
            "--format=" + format,
            ...flags,
        ],
        { encoding: "utf8", env: { ...process.env, DIAGNOSTICS_DATABASE_URL: target.href } },
    );
    const sensitive = /private-fixture|mysql:|@example|lease-secret|sensitive-body|a{64}/;
    expect(sensitive.test(child.stdout + child.stderr)).toBe(false);
    expect(child.status).toBe(code);
    if (code !== 2) expect(child.stderr).toBe("");
    return child.stdout;
}
function inspect(flags: string[], code = 1): Record<string, Check> {
    const report: { checks: Check[] } = JSON.parse(execute(flags, code));
    if (code !== 2)
        expect(report.checks.filter((c) => c.executionStatus === "INCOMPLETE")).toEqual([]);
    return Object.fromEntries(report.checks.map((c) => [c.id, c]));
}
function diagnose(...flags: string[]): Record<string, Record<string, unknown>> {
    return Object.fromEntries(Object.values(inspect(flags)).map((c) => [c.id, c.metrics]));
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
                create: [3, 4, 5].map((fileSize) => ({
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
    await db.contractCounter.createMany({
        data: [2560, 2561, 2562].flatMap((buddhistYear) =>
            ["ABS", "DMR", "SIP"].map((contractType) => ({
                contractType,
                buddhistYear,
                currentNumber: 42,
            })),
        ),
    });
    await db.userFile.create({ data: { ...data, storagePath: "reports/missing", fileSize: 1 } });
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
    const m = diagnose("--sample-limit=10");
    const root = await mkdtemp(join(tmpdir(), "integrity-"));
    try {
        for (const dir of ["documents", "reports", "attachments"]) await mkdir(join(root, dir));
        await writeFile(join(root, "reports/private-fixture"), "abc");
        const flags = ["--mode=deep", "--storage-root=" + root];
        const mixed = inspect([...flags, "--sample-limit=0"], 2);
        expect(mixed.D06.metrics).toMatchObject({
            missing: 1,
            unconfirmedMissing: 3,
            directories: {
                reports: { verification: "VERIFIED" },
                attachments: { verification: "UNVERIFIED" },
            },
        });
        expect(mixed.D07.executionStatus).toBe("INCOMPLETE");
        expect(mixed.D09.metrics).toMatchObject({
            aboveMetadata: 1,
            logicalQuotaComplete: true,
            physicalBytesComplete: false,
        });
        expect(mixed.D13.metrics.knownNonReplayable).toBe(1);
        expect(mixed.D14.metrics.counters).toHaveLength(12);
        expect(execute(flags, 2, "text")).toContain("unconfirmedMissing");
        await writeFile(join(root, "attachments/5"), "abcde");
        const deep = diagnose("--mode=deep", "--storage-root=" + root);
        expect(deep.D06.missing).toBe(3);
        expect(deep.D09.observedDistinctReferencedBytes).toBe("8");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
    expect(await snapshot()).toEqual(before);
    expect(m.D01.files).toBe("4");
    expect(m.D02.waiting).toBe(1);
    expect(m.D02.eligible).toBe(1);
    expect(m.D03.eligible).toBe(4);
    expect(m.D04.submitterCascade).toBe(2);
    expect(m.D05.retryDue).toBe(1);
    expect(m.D08).toMatchObject({ sharedPath: 2, zeroWithAttachments: 1 });
    expect(m.D09).toMatchObject({
        recordedBytes: "9007199254740993",
        logicalBytes: "24",
        aboveMetadata: 1,
    });
    expect(m.D10.sharedFile).toBe(2);
    expect(m.D11).toMatchObject({ pendingWithEvidence: 1, missingReviewEvidence: 1 });
    expect(m.D12.archivedReports).toBe(2);
    expect(m.D13.expired).toBe(1);
    expect(m.D13.unresolvedResource).toBeUndefined();
    expect(m.D14.rows).toBe(12);
    expect(m.D03.historicalMetadata).toBe(1);
    const deleted = await db.userFile.create({
        data: { ...data, fileSize: 5, deletionStatus: "deleted" },
    });
    await db.projectReport.createMany({
        data: [
            { ...report, fileId: deleted.id },
            { ...report, fileId: deleted.id },
        ],
    });
    const cascade = inspect(["--sample-limit=1"]);
    expect(cascade.D03.metrics).toMatchObject({ reportCascade: 1, eligible: 5 });
    expect(cascade.D03.samples[0]).toMatchObject({ fileId: deleted.id, linkedReport: true });
    expect(cascade.D04.metrics.fileCascade).toBe(4);
    expect(cascade.D14.metrics.counters).toHaveLength(12);
    expect(m.D15.historicalNullReport).toBe(1);
    expect(m.D17.applied).toContain("20260718152000_add_storage_quota");
}, 30000);
it("distinguishes individual and aggregate release risks with exact per-file sums", async () => {
    const cases: [string, number, number[][], string, string, string[]][] = [
        ["100", 100, [[10]], "10", "10", ["belowMetadata"]],
        [
            "100",
            0,
            [[110]],
            "110",
            "110",
            ["belowMetadata", "individualReleaseRisk", "aggregateReleaseRisk"],
        ],
        ["100", 0, [[60], [60]], "120", "60", ["belowMetadata", "aggregateReleaseRisk"]],
        ["100", 90, [[10]], "10", "10", []],
        [
            "0",
            0,
            [[1]],
            "1",
            "1",
            ["belowMetadata", "individualReleaseRisk", "aggregateReleaseRisk"],
        ],
        [
            "100",
            0,
            [[50, 30, 40]],
            "120",
            "120",
            ["belowMetadata", "individualReleaseRisk", "aggregateReleaseRisk"],
        ],
        [
            "100",
            0,
            [
                [10, 20, 30],
                [5, 15, 25],
            ],
            "105",
            "60",
            ["belowMetadata", "aggregateReleaseRisk"],
        ],
        ["9007199254740993", 0, [[1, 2]], "3", "3", ["aboveMetadata", "overLimit"]],
        ["0", 0, [[0]], "0", "0", ["ambiguous"]],
    ];
    const ids: number[] = [];
    for (const [index, [recorded, active, deleting]] of cases.entries()) {
        const { id: userId } = await db.user.create({
            data: {
                name: "quota",
                email: "quota-" + index + "@example.invalid",
                password: "disabled",
                storageUsedBytes: BigInt(recorded),
            },
        });
        ids.push(userId);
        const common = {
            userId,
            storagePath: "documents/q" + index,
            fileExtension: "pdf",
            originalFileName: "private-fixture",
        };
        if (active) await db.userFile.create({ data: { ...common, fileSize: active } });
        await db.userFile.create({ data: { ...common, fileSize: 300, deletionStatus: "deleted" } });
        for (const [fileSize, ...sizes] of deleting) {
            await db.userFile.create({
                data: {
                    ...common,
                    fileSize,
                    deletionStatus: "deleting",
                    attachmentFiles: {
                        create: sizes.map((size) => ({
                            fileSize: size,
                            fileName: "private-fixture",
                            filePath: "attachments/q" + index + size,
                            mimeType: "application/pdf",
                        })),
                    },
                },
            });
        }
    }
    const result = inspect(["--sample-limit=100"]).D09;
    expect(result.severity).toBe("LOW");
    expect(result.metrics.accountingStatus).toBe("RETIRED_INFORMATIONAL_ONLY");
    for (const [
        index,
        [recorded, active, , deleting, largestRelease, reasons],
    ] of cases.entries()) {
        const sample = result.samples.find((s) => s.userId === ids[index]);
        if (!reasons.length) expect(sample).toBeUndefined();
        else
            expect(sample).toMatchObject({
                recorded,
                active: String(active),
                deleting,
                largestRelease,
                reasons,
            });
    }
    const huge = BigInt("9007199254740993");
    await db.userFile.create({
        data: {
            userId: ids[7],
            storagePath: "documents/huge",
            fileSize: huge,
            fileExtension: "pdf",
            originalFileName: "private-fixture",
            deletionStatus: "deleting",
        },
    });
    const large = inspect(["--sample-limit=100"]).D09.samples.find((s) => s.userId === ids[7]);
    expect(large).toMatchObject({
        largestRelease: String(huge),
        deleting: String(huge + BigInt(3)),
        reasons: ["belowMetadata", "aggregateReleaseRisk", "overLimit"],
    });
}, 30000);

it("identifies recursive forbidden keys without fetching bodies or counting one record twice", async () => {
    const { id: userId } = await db.user.create({
        data: { name: "replay", email: "replay@example.invalid", password: "disabled" },
    });
    const file = await db.userFile.create({
        data: {
            userId,
            storagePath: "documents/replay",
            fileSize: 1,
            fileExtension: "pdf",
            originalFileName: "private-fixture",
        },
    });
    const before = inspect(["--sample-limit=100"]).D13;
    const fixtures: [
        Prisma.DocumentIdempotencyUncheckedCreateInput["responseBody"],
        string[],
        Partial<Prisma.DocumentIdempotencyUncheckedCreateInput>?,
    ][] = [
        [{}, []],
        [{}, ["hashMismatchExpected"], { requestHash: null }],
        [Prisma.DbNull, ["missingResponse", "invalidResponseBody", "recovery"]],
        [Prisma.JsonNull, ["missingResponse", "invalidResponseBody", "recovery"]],
        [[], ["missingResponse", "invalidResponseBody", "recovery"]],
        ["sensitive-body", ["missingResponse", "invalidResponseBody", "recovery"]],
        [{ storagePath: "sensitive-body" }, ["unsafeResponse", "recovery"]],
        [{ filePath: false }, ["unsafeResponse", "recovery"]],
        [{ nested: { storagePath: 0 } }, ["unsafeResponse", "recovery"]],
        [{ nested: { more: { filePath: "" } } }, ["unsafeResponse", "recovery"]],
        [{ nested: [{ storagePath: null }] }, ["unsafeResponse", "recovery"]],
        [{ filePath: null }, ["unsafeResponse", "recovery"]],
        [{ text: "storagePath filePath sensitive-body" }, []],
        [{}, ["unresolvedResource"], { resourceId: 2147483647 }],
        [{}, ["missingLease"], { status: "processing", resourceType: null, resourceId: null }],
        [
            { filePath: null },
            [
                "hashMismatchExpected",
                "missingResponse",
                "unsafeResponse",
                "legacyOrIncompleteResource",
            ],
            { requestHash: null, responseStatus: null, resourceId: null },
        ],
        ...["", "a".repeat(63), "g".repeat(64), "A".repeat(64), "a".repeat(63) + " ", "a".repeat(63) + "\n", "ก".repeat(64)].map(
            (requestHash): (typeof fixtures)[number] => [{}, ["malformedRequestHash"], { requestHash }],
        ),
        [{ filePath: "x" }, ["malformedRequestHash", "unsafeResponse"], { requestHash: "short" }],
        [
            {},
            ["malformedRequestHash", "missingLease"],
            { requestHash: "short", status: "processing", resourceType: null, resourceId: null },
        ],
        [{}, ["malformedRequestHash", "failed.tor"], { requestHash: "short", status: "failed", resourceType: null, resourceId: null }],
        [{}, ["malformedRequestHash", "recovery"], { requestHash: "short", status: "recovery_required" }],
    ];
    const ids: string[] = [];
    for (const [index, [responseBody, , override]] of fixtures.entries()) {
        const row = await db.documentIdempotency.create({
            data: {
                userId,
                documentType: "tor",
                idempotencyKey: "private-fixture" + index,
                requestHash: "a".repeat(64),
                status: "completed",
                responseBody,
                responseStatus: 200,
                completed_at: new Date(),
                resourceType: "user_file",
                resourceId: file.id,
                ...override,
            },
            select: { id: true },
        });
        ids.push(String(row.id));
    }
    const result = inspect(["--sample-limit=100"]).D13;
    expect(result.severity).toBe("HIGH");
    expect(result.findingCount - before.findingCount).toBe(25);
    expect(
        Number(result.metrics.knownNonReplayable) - Number(before.metrics.knownNonReplayable ?? 0),
    ).toBe(20);
    expect(result.metrics.structurallyEligible).toBe(3);
    expect(result.metrics.malformedRequestHash).toBe(11);
    expect(result.metrics.legacyHashAbsent).toBe(Number(before.metrics.legacyHashAbsent ?? 0) + 2);
    expect(JSON.stringify(result)).not.toMatch(/a{16}|g{16}|A{16}|ก{16}|short/);
    for (const [index, [, reasons]] of fixtures.entries()) {
        expect(result.samples.find((s) => s.recordId === ids[index])?.reasons ?? []).toEqual(
            reasons,
        );
    }
    expect(execute(["--sample-limit=100"], 1, "text")).toContain("knownNonReplayable");
}, 30000);

it("explains relationship, aggregation and JSON projections on the disposable server", async () => {
    const reader = new PrismaClient({ datasourceUrl: target.href });
    const options = parse([]);
    const checks = createChecks(options);
    const plans = new Map<string, string>();
    try {
        await inspectDatabase(
            async (query: Prisma.Sql) => {
                const marker = ["AS linkedReport", "JOIN LATERAL", "JSON_CONTAINS_PATH"].find(
                    (value) => query.sql.includes(value),
                );
                if (marker) {
                    const [row] = await reader.$queryRaw<Record<string, unknown>[]>(
                        Prisma.sql`EXPLAIN FORMAT=JSON ${query}`,
                    );
                    const plan = Object.values(row)[0];
                    const text =
                        plan instanceof Uint8Array
                            ? Buffer.from(plan).toString("utf8")
                            : typeof plan === "string"
                              ? plan
                              : JSON.stringify(plan);
                    const indexes = Array.from(text.matchAll(/"(\w+_idx)"/g), (match) => match[1]);
                    plans.set(marker, indexes.join(","));
                }
                return reader.$queryRaw<Record<string, unknown>[]>(query);
            },
            checks,
            options,
            new AbortController().signal,
        );
        expect(plans.size).toBe(3);
        expect(plans.get("AS linkedReport")).toContain("ProjectReport_fileId_idx");
        expect(plans.get("JOIN LATERAL")).toContain("UserFile_userId_idx");
        expect(plans.get("JOIN LATERAL")).toContain("AttachmentFile_userFileId_idx");
        expect(checks.D17.reasons).toEqual([]);
    } finally {
        await reader.$disconnect();
    }
}, 30000);

it("D05 projects safe categories and matches worker selection on the same rows", async () => {
    const { reconcileDeletingFiles } = await import("@/lib/services/fileService/reconciliation");
    const { prisma } = await import("@/lib/server/db");
    const baseline = diagnose("--sample-limit=0").D05;
    const account = await db.user.create({ data: {
        name: "protocol", email: "protocol@example.invalid", password: "disabled",
    } });
    try {
        const past = new Date("2020-01-01Z");
        const future = new Date("2037-01-01Z");
        const rows: [string | null, number, Date | null, Date][] = [
            ["V1:ADMITTED", 0, null, future],
            ["V1:ADMITTED", 0, null, past],
            ["V1:RETRY", 1, future, past],
            ["V1:RETRY", 1, past, past],
            ["V1:RETENTION", 0, future, past],
            ["V1:RETENTION", 1, past, past],
            ["REVIEW:FILE_SHARED_REFERENCE", 1, null, past],
            ["REVIEW:UNVERIFIED_ADMISSION", 1, past, past],
            [null, 0, null, past],
            ["/private-fixture/sensitive-body", 1, past, past],
            ["V9:private-fixture", 0, null, past],
            ["v1:admitted", 0, null, past],
        ];
        await db.userFile.createMany({
            data: rows.map(([deletionLastError, deletionAttempts, deletionNextAttemptAt, updated_at]) => ({
                userId: account.id, originalFileName: "private-fixture", fileExtension: "pdf",
                // A valid shared path blocks unlink while preserving D08 coverage.
                storagePath: "documents/private-fixture-shared", fileSize: 1, deletionStatus: "deleting",
                deletionLastError, deletionAttempts, deletionNextAttemptAt, updated_at,
            })),
        });
        const check = inspect(["--sample-limit=0"]).D05;
        const added = (key: string) => Number(check.metrics[key] ?? 0) - Number(baseline[key] ?? 0);
        expect(check.samples).toEqual([]);
        expect(check.severity).toBe("HIGH");
        expect(added("manualReviewRequired")).toBe(2);
        expect(added("unverifiedAdmission")).toBe(4);
        expect(added("admitted")).toBe(2);
        expect(added("eligibleForRetry")).toBe(3);
        expect(added("lifecycleDeferred")).toBe(1);
        expect(added("workerSelectable")).toBe(7);
        expect(execute(["--sample-limit=100"], 1, "text")).toContain("manualReviewRequired");
        const result = await reconcileDeletingFiles({ userId: account.id, now: new Date("2031-01-01Z") });
        expect(result.scanned).toBe(added("workerSelectable"));
        expect(result.completed).toBe(0);
        expect(await db.userFile.count({ where: {
            userId: account.id, deletionLastError: "REVIEW:UNVERIFIED_ADMISSION",
        } })).toBe(5);
    } finally {
        await db.user.delete({ where: { id: account.id } });
        await prisma.$disconnect();
    }
}, 30000);

it("assesses quota differences per account without proposing a repair", async () => {
    const root = await mkdtemp(join(tmpdir(), "integrity-"));
    const ids: number[] = [];
    const account = async (recorded: number) => {
        const { id } = await db.user.create({ data: {
            name: "assessed", email: `assessed-${ids.length}@example.invalid`, password: "disabled",
            storageUsedBytes: BigInt(recorded),
        } });
        ids.push(id);
        return id;
    };
    const add = (userId: number, storagePath: string, fileSize: number, attached: [string, number][] = []) =>
        db.userFile.create({ data: {
            userId, storagePath, fileSize, fileExtension: "pdf", originalFileName: "private-fixture",
            attachmentFiles: { create: attached.map(([filePath, size]) => ({
                filePath, fileSize: size, fileName: "private-fixture", mimeType: "application/pdf",
            })) },
        } });
    try {
        const legacy = await account(30810);
        await add(legacy, "documents/assess-legacy", 0, [["attachments/assess-a", 20681], ["attachments/assess-b", 169609]]);
        await add(legacy, "documents/assess-new", 30810);
        const shared = [await account(4), await account(4)];
        for (const id of shared) await add(id, "documents/assess-shared", 4);
        const clean = await account(3);
        await add(clean, "documents/assess-clean", 3);

        const rows = () => Promise.all([
            db.user.findMany({ where: { id: { in: ids } } }), db.userFile.findMany({ where: { userId: { in: ids } } }),
        ]);
        const before = await rows();
        interface Assessment { userId: number; classification: string; [key: string]: unknown }
        const read = (flags: string[], code?: number) => {
            const { metrics } = inspect(["--sample-limit=100", ...flags], code).D09;
            const list = metrics.accountAssessments as Assessment[];
            return { metrics, of: (id: number) => list.find((item) => item.userId === id) };
        };
        const quick = read([]);
        expect(quick.of(legacy)).toMatchObject({
            classification: "LEGACY_OR_AMBIGUOUS",
            reasons: ["LEGACY_ZERO_SIZE", "RECORDED_BELOW_LOGICAL"],
            recorded: "30810", activePrimary: "30810", activeAttachments: "190290", deleting: "0",
            logical: "221100", difference: "-190290", legacyZero: 1, legacyZeroWithAttachments: 1,
            physicalEvidence: "NOT_INSPECTED", missingFiles: null, manualRepairReviewable: false,
        });
        // Both uploaders are named even though their balances match the metadata.
        for (const id of shared) {
            expect(quick.of(id)).toMatchObject({ classification: "SHARED_REFERENCES", difference: "0", logical: "4" });
        }
        expect(quick.of(clean)).toBeUndefined();

        for (const dir of ["documents", "reports", "attachments"]) await mkdir(join(root, dir));
        await writeFile(join(root, "documents/assess-new"), Buffer.alloc(30810));
        await writeFile(join(root, "documents/assess-clean"), "abc");
        const deep = read(["--mode=deep", "--storage-root=" + root], 2);
        expect(deep.of(legacy)).toMatchObject({
            physicalEvidence: "INCOMPLETE", missingFiles: 1, unconfirmedMissing: 2, manualRepairReviewable: false,
        });
        // Attachments could not be verified, so nothing is reported as consistent.
        expect(deep.of(clean)).toMatchObject({ classification: "INCOMPLETE_INSPECTION" });
        const limited = inspect(["--sample-limit=1"]).D09.metrics;
        expect(limited.accountAssessments).toHaveLength(1);
        for (const key of ["recordedBytes", "logicalBytes", "accountClassifications", "accountsNeedingInvestigation"]) {
            expect(limited[key]).toEqual(quick.metrics[key]);
        }
        expect(await rows()).toEqual(before);
    } finally {
        await db.user.deleteMany({ where: { id: { in: ids } } });
        await rm(root, { recursive: true, force: true });
    }
}, 30000);

it("names every kind of pending deletion per account", async () => {
    const { id: userId } = await db.user.create({ data: {
        name: "pending", email: "pending@example.invalid", password: "disabled", storageUsedBytes: 6,
    } });
    try {
        const markers = ["V1:ADMITTED", "V1:RETRY", "V1:RETENTION", "REVIEW:FILE_SHARED_REFERENCE", null, "/private-fixture/old"];
        await db.userFile.createMany({ data: markers.map((deletionLastError, i) => ({
            userId, storagePath: "documents/pending-" + i, fileSize: 1, fileExtension: "pdf",
            originalFileName: "private-fixture", deletionStatus: "deleting", deletionLastError,
        })) });
        const list = inspect(["--sample-limit=100"]).D09.metrics.accountAssessments as Record<string, unknown>[];
        expect(list.find((item) => item.userId === userId)).toMatchObject({
            classification: "PENDING_DELETION", difference: "0", outstandingRelease: "6", largestRelease: "1",
            pendingDeletions: 6, pendingRetry: 1, pendingRetention: 1, pendingReview: 1, pendingUnverified: 2,
            manualRepairReviewable: false, needsInvestigation: true,
        });
    } finally {
        await db.user.delete({ where: { id: userId } });
    }
}, 30000);
