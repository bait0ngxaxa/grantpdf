// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
    mkdtemp,
    mkdir,
    readFile,
    rename,
    readdir,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "../scripts/diagnostics/data-integrity-check.mjs";
import { createChecks, finish, render } from "../scripts/diagnostics/report.mjs";
import { storageChecks, metadata, normalize } from "../scripts/diagnostics/storage.mjs";
import { inspectDatabase } from "../scripts/diagnostics/database.mjs";

describe("integrity CLI", () => {
    it("defaults to database only", () => {
        expect(parse([])).toMatchObject({
            mode: "quick",
            format: "text",
            batchSize: 200,
            concurrency: 2,
            sampleLimit: 10,
        });
        expect(parse(["--mode=deep", "--format=json", "--sample-limit=0"])).toMatchObject({
            mode: "deep",
            format: "json",
            sampleLimit: 0,
        });
    });
    it.each([
        "--apply",
        "--repair",
        "--delete",
        "--fix",
        "--mode=all",
        "--format=html",
        "--storage-root=../x",
        "--batch-size=0",
        "--batch-size=1001",
        "--concurrency=9",
        "--concurrency=NaN",
        "--sample-limit=Infinity",
        "--sample-limit=-1",
        "--sample-limit=101",
        "--batch-size=1.5",
        "--batch-size=1e2",
    ])("rejects %s", (arg) => expect(() => parse([arg])).toThrow());
    it("never falls back, echoes input or needs credentials for help", () => {
        const run = (args, url = "") =>
            spawnSync(process.execPath, ["scripts/diagnostics/data-integrity-check.mjs", ...args], {
                encoding: "utf8",
                env: {
                    DATABASE_URL: "mysql://secret:secret@127.0.0.1:1/test",
                    DIAGNOSTICS_DATABASE_URL: url,
                },
            });
        expect(run(["--help"]).status).toBe(0);
        for (const result of [run([]), run(["--secret"]), run([], "mysql://secret")]) {
            expect(result.status).toBe(2);
            expect(result.stdout).toBe("");
            expect(result.stderr).not.toContain("secret");
        }
    });
    it("bounds samples independently of counts and prioritizes incomplete execution", () => {
        const options = parse(["--sample-limit=1"]);
        const checks = createChecks(options);
        const report = () => finish(options, new Date().toISOString(), checks);
        expect(report().exitCode).toBe(0);
        expect(report().summary.skipped).toBe(2);
        for (let i = 0; i < 3; i++) checks.D03.issue("risk", { bytes: 9007199254740993n }, "HIGH");
        expect(report().exitCode).toBe(1);
        expect(render(report(), "text")).toContain("D03");
        const json = JSON.parse(render(report(), "json"));
        expect(json.checks[2].samples).toEqual([{ reason: "risk", bytes: "9007199254740993" }]);
        expect(json.checks[2].findingCount).toBe(3);
        checks.D17.partial("unavailable");
        expect(report().exitCode).toBe(2);
    });
});
it("accepts empty and clean result sets with complete migration history", async () => {
    const options = parse([]);
    const dirs = await readdir("prisma/migrations", { withFileTypes: true });
    for (const users of [[], [{ id: 1, status: "active", role: "member" }]]) {
        const c = createChecks(options);
        await inspectDatabase(
            async (q) => {
                if (q.sql.includes("_prisma_migrations"))
                    return dirs
                        .filter((d) => d.isDirectory())
                        .map((d) => ({ name: d.name, finished: 1 }));
                if (q.sql.includes("VERSION")) return [{ version: "8.0" }];
                if (q.sql.includes("t.role")) return users;
                return [];
            },
            c,
            options,
            new AbortController().signal,
        );
        expect(finish(options, "start", c).exitCode).toBe(0);
    }
});
it("isolates failed queries and redacts historical values", async () => {
    const options = parse([]);
    const c = createChecks(options);
    await inspectDatabase(
        async (q) => {
            if (q.sql.includes("_prisma_migrations"))
                return [
                    { name: "private", rolled: 1 },
                    { name: "private", logged: 1 },
                ];
            if (q.sql.includes("audit_logs")) throw Error("private");
            if (q.sql.includes("t.role"))
                return [
                    { id: 1, status: "deleted", removed: 1, scheduled: 1, role: "member" },
                    { id: 2, status: "private", role: "admin" },
                ];
            if (q.sql.includes("VERSION")) return [{ version: "8.0" }];
            return [];
        },
        c,
        options,
        new AbortController().signal,
    );
    expect(c.D01.executionStatus).toBe("INCOMPLETE");
    expect(c.D02.metrics.waiting).toBe(1);
    expect(c.D16.metrics.user).toBe(1);
    expect(c.D17.metrics).toMatchObject({ rolledBack: 1, failedMigration: 1 });
    expect(c.D17.metrics.missingMigration).toBeGreaterThan(0);
    expect(render(finish(options, "start", c), "json")).not.toContain("private");
});
it("stops scheduling on cancellation", async () => {
    const options = parse([]);
    const read = vi.fn();
    await expect(
        inspectDatabase(read, createChecks(options), options, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
});
it("distinguishes inaccessible metadata from absence", async () => {
    for (const [code, error] of [
        ["ENOENT", "missing"],
        ["EACCES", "permissionDenied"],
        ["EIO", "filesystemError"],
    ]) {
        expect(
            await metadata("root", "documents/file", async () => {
                throw { code };
            }),
        ).toEqual({ error });
    }
    expect(normalize("storage\\reports\\a")).toEqual({ path: "reports/a" });
    expect(normalize("../private").error).toBe("outsideRoot");
    expect(normalize("").error).toBe("invalidPath");
});
it("reads shared roots without following nested links or changing fixtures", async () => {
    const temp = await mkdtemp(join(tmpdir(), "grant-"));
    try {
        const root = join(temp, "storage");
        const options = { ...parse(["--mode=deep"]), root };
        const execute = async (rows) => {
            const c = createChecks(options);
            const disk = await storageChecks(c, options, new AbortController().signal);
            for (const row of rows) await disk.page([row]);
            await disk.finish();
            return c;
        };
        const row = { id: 1, state: "active", path: "documents/doc", bytes: 3 };
        expect((await execute([row])).D06.executionStatus).toBe("INCOMPLETE");
        const shared = join(temp, "shared");
        await mkdir(shared);
        await symlink(shared, root, "junction");
        for (const folder of ["documents", "reports", "attachments", "tmp"])
            await mkdir(join(root, folder));
        expect((await execute([row])).D06.metrics.missing).toBeUndefined();
        for (const file of [
            "documents/doc",
            "reports/report",
            "attachments/a",
            "tmp/ignore",
            "reports/extra",
        ])
            await writeFile(join(root, file), "abc");
        const rows = [
            row,
            { ...row, path: "documents/not-found" },
            { ...row, path: "reports/report", bytes: 5 },
            { ...row, path: "storage/attachments/a", attachment: 1 },
            { ...row, path: "attachments/a", state: "deleted" },
        ];
        const before = await readdir(shared, { recursive: true });
        const recent = await execute(rows);
        expect(recent.D06.metrics.missing).toBe(1);
        expect(recent.D07.metrics.recent).toBe(1);
        expect(recent.D08.metrics).toMatchObject({ sizeMismatch: 1, sharedPath: 1 });
        expect(recent.D09.metrics.observedDistinctReferencedBytes).toBe(9n);
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 172800000);
        expect((await execute(rows)).D07.metrics.candidate).toBe(1);
        expect(await readdir(shared, { recursive: true })).toEqual(before);
        expect(await readFile(join(root, row.path), "utf8")).toBe("abc");
        await mkdir(join(shared, "documents/subdir"));
        expect(
            (await execute([row, { ...row, path: "documents/subdir" }])).D06.metrics.directory,
        ).toBe(1);
        await symlink(join(shared, "reports"), join(shared, "documents/link"), "junction");
        const links = await execute([
            row,
            { ...row, path: "documents/link/report" },
            { ...row, path: "documents/link" },
        ]);
        expect(links.D06.metrics.symbolicLink).toBe(2);
        expect(links.D07.executionStatus).toBe("INCOMPLETE");
    } finally {
        vi.restoreAllMocks();
        await rm(temp, { recursive: true, force: true });
    }
});
async function fixtureChecks(flags, rows, capacity) {
    const options = parse(flags);
    const c = createChecks(options);
    const dirs = await readdir("prisma/migrations", { withFileTypes: true });
    await inspectDatabase(
        async (q) => {
            if (q.sql.includes("_prisma_migrations"))
                return dirs
                    .filter((d) => d.isDirectory())
                    .map((d) => ({ name: d.name, finished: 1 }));
            if (q.sql.includes("VERSION")) return [{ version: "8.0" }];
            for (const [match, data] of Object.entries(rows))
                if (q.sql.includes(match)) return data;
            return [];
        },
        c,
        options,
        new AbortController().signal,
        capacity,
    );
    return { c, report: finish(options, "start", c) };
}

describe("directory evidence", () => {
    async function check(paths, physical = [], change, capacity) {
        const root = await mkdtemp(join(tmpdir(), "integrity-"));
        try {
            for (const folder of ["documents", "attachments", "reports"])
                await mkdir(join(root, folder));
            for (const path of physical) await writeFile(join(root, path), "a");
            const options = { ...parse(["--mode=deep", "--sample-limit=0"]), root };
            const c = createChecks(options);
            const disk = await storageChecks(c, options, new AbortController().signal, capacity);
            await disk.page(
                paths.map((path, id) => ({
                    id,
                    path: path.split(":")[0],
                    state: path.split(":")[1] ?? "active",
                    bytes: 1,
                })),
            );
            if (change) await change(root);
            await disk.finish();
            return { c, exit: finish(options, "start", c).exitCode };
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }
    it("does not use documents to validate an empty reports mount", async () => {
        const { c, exit } = await check(["documents/a", "reports/a", "reports/b"], ["documents/a"]);
        expect(exit).toBe(2);
        expect(c.D06.metrics.directories.reports).toMatchObject({
            verification: "UNVERIFIED",
            expectedActive: 2,
            unconfirmedMissing: 2,
            confirmedMissing: 0,
        });
        expect(c.D06.findingCount).toBe(0);
        expect(c.D07.executionStatus).toBe("INCOMPLETE");
    });
    it("confirms within one directory and accepts unused empty folders", async () => {
        const { c, exit } = await check(["documents/a", "documents/b"], ["documents/a"]);
        expect(exit).toBe(1);
        expect(c.D06.metrics.directories.documents).toMatchObject({
            matchedActive: 1,
            confirmedMissing: 1,
        });
        expect(c.D06.metrics.directories.reports.expectedActive).toBe(0);
    });
    it.each([false, true])(
        "requires an active match even with historical evidence",
        async (historical) => {
            const { c, exit } = await check(
                ["reports/a", "reports/old:deleted", "attachments/b"],
                historical ? ["reports/old"] : [],
            );
            expect(exit).toBe(2);
            expect(c.D06.metrics.unconfirmedMissing).toBe(2);
            expect(c.D06.findingCount).toBe(0);
        },
    );
    it("retains verified findings when another directory changes identity", async () => {
        const { c, exit } = await check(
            ["reports/a", "reports/b", "documents/a", "documents/b"],
            ["documents/a", "reports/a"],
            async (root) => {
                await rename(join(root, "reports"), join(root, "previous"));
                await mkdir(join(root, "reports"));
            },
        );
        expect(exit).toBe(2);
        expect(c.D06.metrics).toMatchObject({ missing: 1, unconfirmedMissing: 1 });
        expect(c.D07.metrics.directories.reports).toBe("UNVERIFIED");
    });
    it("never emits candidates with an overflowed reference set", async () => {
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 172800000);
        try {
            const { c, exit } = await check(
                ["documents/a", "reports/b:deleting", "attachments/c:deleted", "documents/a"],
                ["documents/a", "reports/b", "attachments/c"],
                undefined,
                2,
            );
            expect(exit).toBe(2);
            expect(c.D07.findingCount).toBe(0);
            expect(c.D08.metrics.sharedPath).toBe(1);
            expect(c.D09.metrics.physicalBytesComplete).toBe(false);
            expect(c.D09.metrics.observedDistinctReferencedBytes).toBeUndefined();
        } finally {
            vi.restoreAllMocks();
        }
    });
});

it.each([1, 2, 3])("reports quick path coverage at %i unique references", async (n) => {
    const rows = ["documents/a", "reports/b", "attachments/c"]
        .slice(0, n)
        .map((path, id) => ({ id, path, state: "active", bytes: "1" }));
    const { c, report } = await fixtureChecks(
        ["--sample-limit=0"],
        {
            "t.storagePath AS path": [rows[0], ...rows, rows[0]],
            "t.storage_used_bytes": [
                {
                    id: 1,
                    recorded: "100",
                    activeBytes: "100",
                    deletingBytes: "0",
                    largestRelease: "0",
                    outstanding: "0",
                },
            ],
        },
        2,
    );
    expect(c.D08.metrics).toMatchObject({
        sharedPath: 2,
        maxTrackedPaths: 2,
        trackedPaths: Math.min(n, 2),
        capacityExceeded: n > 2,
        duplicateDetectionComplete: n <= 2,
        referenceCoverageComplete: n <= 2,
    });
    expect(c.D09.metrics).toMatchObject({
        logicalBytes: 100n,
        logicalQuotaComplete: true,
        physicalBytesComplete: null,
    });
    expect(c.D09.executionStatus).toBe("COMPLETED");
    expect(c.D06.executionStatus).toBe("SKIPPED");
    expect(report.exitCode).toBe(n > 2 ? 2 : 1);
});

const counters = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1,
    contractType: ["ABS", "DMR", "SIP"][i % 3],
    buddhistYear: 2560 + Math.floor(i / 3),
    currentNumber: 42 + i,
}));
it.each([undefined, 0, 1, 10, 20])(
    "retains full contract baseline with sample limit %s",
    async (limit) => {
        const { c, report } = await fixtureChecks(
            limit === undefined ? [] : ["--sample-limit=" + limit],
            { "t.contractType,": counters },
        );
        expect(report.exitCode).toBe(0);
        expect(c.D14.samples).toEqual([]);
        expect(c.D14.metrics.counters).toEqual(
            counters.map((r) => ({
                counterId: r.id,
                type: r.contractType,
                year: r.buddhistYear,
                currentNumber: r.currentNumber,
                next: r.currentNumber,
            })),
        );
        for (const format of ["text", "json"])
            expect(render(report, format)).toContain('"next":53');
    },
);
it("caps baseline independently, redacts unknown types and flags invalid values", async () => {
    const rows = Array.from({ length: 514 }, (_, i) => ({
        ...counters[0],
        id: i + 1,
        currentNumber: i === 0 ? 0 : 1,
        contractType: i === 1 ? "private" : "ABS",
    }));
    const { c, report } = await fixtureChecks(["--batch-size=1000", "--sample-limit=1"], {
        "t.contractType,": rows,
    });
    expect(report.exitCode).toBe(2);
    expect(c.D14.metrics.counters).toHaveLength(512);
    expect(c.D14.metrics.rows).toBe(514);
    expect(c.D14.metrics.counters[0].next).toBe(1);
    expect(c.D14.samples).toHaveLength(1);
    expect(render(report, "json")).not.toContain("private");
});

function crossFile(state, due, linkedReport = false) {
    return {
        id: 1,
        userId: 2,
        owner: 3,
        uploader: "deleted",
        downloadStatus: "pending",
        state,
        due,
        linkedReport,
    };
}
it.each([
    ["active", true, false, "HIGH"],
    ["active", false, false, "MEDIUM"],
    ["deleting", true, false, "HIGH"],
    ["deleting", false, false, "HIGH"],
    ["deleted", true, false, "INFO"],
    ["deleted", false, true, "HIGH"],
])("classifies %s due=%s linked=%s", async (state, due, linked, severity) => {
    const { c, report } = await fixtureChecks([], {
        "t.downloadStatus": [crossFile(state, due, linked)],
    });
    expect(c.D03.severity).toBe(severity);
    expect(c.D03.metrics[state]).toBe(1);
    expect(report.exitCode).toBe(severity === "INFO" ? 0 : 1);
});
it("prioritizes actionable files and excludes active uploaders", async () => {
    const { c } = await fixtureChecks(["--sample-limit=1"], {
        "t.downloadStatus": [
            crossFile("deleted", true),
            crossFile("active", false),
            { ...crossFile("active", true), id: 3 },
            { ...crossFile("active", true), uploader: "active" },
        ],
    });
    expect(c.D03.findingCount).toBe(2);
    expect(c.D03.samples[0].fileId).toBe(3);
});

it("does not label a missing deadline as future purge", async () => {
    const { c } = await fixtureChecks([], { "t.downloadStatus": [crossFile("active", null)] });
    expect(c.D03.metrics).toMatchObject({ unknownSchedule: 1, unknownDeletionRisk: 1 });
    expect(c.D03.samples[0].eligible).toBeNull();
});
it.each([
    [1, [false, true], [2]],
    [2, [false, false, true, true], [4, 3]],
    [1, [true, false], [1]],
    [1, [false, false], [1]],
    [0, [false, true], []],
    [1, [true], [1]],
])("prioritizes D09 integrity samples at limit %i for %j", async (limit, flags, ids) => {
    const rows = flags.map((uncertain, index) => ({
        id: index + 1, uncertain, recorded: "0", activeBytes: "1", deletingBytes: "2",
        largestRelease: "2", outstanding: "2",
    }));
    const { c, report } = await fixtureChecks(["--sample-limit=" + limit], { "t.storage_used_bytes": rows });
    const findings = flags.filter(Boolean).length;
    expect(c.D09.samples.map(sample => sample.userId)).toEqual(ids);
    expect(c.D09.findingCount).toBe(findings);
    expect(c.D09.severity).toBe(findings ? "LOW" : "INFO");
    expect(c.D09.metrics.ambiguous ?? 0).toBe(findings);
    expect(c.D09.metrics).toMatchObject({
        accountingStatus: "RETIRED_INFORMATIONAL_ONLY", belowMetadata: rows.length,
        individualReleaseRisk: rows.length, aggregateReleaseRisk: rows.length,
    });
    expect(report.exitCode).toBe(findings ? 1 : 0);
});

it("does not publish incomplete quota totals as zero", async () => {
    const { c, report } = await fixtureChecks([], {
        "t.storage_used_bytes": [{ id: 1, missingMetadata: 1 }],
    });
    expect(c.D09.metrics.logicalQuotaComplete).toBe(false);
    expect(c.D09.metrics.logicalBytes).toBeUndefined();
    expect(report.exitCode).toBe(2);
});
it.each([
    ["100", "10", "10"],
    ["0", "120", "60"],
    ["0", "110", "110"],
    ["90", "10", "10"],
])(
    "separates active %s, outstanding %s and largest %s",
    async (activeBytes, deletingBytes, largestRelease) => {
        const { c } = await fixtureChecks([], {
            "t.storage_used_bytes": [
                {
                    id: 1,
                    recorded: "100",
                    activeBytes,
                    deletingBytes,
                    largestRelease,
                    outstanding: deletingBytes,
                },
            ],
        });
        expect(c.D09.severity).toBe("INFO");
        expect(c.D09.findingCount).toBe(0);
        expect(c.D09.metrics.accountingStatus).toBe("RETIRED_INFORMATIONAL_ONLY");
    },
);
it("marks legacy replay as blocked independently of response and resource checks", async () => {
    const { c } = await fixtureChecks([], {
        JSON_CONTAINS_PATH: [
            {
                id: 1n,
                status: "completed",
                kind: "tor",
                legacy: true,
                resource: "user_file",
                hasId: true,
                fileId: 1,
            },
        ],
    });
    expect(c.D13.metrics).toMatchObject({ hashMismatchExpected: 1, knownNonReplayable: 1 });
    expect(c.D13.severity).toBe("MEDIUM");
});
it("reports a malformed hash once, apart from absent and eligible hashes", async () => {
    const row = { status: "completed", kind: "tor", resource: "user_file", hasId: true, fileId: 1 };
    const { c } = await fixtureChecks([], {
        JSON_CONTAINS_PATH: [
            { ...row, id: 1n, malformedHash: true },
            { ...row, id: 2n, malformedHash: true, unsafeBody: true },
            { ...row, id: 3n },
        ],
    });
    expect(c.D13.metrics).toEqual({
        malformedRequestHash: 2, unsafeResponse: 1, knownNonReplayable: 2, structurallyEligible: 1,
    });
    expect(c.D13).toMatchObject({ findingCount: 2, severity: "HIGH" });
});

it("distinguishes a new admission from a stale manual review", async () => {
    const row = { ...crossFile("deleting", false), uploader: "active", attempts: 0, scheduled: false, failed: true };
    const { c } = await fixtureChecks([], { "t.downloadStatus": [
        { ...row, marker: "admitted" },
        { ...row, id: 2, marker: "review", attempts: 1, stale: true },
    ] });
    expect(c.D05.metrics.retryMetadata).toBeUndefined();
    expect(c.D05.metrics.eligibleForRetry).toBeUndefined();
    expect(c.D05.metrics.manualReviewRequired).toBe(1);
});

const deletionRows = [
    // marker, attempts, schedule, stale, state, expected metric, worker selection
    ["admitted", 0, null, false, "deleting", "inProgress", false],
    ["admitted", 0, null, true, "deleting", "stale", true],
    ["retry", 1, "future", false, "deleting", "backoff", false],
    ["retry", 1, "past", false, "deleting", "retryDue", true],
    ["review", 1, null, true, "deleting", "manualReviewRequired", false],
    ["review", 0, null, true, "deleting", "manualReviewRequired", false],
    ["retention", 0, "future", true, "deleting", "lifecycleDeferred", false],
    ["retention", 1, "past", false, "deleting", "revalidationDue", true],
    ["none", 0, null, true, "deleting", "unverifiedAdmission", true],
    ["legacy", 1, "past", false, "deleting", "unverifiedAdmission", true],
    ["unknown", 0, null, false, "deleting", "unknownMarker", false],
    ["retry", -1, "future", false, "deleting", "negativeAttempts", false],
    ["retry", 1, null, true, "deleting", "retryMetadata", true],
    ["admitted", 0, null, false, "active", "unexpectedRetry", false],
    ["none", 3, null, true, "deleted", null, false],
    ["review", 1, "past", true, "deleting", "retryMetadata", false],
    ["retention", 0, null, true, "deleting", "retryMetadata", true],
].map(([marker, attempts, schedule, stale, state, metric, selectable], index) => ({
    row: { ...crossFile(state, false), uploader: "active", id: index + 1,
        marker, attempts, scheduled: Boolean(schedule), ready: schedule === "past", stale },
    metric, selectable,
}));

it.each(deletionRows)("D05 classifies $row.marker as $metric", async ({ row, metric, selectable }) => {
    const { c } = await fixtureChecks([], { "t.downloadStatus": [row] });
    const check = c.D05;
    if (metric) expect(check.metrics[metric]).toBe(1);
    expect(Boolean(check.metrics.workerSelectable)).toBe(selectable);
    if (!metric || ["inProgress", "lifecycleDeferred", "backoff"].includes(metric))
        expect(check.findingCount).toBe(0);
    if (row.marker === "review") {
        expect(check.metrics.manualReviewRequired).toBe(1);
        expect(check.metrics.eligibleForRetry).toBeUndefined();
        expect(check.metrics.stale).toBeUndefined();
    }
});

it.each([0, 10])("retains aggregate D05 evidence with sample limit %d", async limit => {
    const { c, report } = await fixtureChecks(["--sample-limit=" + limit], {
        "t.downloadStatus": deletionRows.map(({ row }) => row),
    });
    expect(c.D05.metrics).toMatchObject({
        admitted: 2, manualReviewRequired: 3, unverifiedAdmission: 3, unknownMarker: 1,
        lifecycleDeferred: 1, eligibleForRetry: 3, workerSelectable: 7, revalidationDue: 1,
    });
    expect(c.D05.severity).toBe("HIGH");
    expect(c.D05.samples.length).toBeLessThanOrEqual(limit);
    expect(report.exitCode).toBe(1);
    for (const format of ["text", "json"]) expect(render(report, format)).toContain("manualReviewRequired");
});

describe("account evidence on real files", () => {
    // [state, metadata bytes, stored bytes or null when absent, stored as attachment]
    async function assessed(files, account, { flags = [], capacity, setup } = {}) {
        const root = await mkdtemp(join(tmpdir(), "assessment-"));
        try {
            for (const folder of ["documents", "attachments", "reports"]) await mkdir(join(root, folder));
            const references = { primary: [], attachment: [] };
            for (const [id, [state, bytes, stored, attachment]] of files.entries()) {
                const path = (attachment ? "attachments/" : "documents/") + id;
                if (stored !== null) await writeFile(join(root, path), "x".repeat(stored));
                references[attachment ? "attachment" : "primary"].push({
                    id, userId: 1, path, state, bytes: String(bytes), attachment, parent: 1,
                });
            }
            await setup?.(root, references);
            const before = await readdir(root, { recursive: true });
            const { c, report } = await fixtureChecks(
                ["--mode=deep", "--storage-root=" + root, ...flags],
                {
                    "t.storagePath AS path": references.primary,
                    "t.filePath AS path": references.attachment,
                    "t.storage_used_bytes": [{
                        id: 1, recorded: "100", activeBytes: "0", deletingBytes: "0",
                        largestRelease: "0", outstanding: "0", ...account,
                    }],
                },
                capacity,
            );
            expect(await readdir(root, { recursive: true })).toEqual(before);
            return { c, report, item: c.D09.metrics.accountAssessments[0], metrics: c.D09.metrics };
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }
    const pending = (bytes, extra) => ({
        deletingBytes: String(bytes), outstanding: String(bytes), largestRelease: String(bytes),
        pendingFiles: "1", ...extra,
    });

    it.each([
        ["a smaller file", 3, false, "DELETING_FILE_SIZE_MISMATCH"],
        ["a missing file", null, false, "DELETING_FILE_MISSING"],
        ["a smaller attachment", 3, true, "DELETING_FILE_SIZE_MISMATCH"],
        ["a missing attachment", null, true, "DELETING_FILE_MISSING"],
        ["a matching file", 70, false, "PENDING_DELETION"],
    ])("never offers a repair review while deleting %s", async (_name, stored, attachment, reason) => {
        const { c, item } = await assessed([["deleting", 70, stored, attachment]], pending(70));
        expect(item).toMatchObject({
            classification: "PENDING_DELETION", physicalEvidence: "COMPLETE", difference: 30n,
            pendingDeletions: 1, outstandingRelease: 70n, missingFiles: 0, sizeMismatches: 0,
            manualRepairReviewable: false, needsInvestigation: true,
        });
        expect(item.reasons).toEqual(expect.arrayContaining(["PENDING_DELETION", "RECORDED_ABOVE_LOGICAL", reason]));
        // Unfinished deletions are not missing or mismatched active files.
        expect(c.D06.findingCount).toBe(0);
        expect(c.D08.metrics.sizeMismatch).toBeUndefined();
        expect(c.D09.metrics.deletingUnobserved).toBe(stored === null ? 1 : undefined);
    });

    it("counts a deletion of zero bytes and one with matching totals", async () => {
        expect((await assessed([["deleting", 0, 0]], pending(0))).item).toMatchObject({
            deleting: 0n, reasons: ["PENDING_DELETION", "RECORDED_ABOVE_LOGICAL"], manualRepairReviewable: false,
        });
        expect((await assessed([["deleting", 100, 100]], pending(100))).item).toMatchObject({
            difference: 0n, reasons: ["PENDING_DELETION"], manualRepairReviewable: false, needsInvestigation: true,
        });
    });

    it("offers a review for a plain active mismatch only after a complete deep scan", async () => {
        const files = [["active", 90, 90]];
        const account = { activeBytes: "90" };
        expect((await assessed(files, account)).item).toMatchObject({
            classification: "RECORDED_ABOVE_LOGICAL", physicalEvidence: "COMPLETE", manualRepairReviewable: true,
        });
        expect((await assessed(files, { activeBytes: "100" })).metrics).toMatchObject({
            accountClassifications: { CONSISTENT: 1 }, accountAssessments: [],
        });
        expect((await assessed([["active", 90, 5]], account)).item).toMatchObject({
            classification: "LEGACY_OR_AMBIGUOUS", manualRepairReviewable: false,
        });
        expect((await assessed([["active", 80, 80], ["active", 10, null]], account)).item).toMatchObject({
            classification: "MISSING_PHYSICAL_EVIDENCE", manualRepairReviewable: false,
        });
    });

    it.each([
        ["an unavailable folder", { setup: (root) => rm(join(root, "reports"), { recursive: true }) }],
        ["exhausted path capacity", { capacity: 1 }],
        ["an unresolved reference", { setup: (_root, { primary }) => primary.push({ ...primary[0], id: 9, userId: 2, path: "../outside" }) }],
    ])("withholds the review after %s", async (_name, options) => {
        const { item, report } = await assessed([["active", 45, 45], ["active", 45, 45]], { activeBytes: "90" }, options);
        expect(item).toMatchObject({ classification: "INCOMPLETE_INSPECTION", manualRepairReviewable: false });
        expect(report.exitCode).toBe(2);
    });
});

it("withdraws a review when the account scan stops after the first page", async () => {
    const root = await mkdtemp(join(tmpdir(), "assessment-"));
    try {
        for (const folder of ["documents", "attachments", "reports"]) await mkdir(join(root, folder));
        await writeFile(join(root, "documents/a"), "abc");
        const options = parse(["--mode=deep", "--batch-size=1", "--storage-root=" + root]);
        const c = createChecks(options);
        let pages = 0;
        await inspectDatabase(async (q) => {
            if (q.sql.includes("t.storagePath AS path"))
                return q.sql.includes("t.id>") ? [] : [{ id: 1, userId: 1, path: "documents/a", state: "active", bytes: "3" }];
            if (!q.sql.includes("t.storage_used_bytes")) return [];
            if (pages++) throw Error("connection lost");
            return [{ id: 1, recorded: "5", activeBytes: "3", deletingBytes: "0", largestRelease: "0", outstanding: "0" }];
        }, c, options, new AbortController().signal);
        expect(pages).toBe(2);
        expect(c.D09.executionStatus).toBe("INCOMPLETE");
        expect(c.D09.metrics.accountAssessments).toMatchObject([{
            physicalEvidence: "COMPLETE", difference: 2n, classification: "INCOMPLETE_INSPECTION", manualRepairReviewable: false,
        }]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
