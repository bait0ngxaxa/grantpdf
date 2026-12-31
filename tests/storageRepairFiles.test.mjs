// @vitest-environment node
import { constants } from "node:fs";
import { join } from "node:path";
import { mkdtemp, mkdir, symlink, writeFile, readFile, link, rm, readdir, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { it, expect, beforeEach, afterEach, describe, vi } from "vitest";
import * as disk from "node:fs/promises";
import { metadata, digest } from "../scripts/diagnostics/storage.mjs";
import { directories, publish, operations, save, exclusive } from "../scripts/maintenance/files.mjs";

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
        op = { id: randomUUID(), version: 1, root: await directories(root), copies: [copy], sources: [{ ...expected, path,
            identity: stat.identity, ctime: String(stat.ctimeNs), mtime: String(stat.mtimeNs) }] };
        await save(root, op, "PREPARED", true);
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
    });

    it("refuses a second writer and releases the lock", async () => {
        await exclusive(root, async () => {
            await expect(exclusive(root, () => true)).rejects.toThrow("BUSY");
        });
        expect(await exclusive(root, () => true)).toBe(true);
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

    it.each(["full", "denied", "publish", "cleanup", "sync", "changed"])(
        "stops without damaging the original on %s", async fault => {
            const original = disk.open;
            if (fault === "full") vi.spyOn(disk, "statfs").mockResolvedValue({ bavail: 0n, bsize: 4096n });
            if (fault === "publish") vi.spyOn(disk, "link").mockRejectedValue(Error("EIO"));
            if (fault === "cleanup") vi.spyOn(disk, "unlink").mockRejectedValue(Error("EIO"));
            vi.spyOn(disk, "open").mockImplementation(async (path, ...args) => {
                if (path === src && fault === "denied") throw Error("EACCES");
                const handle = await original(path, ...args);
                if (path.endsWith(".stage")) {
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
