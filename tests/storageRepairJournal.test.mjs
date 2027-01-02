// @vitest-environment node
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exclusive, hash, journal, journalVersion, operations, save, settleJournal } from "../scripts/maintenance/files.mjs";

vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal() }));

// Crash a real writer, including its flock, without adding any hooks to the CLI.
const child = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { exclusive, operations, save, settleJournal } from "./scripts/maintenance/files.mjs";
    const [root, raw, point] = process.argv.slice(1);
    const op = JSON.parse(raw);
    const stop = key => { if (point === key) process.kill(process.pid, "SIGKILL"); };
    const { open, link, unlink } = fs;
    let directories = 0;
    fs.open = async (path, ...args) => {
        const file = await open(path, ...args);
        if (args[0] === "wx") {
            stop("created");
            const write = file.writeFile.bind(file);
            file.writeFile = async data => {
                if (point === "partial") { await write(data.slice(0, 8)); stop("partial"); }
                await write(data);
                stop("written");
            };
            const sync = file.sync.bind(file);
            file.sync = async () => { await sync(); stop("synced"); };
        } else if (path.endsWith("/.a2")) {
            const sync = file.sync.bind(file);
            file.sync = async () => { stop("directory" + ++directories); await sync(); };
        }
        return file;
    };
    fs.link = async (a,b) => { stop("beforeLink"); await link(a,b); stop("linked"); };
    fs.unlink = async path => { stop("beforeCleanup"); await unlink(path); stop("cleaned"); };
    syncBuiltinESMExports();
    await exclusive(root, async () => {
        if (point === "recover") {
            const item = (await operations(root)).find(data => data.id === op.id);
            await settleJournal(root, item);
            await save(root, item, "FILES_PUBLISHED");
        } else {
            stop("before");
            await save(root, op, "PREPARED", true);
        }
    });
`;

function operation() {
    return { id: randomUUID(), appUid: process.getuid(), policy: "FILE_INTEGRITY_V1",
        version: journalVersion, operationPost: hash("fixture"), binding: randomUUID(), copies: [], corrections: [], sources: [] };
}

describe.skipIf(process.platform !== "linux")("PR8 durable private journal", () => {
    let root, previous, op, path, tmp, oldPath, oldBytes;
    beforeEach(async () => {
        root = await fs.mkdtemp(join(tmpdir(), "a2-journal-"));
        await fs.mkdir(journal(root), { mode: 0o700 });
        previous = operation();
        await save(root, previous, "PREPARED", true);
        Object.assign(previous, { committed: true, completed: new Date().toISOString() });
        await save(root, previous, "VERIFIED");
        oldPath = join(journal(root), previous.id + ".json");
        oldBytes = await fs.readFile(oldPath, "utf8");
        op = operation();
        path = join(journal(root), op.id + ".json");
        tmp = path + ".prepared.tmp";
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        await fs.rm(root, { recursive: true, force: true });
    });

    function run(point) {
        return spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--input-type=module",
            "-e", child, root, JSON.stringify(op), point], { encoding: "utf8" });
    }

    const absent = ["before", "created", "partial", "written", "synced", "beforeLink"];
    const paired = ["linked", "directory1", "beforeCleanup"];
    it.each([...absent, ...paired, "cleaned", "directory2"])("SIGKILL at %s", async point => {
        const interrupted = run(point);
        expect(interrupted.signal, interrupted.stderr).toBe("SIGKILL");
        const entries = await fs.readdir(journal(root));
        const items = await operations(root);
        expect(items).toContainEqual(previous);
        expect(await fs.readFile(oldPath, "utf8")).toBe(oldBytes);
        if (absent.includes(point)) {
            expect(items).toHaveLength(1);
            await expect(fs.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
            expect(await fs.readdir(journal(root))).toEqual(entries);
            return;
        }
        expect(items.find(item => item.id === op.id)).toMatchObject({ ...op, phase: "PREPARED" });
        expect((await fs.stat(path)).nlink).toBe(paired.includes(point) ? 2 : 1);
        const recovered = run("recover");
        expect(recovered.status, recovered.stderr).toBe(0);
        expect((await operations(root)).find(item => item.id === op.id).phase).toBe("FILES_PUBLISHED");
        expect((await fs.stat(path)).nlink).toBe(1);
        await expect(fs.stat(tmp)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("preserves collisions, malformed evidence, unknown temporary files and symlink targets", async () => {
        await expect(save(root, { ...op, id: previous.id }, "PREPARED", true)).rejects.toThrow("JOURNAL_COLLISION");
        expect(await fs.readFile(oldPath, "utf8")).toBe(oldBytes);
        await fs.writeFile(tmp, "unknown");
        await expect(save(root, op, "PREPARED", true)).rejects.toThrow("JOURNAL_COLLISION");
        expect(await fs.readFile(tmp, "utf8")).toBe("unknown");
        await fs.symlink(oldPath, path);
        await expect(operations(root)).rejects.toThrow("INVALID_JOURNAL");
        await fs.unlink(path);
        await fs.writeFile(path, "{", { mode: 0o600 });
        await expect(operations(root)).rejects.toThrow("INVALID_JOURNAL");
        await expect(save(root, op, "COPYING")).rejects.toThrow("INVALID_JOURNAL");
        expect(await fs.readFile(path, "utf8")).toBe("{");
        expect(await fs.readFile(oldPath, "utf8")).toBe(oldBytes);
    });

    it.each(["link", "third", "seal", "owner", "uid", "mode", "version", "missingPost", "id", "phase"])(
        "does not accept or clean a conflicting %s", async fault => {
            expect(run("linked").signal).toBe("SIGKILL");
            const record = JSON.parse(await fs.readFile(path, "utf8"));
            if (fault === "link") await fs.rename(tmp, tmp + ".other.tmp");
            if (fault === "third") await fs.link(path, tmp + ".extra.tmp");
            if (fault === "owner") vi.spyOn(process, "getuid").mockReturnValue(op.appUid + 1);
            if (fault === "uid") record.data.appUid++;
            if (fault === "mode") await fs.chmod(path, 0o644);
            if (fault === "missingPost") delete record.data.operationPost;
            if (fault === "version") record.data.version--;
            if (fault === "id") record.data.id = randomUUID();
            if (fault === "phase") record.data.phase = "COPYING";
            record.seal = fault === "seal" ? "broken" : hash(record.data);
            await fs.writeFile(path, JSON.stringify(record));
            const names = await fs.readdir(journal(root));
            await expect(operations(root)).rejects.toThrow();
            await expect(settleJournal(root, record.data.id === op.id ? record.data : op)).rejects.toThrow();
            expect(await fs.readdir(journal(root))).toEqual(names);
        });

    it.each(["EACCES", "ENOSPC", "fileSync", "link", "directorySync", "unlink", "rename", "serialization"])(
        "never advances in-memory phase after failed %s", async fault => {
            const updating = fault === "rename" || fault === "directorySync";
            if (updating) await save(root, op, "PREPARED", true);
            const prior = { phase: op.phase, updated: op.updated };
            const open = fs.open;
            vi.spyOn(fs, "open").mockImplementation(async (name, ...args) => {
                if (fault === "EACCES") throw Error("EACCES");
                const file = await open(name, ...args);
                if (fault === "ENOSPC") vi.spyOn(file, "writeFile").mockRejectedValue(Error("ENOSPC"));
                if ((fault === "fileSync" && args[0] === "wx") || (fault === "directorySync" && name === journal(root)))
                    vi.spyOn(file, "sync").mockRejectedValue(Error("EIO"));
                return file;
            });
            if (["link", "unlink", "rename"].includes(fault)) vi.spyOn(fs, fault).mockRejectedValue(Error("EIO"));
            if (fault === "serialization") op.circular = op;
            if (updating) Object.assign(op, { committed: true, completed: new Date().toISOString() });
            await expect(save(root, op, updating ? "VERIFIED" : "PREPARED", !updating)).rejects.toThrow("JOURNAL_SAVE_FAILED");
            expect({ phase: op.phase, updated: op.updated }).toEqual(prior);
            vi.restoreAllMocks();
            const found = (await operations(root)).find(item => item.id === op.id);
            if (fault === "directorySync") expect(found.phase).toBe("VERIFIED"); // rename landed, fsync unconfirmed
            else if (fault === "rename" || fault === "unlink") expect(found.phase).toBe("PREPARED");
            else expect(found).toBeUndefined();
        });

    it("holds the same flock across publication", async () => {
        await exclusive(root, async () => {
            const other = run("before");
            expect(other.stderr).toContain("BUSY");
        });
        expect(await operations(root)).toEqual([previous]);
    });
});
