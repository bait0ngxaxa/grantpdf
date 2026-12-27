// @vitest-environment node
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { canonicalPath, inspectPath, removeStoredFilePaths } from "@/lib/services/fileService/deletionStorage";

const root = mkdtempSync(join(tmpdir(), "delete-integrity-"));
vi.mock("@/lib/server/storage", () => ({
    get STORAGE_ROOT() { return root; },
    getFullPathFromStoragePath: (raw: string) => resolve(root, raw.replaceAll("\\", "/").replace(/^storage\//, "")),
}));
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

it.each(["../outside", "/absolute", "storage//outside", "tmp/test", "documents/../reports/f", "C:\\out", "documents/dir/"])(
    "rejects unsupported path %s", raw => expect(() => canonicalPath(raw)).toThrow("INVALID_STORAGE_PATH"),
);

it("normalizes legacy paths without folding case", () => {
    expect(canonicalPath("documents/test")).toBe(canonicalPath("storage\\documents\\.\\test"));
    expect(canonicalPath("documents/test")).not.toBe(canonicalPath("documents/Test"));
});

it("preflights every path and refuses a directory before unlinking the primary", async () => {
    await mkdir(join(root, "documents", "folder"), { recursive: true });
    const primary = join(root, "documents", "primary");
    await writeFile(primary, "keep");
    await expect(removeStoredFilePaths({
        storagePath: "documents/primary",
        attachmentFiles: [{ filePath: "documents/folder", fileSize: 1 }],
    })).rejects.toThrow("INVALID_STORAGE_FILE");
    expect(await readFile(primary, "utf8")).toBe("keep");
    await expect(inspectPath(primary, false, BigInt(0))).rejects.toThrow("FILE_SIZE_MISMATCH");
    await expect(inspectPath(join(root, "documents", "missing"), false)).rejects.toThrow("MISSING_STORAGE_FILE");
});

it("refuses a symlinked parent directory", async () => {
    const dir = join(root, "elsewhere");
    await mkdir(dir);
    await writeFile(join(dir, "keep"), "keep");
    await symlink(dir, join(root, "attachments"), "junction");
    await expect(inspectPath(canonicalPath("attachments/keep"), false)).rejects.toThrow("INVALID_DIRECTORY");
    expect(await readFile(join(dir, "keep"), "utf8")).toBe("keep");
});
