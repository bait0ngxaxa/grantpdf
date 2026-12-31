// @vitest-environment node
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkCapacity } from "@/lib/server/storage/capacity";
import { copyToStage, removeOwnedFile, stageFile } from "@/lib/server/storage/ownedFile";

let root: string;
const full = { status: 507, code: "STORAGE_CAPACITY_INSUFFICIENT" };
const unavailable = { status: 503, code: "STORAGE_CAPACITY_UNAVAILABLE" };
beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "grant-capacity-"));
    vi.stubEnv("STORAGE_MIN_FREE_BYTES", "10");
});
afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
});

async function observe(blocks: bigint, size = BigInt(1)) {
    const stats = await fs.statfs(root, { bigint: true });
    return vi.spyOn(fs, "statfs").mockResolvedValue({ ...stats, bavail: blocks, bsize: size });
}

it.each(["", "0", "-1", "1.5", " 1", "1e9", "0xff", "9007199254740992"])(
    "rejects invalid reserve %s", async reserve => {
        vi.stubEnv("STORAGE_MIN_FREE_BYTES", reserve);
        await expect(checkCapacity(root, 1)).rejects.toMatchObject(unavailable);
    },
);

it("uses available blocks and exact bigint arithmetic on the staging directory", async () => {
    const stat = await observe(BigInt(4), BigInt(4));
    await expect(checkCapacity(root, 6)).resolves.toBeUndefined();
    await expect(checkCapacity(root, 7)).rejects.toMatchObject(full);
    expect(stat).toHaveBeenCalledWith(root, { bigint: true });
    stat.mockRestore();
    await observe(BigInt("9007199254740993"), BigInt(4096));
    await expect(checkCapacity(root, Number.MAX_SAFE_INTEGER)).resolves.toBeUndefined();
});

it("protects the default reserve and rejects unknown sizes before writing", async () => {
    vi.stubEnv("STORAGE_MIN_FREE_BYTES", undefined);
    await observe(BigInt(1073741824));
    const write = vi.fn();
    for (const size of [NaN, -1, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(stageFile(join(root, "new"), size, write)).rejects.toMatchObject(unavailable);
    }
    await expect(stageFile(join(root, "new"), 1, write)).rejects.toMatchObject(full);
    expect(write).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
});

it("fails closed on missing or inaccessible mounts without disclosing details", async () => {
    await expect(checkCapacity(join(root, "missing"), 1)).rejects.toMatchObject(unavailable);
    const stat = vi.spyOn(fs, "statfs");
    for (const code of ["EACCES", "EIO", "ENOSYS"]) {
        stat.mockRejectedValueOnce(Object.assign(Error(root), { code }));
        await expect(checkCapacity(root, 1)).rejects.toMatchObject(unavailable);
    }
});

it("checks each independent copy and allows reads and cleanup on a full disk", async () => {
    const original = join(root, "original");
    await fs.writeFile(original, "abc");
    const stat = await observe(BigInt(13));
    const first = await copyToStage(original, join(root, "first"), 3);
    expect(first.ino).not.toBe((await fs.stat(original, { bigint: true })).ino);
    stat.mockRestore();
    const empty = await observe(BigInt(0));
    await expect(copyToStage(original, join(root, "second"), 3)).rejects.toMatchObject(full);
    await removeOwnedFile(first);
    expect(await fs.readFile(original, "utf8")).toBe("abc");
    expect(empty).toHaveBeenCalledOnce();
    expect(await fs.readdir(root)).toEqual(["original"]);
});

it("cleans short writes and sync failures without reporting them as disk full", async () => {
    const path = join(root, "partial");
    await expect(stageFile(path, 2, h => h.writeFile("x"))).rejects.toThrow("STORAGE_SIZE_MISMATCH");
    await expect(stageFile(path, 1, async h => {
        await h.writeFile("x");
        vi.spyOn(h, "sync").mockRejectedValueOnce(Object.assign(Error(), { code: "EIO" }));
    })).rejects.toMatchObject({ code: "EIO" });
    expect(await fs.readdir(root)).toEqual([]);
});

it.each(["EDQUOT", "ENOSPC"])("isolates a concurrent writer after %s", async code => {
    const stat = await observe(BigInt(12));
    const results = await Promise.allSettled([
        stageFile(join(root, "ok"), 2, h => h.writeFile("ok")),
        stageFile(join(root, "partial"), 2, async h => {
            await h.writeFile("x");
            throw Object.assign(Error(root), { code });
        }),
    ]);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "rejected", reason: full }]);
    expect(await fs.readdir(root)).toEqual(["ok"]);
});
