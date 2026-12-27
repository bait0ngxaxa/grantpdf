// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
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
