// @vitest-environment node
import { constants } from "node:fs";
import { join } from "node:path";
import { mkdtemp, mkdir, symlink, writeFile, readFile, link, rm, readdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { it, expect, beforeEach, afterEach, describe, vi } from "vitest";
import * as disk from "node:fs/promises";
import { metadata, digest } from "../scripts/diagnostics/storage.mjs";
import { directories, publish, operations, save, exclusive, verifyCopy, privateJson,
    journalVersion, runtimeUid } from "../scripts/maintenance/files.mjs";
import { execute } from "../scripts/maintenance/file-repair.mjs";

vi.mock("node:fs/promises", async importOriginal => ({ ...await importOriginal() }));

describe.skipIf(process.platform !== "linux")("Linux publication", () => {
    let root, src, dest, op, copy;
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "a2-files-"));
        for (const folder of [".a2", "documents", "attachments", "reports"])
            await mkdir(join(root, folder), { mode: 0o700 });
        const path = "documents/legacy";
        src = join(root, path);
        await writeFile(src, "original");
        const stat = await metadata(root, path);
        const token = randomUUID();
        const expected = { sha: digest("original"), size: "8" };
        copy = { token, source: path, path: "attachments/repair_" + token, ...expected };
        dest = join(root, copy.path);
        op = { id: randomUUID(), version: journalVersion, operationPost: digest("fixture"), policy: "FILE_INTEGRITY_V1",
            corrections: [], appUid: process.getuid(), root: await directories(root), copies: [copy], sources: [{ ...expected, path,
            identity: stat.identity, ctime: String(stat.ctimeNs), mtime: String(stat.mtimeNs) }] };
        await save(root, op, "PREPARED", true);
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
    });

    it("checks the staging reserve plus remaining copies and skips published bytes", async () => {
        vi.stubEnv("STORAGE_MIN_FREE_BYTES", "10");
        const space = vi.spyOn(disk, "statfs").mockResolvedValue({ bavail: 18n, bsize: 1n });
        const other = { size: "1" };
        op.copies.push(other);
        await expect(publish(root, op, copy)).rejects.toThrow("INSUFFICIENT_SPACE");
        expect(space).toHaveBeenCalledWith(join(root, ".a2"), { bigint: true });
        other.published = true;
        await publish(root, op, copy);
        expect(await readFile(dest, "utf8")).toBe("original");
    });

    it("rejects a replaced storage directory before allocating", async () => {
        await disk.rename(join(root, "attachments"), join(root, "previous"));
        await mkdir(join(root, "attachments"), { mode: 0o700 });
        await expect(publish(root, op, copy)).rejects.toThrow("WRONG_TARGET");
        expect(await readdir(join(root, "attachments"))).toEqual([]);
    });

    it("refuses a second writer and releases the lock", async () => {
        await exclusive(root, async () => {
            await expect(exclusive(root, () => true)).rejects.toThrow("BUSY");
        });
        expect(await exclusive(root, () => true)).toBe(true);
    });

    it("requires canonical non-root runtime credentials before handling a write", async () => {
        const uid = String(process.getuid());
        expect(runtimeUid(uid)).toBe(Number(uid));
        for (const invalid of ["0", "-1", "001", "1.5", " 1", "1e2", "+1", "4294967295", "4294967296"])
            expect(() => runtimeUid(invalid)).toThrow("INVALID_APP_UID");
        const before = await readdir(join(root, ".a2"));
        for (const mode of ["apply", "resume"]) {
            const args = ["--mode=" + mode, "--policy=FILE_INTEGRITY_V1", "--user-id=6", "--confirm-user-id=6",
                "--manifest=/private/test", "--expected-plan-digest=" + "a".repeat(64),
                "--expected-binding=" + "b".repeat(64), "--backup-reference=test", "--confirm-restored-backup",
                "--confirm-maintenance-window"];
            if (mode === "resume") args.push("--operation-id=" + op.id);
            const env = { STORAGE_REPAIR_ROOT: root, STORAGE_REPAIR_APP_UID: uid };
            await expect(execute(args, {})).rejects.toThrow("APP_UID_REQUIRED");
            for (const [real, effective, code] of [[0, 0, "ROOT_REPAIR_FORBIDDEN"],
                [Number(uid), 0, "ROOT_REPAIR_FORBIDDEN"], [0, Number(uid), "ROOT_REPAIR_FORBIDDEN"],
                [Number(uid), Number(uid) + 1, "RUNTIME_UID_MISMATCH"]]) {
                vi.spyOn(process, "getuid").mockReturnValue(real);
                vi.spyOn(process, "geteuid").mockReturnValue(effective);
                await expect(execute(args, env)).rejects.toThrow(code);
                vi.restoreAllMocks();
            }
        }
        expect(await readdir(join(root, ".a2"))).toEqual(before);
        expect(await readdir(join(root, "attachments"))).toEqual([]);
    });

    it("checks the actual destination owner, mode and traversal privileges", async () => {
        const original = await disk.stat(src);
        await publish(root, op, copy);
        const current = await disk.stat(dest);
        expect([current.uid, current.mode & 0o7777, current.nlink]).toEqual([op.appUid, 0o600, 1]);
        expect(await readFile(dest, "utf8")).toBe("original");
        expect((await disk.stat(src)).mode).toBe(original.mode);
        await expect(verifyCopy(root, copy, op.appUid + 1, false)).rejects.toThrow("UNSAFE_PUBLISHED_FILE_OWNER");
        await disk.chmod(join(root, "attachments"), 0o600);
        try { await expect(verifyCopy(root, copy, op.appUid, true)).rejects.toThrow(); }
        finally { await disk.chmod(join(root, "attachments"), 0o700); }
        await disk.chmod(dest, 0o644);
        await expect(verifyCopy(root, copy, op.appUid, false)).rejects.toThrow("UNSAFE_PUBLISHED_FILE_MODE");
        await expect(publish(root, op, copy)).rejects.toThrow("UNSAFE_PUBLISHED_FILE_MODE");
    });

    it("refuses broad or hard-linked private input", async () => {
        const input = join(root, "manifest");
        await writeFile(input, "{}");
        await disk.chmod(input, 0o644);
        await expect(privateJson(input)).rejects.toThrow("INVALID_PRIVATE_FILE");
        await disk.chmod(input, 0o600);
        await link(input, input + ".prepared.tmp");
        await expect(privateJson(input)).rejects.toThrow("INVALID_PRIVATE_FILE");
    });

    it("fails closed on corrupt journals and unsafe roots", async () => {
        await writeFile(join(root, ".a2", op.id + ".json"), "{");
        await expect(operations(root)).rejects.toThrow();
        await symlink(root, join(root, "alias"));
        await expect(directories(join(root, "alias"))).rejects.toThrow();
    });

    it.each(["missing", "symlink", "hardlink", "replacement", "content", "collision", "partial", "checksum"])(
        "preserves conflicting evidence for %s", async kind => {
            if (["missing", "symlink", "replacement"].includes(kind)) await rm(src);
            if (kind === "symlink") await symlink(dest, src);
            if (kind === "replacement") await writeFile(src, "original");
            if (kind === "content") await writeFile(src, "mutated!");
            if (kind === "hardlink") await link(src, dest);
            if (kind === "collision") await writeFile(dest, "other");
            if (kind === "partial") await writeFile(join(root, ".a2", copy.token + ".stage"), "unowned");
            if (kind === "checksum") copy.sha = digest("wrong");
            await expect(publish(root, op, copy)).rejects.toThrow();
            if (kind === "collision") expect(await readFile(dest, "utf8")).toBe("other");
            if (kind === "partial") expect(await readdir(join(root, ".a2"))).toContain(copy.token + ".stage");
        });

    it.each(["partial", "complete", "sparse"])("reserves the entire payload for a %s stage", async kind => {
        const path = join(root, ".a2", copy.token + ".stage");
        const stage = await open(path, "wx", 0o600);
        if (kind === "sparse") await stage.truncate(8);
        else await stage.writeFile(kind === "partial" ? "orig" : "original");
        const stat = await stage.stat({ bigint: true });
        await stage.close();
        copy.identity = stat.dev + "-" + stat.ino;
        await save(root, op, "COPYING");
        const before = await readFile(path);
        vi.stubEnv("STORAGE_MIN_FREE_BYTES", "10");
        const space = vi.spyOn(disk, "statfs").mockResolvedValue({ bavail: 17n, bsize: 1n });
        await expect(publish(root, op, copy)).rejects.toThrow("INSUFFICIENT_SPACE");
        expect(await readFile(path)).toEqual(before);
        const [saved] = await operations(root);
        expect(saved.phase).toBe("COPYING");
        space.mockResolvedValue({ bavail: 18n, bsize: 1n });
        await publish(root, saved, saved.copies[0]);
        expect(await readFile(dest, "utf8")).toBe("original");
    });

    it.each(["replaced", "linked", "oversized"])("preserves an unsafe %s stage", async fault => {
        const path = join(root, ".a2", copy.token + ".stage");
        await writeFile(path, fault === "oversized" ? "oversized" : "orig", { mode: 0o600 });
        const s = await disk.stat(path, { bigint: true });
        copy.identity = s.dev + "-" + s.ino;
        if (fault === "linked") await link(path, path + ".other");
        if (fault === "replaced") {
            await disk.rename(path, path + ".other");
            await writeFile(path, "new", { mode: 0o600 });
        }
        const before = await readFile(path);
        await expect(publish(root, op, copy)).rejects.toThrow("STAGE_CONFLICT");
        expect(await readFile(path)).toEqual(before);
    });

    it("resumes a partial owned stage and never republishes", async () => {
        const stage = await open(join(root, ".a2", copy.token + ".stage"), constants.O_CREAT | constants.O_EXCL |
            constants.O_WRONLY, 0o600);
        await stage.writeFile("orig");
        const s = await stage.stat({ bigint: true });
        await stage.close();
        copy.identity = s.dev + "-" + s.ino;
        await publish(root, op, copy);
        await publish(root, op, copy);
        expect(await readFile(dest, "utf8")).toBe("original");
        expect(await readFile(src, "utf8")).toBe("original");
        expect(await readdir(join(root, "attachments"))).toHaveLength(1);
    });

    it.each(["full", "statfs", "invalid", "EXDEV", "ENOSPC", "EDQUOT", "denied", "publish", "cleanup", "sync", "changed"])(
        "stops without damaging the original on %s", async fault => {
            const original = disk.open;
            if (fault === "invalid") vi.stubEnv("STORAGE_MIN_FREE_BYTES", "0");
            if (fault === "statfs") vi.spyOn(disk, "statfs").mockRejectedValue(Error("EIO"));
            if (fault === "EXDEV") vi.spyOn(disk, "link").mockRejectedValue(Error("EXDEV"));
            if (fault === "full") vi.spyOn(disk, "statfs").mockResolvedValue({ bavail: 0n, bsize: 4096n });
            if (fault === "publish") vi.spyOn(disk, "link").mockRejectedValue(Error("EIO"));
            if (fault === "cleanup") vi.spyOn(disk, "unlink").mockRejectedValue(Error("EIO"));
            vi.spyOn(disk, "open").mockImplementation(async (path, ...args) => {
                if (path === src && fault === "denied") throw Error("EACCES");
                const handle = await original(path, ...args);
                if (path.endsWith(".stage")) {
                    if (["ENOSPC", "EDQUOT"].includes(fault))
                        vi.spyOn(handle, "writeFile").mockRejectedValue(Object.assign(Error(), { code: fault }));
                    if (fault === "sync") vi.spyOn(handle, "sync").mockRejectedValue(Error("EIO"));
                    if (fault === "changed") await writeFile(src, "external");
                }
                return handle;
            });
            await expect(publish(root, op, copy)).rejects.toThrow();
            expect(await readFile(src, "utf8")).toBe(fault === "changed" ? "external" : "original");
            if (fault === "cleanup") {
                expect(await readFile(dest, "utf8")).toBe("original");
                vi.restoreAllMocks();
                await publish(root, op, copy);
                expect((await disk.stat(dest)).nlink).toBe(1);
            } else expect(await readdir(join(root, "attachments"))).toEqual([]);
        });
});
