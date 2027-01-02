import { chmod, rename, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import { PrismaClient } from "@prisma/client";
import { expect, it } from "vitest";
import { testDatabase } from "./target";

function url(username: string, password?: string): string {
    const u = new URL(testDatabase(process.env));
    if (!password || !/^[a-f0-9]{64}$/.test(password)) throw Error("missing test credential");
    u.username = username;
    u.password = password;
    return u.href;
}

it.skipIf(process.platform !== "linux")("survives death during publication, rollback and lost acknowledgement", async () => {
    const uid = process.getuid?.();
    if (!uid) throw Error("Repair tests require an unprivileged Linux account");
    const root = await mkdtemp(join(tmpdir(), "repair-"));
    const db = new PrismaClient();
    const env = {
        ...process.env, STORAGE_REPAIR_ROOT: root,
        STORAGE_REPAIR_APP_UID: String(uid),
        DIAGNOSTICS_DATABASE_URL: url("diagnostic_reader", process.env.TEST_READER_PASSWORD),
        STORAGE_REPAIR_DATABASE_URL: url("repair_writer", process.env.TEST_REPAIR_PASSWORD),
    };
    const script = "scripts/maintenance/file-repair.mjs";
    const run = (...args: string[]) => spawnSync(process.execPath,
        ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", ...args], { env, encoding: "utf8" });
    try {
        await db.user.deleteMany();
        for (const dir of ["documents", "attachments", "reports", ".a2"])
            await mkdir(join(root, dir), { mode: 0o700 });
        await db.user.createMany({ data: [6, 7, 8].map(id => ({
            id, name: "synthetic", email: "repair" + id + "@example.invalid", password: "disabled",
        })) });
        const inactive = await db.user.update({ where: { id: 8 }, data: { status: "deleted", deletedAt: new Date() } });
        await db.project.create({ data: { id: 15, userId: 6, name: "synthetic" } });
        const sizes = [137, 823, 511];
        const paths = ["attachments/a.pdf", "attachments/b.pdf", "documents/c.pdf"];
        for (const [i, storagePath] of paths.entries()) {
            await writeFile(join(root, storagePath), Buffer.alloc(sizes[i], i + 1));
            await db.userFile.create({ data: { id: 15 + i, userId: 6, projectId: 15,
                storagePath, fileExtension: "pdf", originalFileName: "private.pdf" } });
        }
        const originals = await Promise.all(paths.map(p => stat(join(root, p))));
        await db.attachmentFile.createMany({ data: paths.slice(0, 2).map((filePath, i) => ({
            id: i + 1, filePath, userFileId: 17, fileSize: sizes[i], fileName: "private.pdf", mimeType: "application/pdf",
        })) });
        // 78 legacy primaries, one current primary and two shared attachments.
        // Scale only the other 75 historical files to one byte each.
        const reserved = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
        for (let i = 0; i < 76; i++) {
            const storagePath = i === 0 ? "documents/repair_" + reserved + ".pdf" : "documents/extra-" + i;
            const fileSize = i === 0 ? 30810 : 0;
            await writeFile(join(root, storagePath), Buffer.alloc(fileSize || 1));
            await db.userFile.create({ data: { id: 100 + i, userId: 6, projectId: 15, storagePath, fileSize,
                originalFileName: "synthetic", fileExtension: "pdf" } });
        }
        await db.user.update({ where: { id: 6 }, data: { storageUsedBytes: 30810 } });
        await writeFile(join(root, "reports/orphan"), "untouched");
        const report = await db.projectReport.create({ data: {
            projectId: 15, userId: 6, fileId: 17, reportType: "synthetic",
        } });
        const restricted = new PrismaClient({ datasourceUrl: env.STORAGE_REPAIR_DATABASE_URL });
        try {
            await expect(restricted.$executeRaw`UPDATE User SET storage_used_bytes=1 WHERE id=6`).rejects.toThrow(/1142|1143/);
        } finally { await restricted.$disconnect(); }
        const probe = async (storagePath: string, blocked: boolean) => {
            const unrelated = await db.userFile.create({ data: {
                userId: 7, storagePath, fileSize: 12, originalFileName: "local", fileExtension: "pdf",
            } });
            const result = run("scripts/diagnostics/file-repair-plan.mjs", "--output=manifest", "--storage-root=" + root);
            const evidence = JSON.parse(result.stdout);
            expect(evidence.globalBlockingReasons).toEqual(blocked ? ["CROSS_ACCOUNT_REFERENCE"] : []);
            expect(evidence.blockedAccounts).toBeGreaterThan(0);
            const file = join(root, "probe.json");
            await writeFile(file, result.stdout, { mode: 0o600 });
            const verify = run(script, "--mode=verify", "--policy=FILE_INTEGRITY_V1", "--user-id=6",
                "--manifest=" + file, "--expected-plan-digest=" + evidence.planDigest);
            expect(verify.status, verify.stderr).toBe(blocked ? 2 : 0);
            await db.userFile.delete({ where: { id: unrelated.id } });
        };
        await probe("reports/orphan", false);
        await probe("storage/" + paths[0], true);
        const plan = run("scripts/diagnostics/file-repair-plan.mjs", "--output=manifest",
            "--storage-root=" + root);
        expect(plan.status, plan.stderr).toBe(1);
        const manifest = join(root, "plan.json");
        await writeFile(manifest, plan.stdout, { mode: 0o600 });
        const base = ["--policy=FILE_INTEGRITY_V1", "--user-id=6", "--manifest=" + manifest,
            "--expected-plan-digest=" + JSON.parse(plan.stdout).planDigest];
        const verify = run(script, "--mode=verify", ...base);
        expect(verify.status, verify.stderr).toBe(0);
        expect(JSON.parse(verify.stdout)).toMatchObject({ corrections: 78, copies: 2 });
        expect(run(script, "--mode=verify", ...base.map(a => a === "--user-id=6" ? "--user-id=8" : a)).stderr)
            .toContain("NOT_ELIGIBLE");
        const original = JSON.parse(plan.stdout);
        const filtered = run("scripts/diagnostics/file-repair-plan.mjs", "--user-id=6", "--output=manifest",
            "--storage-root=" + root);
        await writeFile(manifest, filtered.stdout);
        expect(run(script, "--mode=verify", ...base.slice(0, -1),
            "--expected-plan-digest=" + JSON.parse(filtered.stdout).planDigest).status).toBe(2);
        for (const change of [{ plannerVersion: "unsupported" }, { accounts: [...original.accounts, original.accounts[0]] },
            { complete: false }, { groups: [] }, { accounts: undefined }]) {
            await writeFile(manifest, JSON.stringify({ ...original, ...change }));
            expect(run(script, "--mode=verify", ...base).status).toBe(2);
        }
        await writeFile(manifest, "{");
        expect(run(script, "--mode=verify", ...base).status).toBe(2);
        await writeFile(manifest, plan.stdout);
        expect(await readdir(join(root, ".a2"))).toEqual([]);
        const args = [...base, "--expected-binding=" + JSON.parse(verify.stdout).binding,
            "--confirm-user-id=6", "--backup-reference=test", "--confirm-restored-backup", "--confirm-maintenance-window"];
        const apply = [script, "--mode=apply", ...args];
        expect(run(...apply.map(a => a.replace(/user-id=6$/, "user-id=8"))).stderr).toContain("NOT_ELIGIBLE");
        await db.user.update({ where: { id: 7 }, data: { status: "deleted" } });
        expect(run(...apply).stderr).toContain("STALE_PLAN");
        await db.user.update({ where: { id: 7 }, data: { status: "active" } });
        env.STORAGE_REPAIR_APP_UID = String(uid + 1);
        expect(run(...apply).stderr).toContain("RUNTIME_UID_MISMATCH");
        env.STORAGE_REPAIR_APP_UID = String(uid);
        await db.project.update({ where: { id: 15 }, data: { deletedAt: new Date() } });
        expect(run(...apply).stderr).toContain("STALE_PLAN");
        await db.project.update({ where: { id: 15 }, data: { deletedAt: null } });
        const collision = join(root, "collision.cjs");
        await writeFile(collision, `
            const crypto = require("node:crypto"), uuid = crypto.randomUUID;
            let first = true;
            crypto.randomUUID = () => {
                if (!first) return uuid();
                first = false;
                return "${reserved}";
            };
            require("node:module").syncBuiltinESMExports();
        `);
        expect(run("--require", collision, ...apply).stderr).toContain("DESTINATION_CONFLICT");
        expect(run(...apply.map(a => a.startsWith("--expected-binding=") ?
            "--expected-binding=" + "0".repeat(64) : a)).stderr).toContain("WRONG_TARGET");
        await db.user.update({ where: { id: 6 }, data: { storageUsedBytes: 1 } });
        expect(JSON.parse(run(script, "--mode=verify", ...base).stdout).binding).toBe(JSON.parse(verify.stdout).binding);
        await db.user.update({ where: { id: 6 }, data: { storageUsedBytes: 30810 } });
        await db.attachmentFile.update({ where: { id: 1 }, data: { userFileId: 16 } });
        expect(run(...apply).stderr).toContain("STALE_PLAN");
        await db.attachmentFile.update({ where: { id: 1 }, data: { userFileId: 17 } });
        expect(await readdir(join(root, ".a2"))).toEqual([]);
        const kill = join(root, "kill.cjs");
        await writeFile(kill, `
            const fs = require("node:fs/promises"), link = fs.link;
            fs.link = async (a,b) => {
                await link(a,b);
                if (b.endsWith(".json")) process.kill(process.pid, "SIGKILL");
            };
            require("node:module").syncBuiltinESMExports();
        `);
        expect(run("--require", kill, ...apply).signal).toBe("SIGKILL");
        const [name] = await readdir(join(root, ".a2")).then(files => files.filter(f => f.endsWith(".json")));
        const id = name.slice(0, -5);
        const resume = [script, "--mode=resume", "--operation-id=" + id, ...args];
        const status = [script, "--mode=status", "--policy=FILE_INTEGRITY_V1", "--user-id=6", "--operation-id=" + id];
        expect(JSON.parse(run(...status).stdout)).toMatchObject({ recordedPhase: "PREPARED", readability: "NOT_CHECKED" });
        expect(run(script, "--mode=verify", ...base).status).toBe(0);
        env.STORAGE_REPAIR_APP_UID = String(uid + 1);
        expect(run(...resume).stderr).toContain("RUNTIME_UID_MISMATCH");
        env.STORAGE_REPAIR_APP_UID = String(uid);
        expect((await stat(join(root, ".a2", name))).nlink).toBe(2);
        expect(await readdir(join(root, "attachments"))).toHaveLength(2);
        expect(await db.userFile.count({ where: { fileSize: 0 } })).toBe(78);
        expect(await db.auditLog.count({ where: { requestId: id } })).toBe(0);
        await writeFile(kill, `
            const fs = require("node:fs/promises"), link = fs.link;
            fs.link = async (a,b) => {
                await link(a,b);
                if (a.endsWith(".stage")) process.kill(process.pid, "SIGKILL");
            };
            require("node:module").syncBuiltinESMExports();
        `);
        const killed = run("--require", kill, ...resume);
        expect(killed.signal, killed.stdout + killed.stderr).toBe("SIGKILL");
        expect((await stat(join(root, ".a2", name))).nlink).toBe(1);
        expect(run(...apply).stderr).toContain("UNRESOLVED_OPERATION");
        expect(run(...status).stdout).toContain("NOT_OBSERVED");
        // A session lock timeout cannot authorize a retry or a second publication.
        const timeout = join(root, "timeout.cjs");
        await writeFile(timeout, `
            const client = require(require.resolve("@prisma/client", { paths: [process.cwd()] }));
            const Original = client.PrismaClient;
            client.PrismaClient = class extends Original {
                constructor(options) {
                    super(options);
                    const transaction = this.$transaction.bind(this);
                    this.$transaction = (fn, opts) => transaction(async tx => {
                        await tx.$executeRaw\`SET SESSION innodb_lock_wait_timeout=1\`;
                        try { return await fn(tx); } catch(e) {
                            if (e.meta?.code === "1205") console.error("lock timeout");
                            throw e;
                        }
                    },opts);
                }
            };
        `);
        await db.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM UserFile WHERE id=15 FOR UPDATE`;
            const timed = run("--require", timeout, ...resume);
            expect(timed.stderr, timed.stdout).toContain("lock timeout");
            expect(timed.status).toBe(3);
        }, { timeout: 15000 });
        // The child has published and revalidated, but has not entered its
        // business transaction. Exercise competing commits on a separate session.
        const barrier = join(root, "barrier.cjs");
        await writeFile(barrier, `
            const fs = require("node:fs/promises"), rename = fs.rename;
            fs.rename = async (a,b) => {
                await rename(a,b);
                if (JSON.parse(await fs.readFile(b)).data.phase === "DB_COMMITTING") {
                    process.send("ready");
                    await new Promise(resolve => process.once("message",resolve));
                    process.disconnect();
                }
            };
            require("node:module").syncBuiltinESMExports();
        `);
        const race = async (mutate: () => Promise<unknown>, restore: () => Promise<unknown>) => {
            const child = fork(script, resume.slice(1), { env, execArgv: ["--require", barrier], silent: true });
            try {
                const exited = once(child, "exit");
                const ready = await Promise.race([once(child, "message"), exited]);
                expect(ready[0]).toBe("ready");
                expect(run(...apply).stderr).toContain("BUSY");
                await mutate();
                child.send("continue");
                expect((await exited)[0]).toBe(3);
                expect(await db.auditLog.count({ where: { requestId: id } })).toBe(0);
            } finally {
                if (child.exitCode === null) child.kill("SIGKILL");
                await restore();
            }
        };
        const user = { id: 6 }, project = { id: 15 };
        await race(() => db.user.update({ where: user, data: { deletedAt: new Date() } }),
            () => db.user.update({ where: user, data: { deletedAt: null } }));
        await race(() => db.project.update({ where: project, data: { userId: 7 } }),
            () => db.project.update({ where: project, data: { userId: 6 } }));
        for (const deletionStatus of ["deleting", "deleted"]) {
            await race(() => db.userFile.update({ where: project, data: { deletionStatus } }),
                () => db.userFile.update({ where: project, data: { deletionStatus: "active" } }));
        }
        await race(() => db.userFile.create({ data: { id: 18, userId: 7, storagePath: paths[0],
            fileExtension: "pdf", originalFileName: "concurrent" } }),
        () => db.userFile.delete({ where: { id: 18 } }));
        const fault = join(root, "fault.cjs");
        await writeFile(fault, `
            const client = require(require.resolve("@prisma/client", { paths: [process.cwd()] }));
            const Original = client.PrismaClient;
            client.PrismaClient = class extends Original {
                constructor(options) {
                    super(options);
                    const fs = require("node:fs");
                    const fail = fs.existsSync(__dirname + "/rollback") && fs.readFileSync(__dirname + "/rollback","utf8");
                    let primaries = 0;
                    const extended = this.$extends({ query: { $allModels: { async $allOperations({model,operation,query,args}) {
                        const result = await query(args);
                        if (model === fail && (operation === "updateMany" || operation === "create") &&
                            (model !== "UserFile" || ++primaries === 2)) {
                            console.error("fault at " + model);
                            throw Error("rollback");
                        }
                        return result;
                    } } } });
                    const transaction = extended.$transaction.bind(extended);
                    this.$transaction = async (...args) => {
                        const result = await transaction(...args);
                        if (result && !global.lost) { global.lost = true; console.error("lost ack"); throw Error("ack"); }
                        return result;
                    };
                }
            };
        `);
        // A shared read would pass a second FOR SHARE. Require a real exclusive barrier.
        await db.$transaction(async tx => {
            await tx.$queryRaw`SELECT id FROM UserFile WHERE id=15 FOR SHARE`;
            const timed = run("--require", timeout, ...resume);
            expect(timed.stderr, timed.stdout).toContain("lock timeout");
            expect(timed.status).toBe(3);
        }, { timeout: 15000 });
        const unchanged = await db.user.findMany({ orderBy: { id: "asc" } });
        for (const model of ["UserFile", "AttachmentFile", "AuditLog"]) {
            await writeFile(join(root, "rollback"), model);
            const rolled = run("--require", fault, ...resume);
            expect(rolled.stderr, rolled.stdout).toContain("fault at " + model);
            expect(rolled.stdout).toContain("NOT_COMMITTED");
            expect(await db.userFile.count({ where: { fileSize: 0 } })).toBe(78);
            expect(await db.attachmentFile.count({ where: { filePath: { in: paths } } })).toBe(2);
            expect((await db.user.findUniqueOrThrow({ where: { id: 6 } })).storageUsedBytes).toBe(BigInt(30810));
        }
        await rm(join(root, "rollback"));
        const repaired = run("--require", fault, ...resume);
        expect(repaired.stderr, repaired.stdout).toContain("lost ack");
        expect(repaired.stdout, repaired.stderr).toContain('"result":"VERIFIED"');
        expect(run(...resume).stdout).toContain("ALREADY_APPLIED");
        expect(run(...status).stdout).toContain("PRESENT");
        expect(await db.user.findMany({ orderBy: { id: "asc" } })).toEqual(unchanged);
        expect(await db.userFile.count()).toBe(79);
        expect(await db.user.findUnique({ where: { id: 8 } })).toEqual(inactive);
        expect(await db.projectReport.findUnique({ where: { id: report.id } })).toEqual(report);
        expect(run(...apply).stderr).toContain("USE_RESUME");
        expect(await db.auditLog.count({ where: { requestId: id } })).toBe(1);
        expect((await db.user.findUniqueOrThrow({ where: { id: 6 } })).storageUsedBytes).toBe(BigInt(30810));
        expect((await db.user.findUniqueOrThrow({ where: { id: 7 } })).storageUsedBytes).toBe(BigInt(0));
        expect(await readdir(join(root, "attachments"))).toHaveLength(4);
        for (const [i, p] of paths.entries()) {
            const current = await stat(join(root, p));
            expect([current.uid, current.mode, current.ino]).toEqual([originals[i].uid, originals[i].mode, originals[i].ino]);
            expect((await readFile(join(root, p))).equals(Buffer.alloc(sizes[i], i + 1))).toBe(true);
        }
        for (const a of await db.attachmentFile.findMany()) {
            const file = join(root, a.filePath.slice(8)), source = join(root, paths[a.id - 1]);
            expect(a.userFileId).toBe(17);
            expect(a).toMatchObject({ fileName: "private.pdf", mimeType: "application/pdf", fileSize: sizes[a.id - 1] });
            const published = await stat(file);
            expect([published.uid, published.mode & 0o7777, published.nlink]).toEqual([uid, 0o600, 1]);
            expect((await stat(file)).ino).not.toBe((await stat(source)).ino);
            expect((await readFile(file)).equals(await readFile(source))).toBe(true);
        }
        expect(await readFile(join(root, "reports/orphan"), "utf8")).toBe("untouched");
        // A later simple account needs a fresh review. Die just after commit,
        // before DB_COMMITTED is persisted, then recover through another process.
        await writeFile(join(root, "documents/simple"), "abc");
        const simpleRow = await db.userFile.create({ data: { userId: 7, storagePath: "documents/simple",
            originalFileName: "synthetic", fileExtension: "pdf" } });
        const next = run("scripts/diagnostics/file-repair-plan.mjs", "--output=manifest",
            "--storage-root=" + root);
        await writeFile(manifest + ".next", next.stdout, { mode: 0o600 });
        const simple = ["--policy=FILE_INTEGRITY_V1", "--user-id=7", "--manifest=" + manifest + ".next",
            "--expected-plan-digest=" + JSON.parse(next.stdout).planDigest];
        const verified = run(script, "--mode=verify", ...simple);
        expect(verified.status, verified.stderr).toBe(0);
        const consent = [...simple, "--expected-binding=" + JSON.parse(verified.stdout).binding,
            "--confirm-user-id=7", "--backup-reference=test", "--confirm-restored-backup", "--confirm-maintenance-window"];
        await writeFile(kill, `
            const fs = require("node:fs/promises"), rename = fs.rename;
            fs.rename = async (a,b) => {
                if (JSON.parse(await fs.readFile(a)).data.phase === "DB_COMMITTED") process.kill(process.pid, "SIGKILL");
                await rename(a,b);
            };
            require("node:module").syncBuiltinESMExports();
        `);
        const interrupted = run("--require", kill, script, "--mode=apply", ...consent);
        expect(interrupted.signal, interrupted.stdout + interrupted.stderr).toBe("SIGKILL");
        const [second] = (await readdir(join(root, ".a2"))).filter(f => f.endsWith(".json") && f !== name);
        const secondId = second.slice(0, -5);
        expect(await db.auditLog.count({ where: { requestId: secondId } })).toBe(1);
        const recover = [script, "--mode=resume", "--operation-id=" + secondId, ...consent];
        await db.user.update({ where: { id: 7 }, data: { storageUsedBytes: 4 } });
        expect(run(...recover).status).toBe(0);
        expect((await db.user.findUniqueOrThrow({ where: { id: 7 } })).storageUsedBytes).toBe(BigInt(4));
        await db.user.update({ where: { id: 7 }, data: { storageUsedBytes: 3 } });
        expect(run(...recover).stdout).toContain("ALREADY_APPLIED");
        expect(await db.auditLog.count({ where: { requestId: secondId } })).toBe(1);

        const preserved = await readFile(join(root, ".a2", second));
        const drift = (command: string[]) => {
            const result = run(...command);
            expect(result.status, result.stderr + result.stdout).toBe(4);
            expect(result.stdout).toContain("COMMITTED_UNVERIFIED");
        };
        expect(run(...resume).stdout).toContain("ALREADY_APPLIED");
        const where = { id: simpleRow.id };
        await db.userFile.update({ where, data: { fileSize: 0 } });
        drift(recover);
        expect((await db.userFile.findUniqueOrThrow({ where })).fileSize).toBe(BigInt(0));
        await db.userFile.update({ where, data: { fileSize: 3 } });
        const simplePath = join(root, "documents/simple");
        await rename(simplePath, simplePath + ".saved");
        drift(recover);
        await writeFile(simplePath, "xyz");
        drift(recover);
        expect(await readFile(simplePath, "utf8")).toBe("xyz");
        expect(await readFile(join(root, ".a2", second))).toEqual(preserved);
        expect(await db.auditLog.count({ where: { requestId: secondId } })).toBe(1);
        const marker = await db.auditLog.findFirstOrThrow({ where: { requestId: id } });
        await db.auditLog.update({ where: { id: marker.id }, data: { action: "different" } });
        expect(run(...resume).stderr).toContain("MARKER_CONFLICT");
        await db.auditLog.update({ where: { id: marker.id }, data: { requestId: null } });
        expect(run(...resume).stderr).toContain("MARKER_MISSING");
        await db.auditLog.update({ where: { id: marker.id }, data: { requestId: id, action: marker.action } });
        const attachment = await db.attachmentFile.findUniqueOrThrow({ where: { id: 1 } });
        const destination = join(root, attachment.filePath.slice(8));
        const attachmentId = { id: attachment.id };
        await db.attachmentFile.update({ where: attachmentId, data: { userFileId: 16 } });
        drift(resume);
        await db.attachmentFile.update({ where: attachmentId, data: { userFileId: 17, filePath: paths[0] } });
        drift(resume);
        await db.attachmentFile.update({ where: attachmentId, data: { filePath: attachment.filePath } });
        const extra = await db.userFile.create({ data: { userId: 6, storagePath: attachment.filePath.slice(8),
            originalFileName: "extra", fileExtension: "pdf", fileSize: attachment.fileSize } });
        drift(resume);
        await db.userFile.update({ where: { id: extra.id }, data: { storagePath: "documents/new", fileSize: 3 } });
        await writeFile(join(root, "documents/new"), "new");
        expect(run(...resume).stdout).toContain("ALREADY_APPLIED");
        await chmod(destination, 0o000);
        const denied = run(...resume);
        expect(denied.status).toBe(4);
        expect(denied.stdout).toContain("COMMITTED_UNVERIFIED");
        expect(await db.auditLog.count({ where: { requestId: id } })).toBe(1);
        await chmod(destination, 0o600);
        await writeFile(destination, Buffer.alloc(attachment.fileSize, 7));
        drift(resume);
        await rename(destination, destination + ".saved");
        drift(resume);
        await rename(destination + ".saved", destination);
        expect(await db.auditLog.count({ where: { requestId: id } })).toBe(1);
        expect(await readdir(join(root, "attachments"))).toHaveLength(4);

        // A separate shared pair loses runtime read permission after commit.
        await db.project.create({ data: { id: 16, userId: 7, name: "access" } });
        await writeFile(join(root, "documents/access"), "copy");
        await db.userFile.create({ data: { userId: 7, projectId: 16, fileSize: 4, storagePath: "documents/access",
            originalFileName: "access", fileExtension: "pdf", attachmentFiles: { create: {
                fileName: "access", filePath: "documents/access", fileSize: 4, mimeType: "application/pdf",
            } } } });
        const last = run("scripts/diagnostics/file-repair-plan.mjs", "--output=manifest",
            "--storage-root=" + root);
        await writeFile(manifest + ".access", last.stdout, { mode: 0o600 });
        const access = ["--policy=FILE_INTEGRITY_V1", "--user-id=7", "--manifest=" + manifest + ".access",
            "--expected-plan-digest=" + JSON.parse(last.stdout).planDigest];
        const review = run(script, "--mode=verify", ...access);
        expect(review.status, review.stderr).toBe(0);
        await writeFile(kill, `
            const fs = require("node:fs/promises"), rename = fs.rename;
            fs.rename = async (a,b) => {
                await rename(a,b);
                const {data} = JSON.parse(await fs.readFile(b));
                if (data.phase === "DB_COMMITTED") {
                    await fs.chmod(__dirname + "/" + data.copies[0].path, 0);
                    console.error("access revoked");
                }
            };
            require("node:module").syncBuiltinESMExports();
        `);
        const blocked = run("--require", kill, script, "--mode=apply", ...access,
            "--expected-binding=" + JSON.parse(review.stdout).binding, "--confirm-user-id=7",
            "--backup-reference=test", "--confirm-restored-backup", "--confirm-maintenance-window");
        expect(blocked.stderr, blocked.stdout).toContain("access revoked");
        expect(blocked.status).toBe(4);
        expect(JSON.parse(blocked.stdout)).toMatchObject({ failure: "COMMITTED_UNVERIFIED", phase: "NEEDS_REVIEW" });
        expect((await db.user.findUniqueOrThrow({ where: { id: 7 } })).storageUsedBytes).toBe(BigInt(3));
        expect(await db.auditLog.count({ where: { requestId: JSON.parse(blocked.stdout).operationId } })).toBe(1);
        expect(await readdir(join(root, "attachments"))).toHaveLength(5);
        expect(await readFile(join(root, "documents/access"), "utf8")).toBe("copy");

    } finally {
        await db.user.deleteMany();
        await db.$disconnect();
        await rm(root, { recursive: true, force: true });
    }
}, 90000);
