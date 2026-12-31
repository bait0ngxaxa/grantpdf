// @vitest-environment node
import { stageFile, removeOwnedFile, type OwnedFile } from "@/lib/server/storage/ownedFile";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { publishFile } from "@/lib/server/storage/publish";
import { saveDocumentToStorage } from "@/lib/document/storage";
import { copyAttachmentFiles } from "@/lib/document/attachmentStorage";
import { inspectPath, removeStoredFilePaths } from "@/lib/services/fileService/deletionStorage";

vi.mock("@/lib/server/storage", () => ({
    get STORAGE_ROOT() { return root; },
    ensureStorageDir: async (dir: string) => fs.mkdir(join(root, dir), { recursive: true }),
    getStoragePath: (dir: string, name: string) => join(root, dir, name),
    getRelativeStoragePath: (dir: string, name: string) => dir + "/" + name,
    getFullPathFromStoragePath: (name: string) => join(root, name),
}));
vi.mock("@/lib/document/fixThaiwordUtils", () => ({ generateUniqueFilename: (name: string) => name }));
const transaction = vi.hoisted(() => vi.fn(async (run: () => Promise<void>) => run()));
vi.mock("@/lib/server/db", () => ({
    prisma: { $transaction: transaction, userFile: { findFirst: vi.fn() }, attachmentFile: { findFirst: vi.fn() } },
}));

let source: OwnedFile;
let root: string, temp: string, final: string;
const unlink = fs.unlink;
const io = () => Object.assign(Error("test"), { code: "EIO" });
beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), "grant-publish-"));
    temp = join(root, "stage");
    final = join(root, "final");
    source = await stageFile(temp, 3, handle => handle.writeFile("new"));
});
afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
});

it("never accepts an unresolved second link", async () => {
    const spy = vi.spyOn(fs, "unlink").mockImplementation(async name => {
        if (name === temp) throw io();
        await unlink(name);
    });
    const persist = vi.fn();
    await expect(publishFile(source, final).then(persist)).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
    expect(await fs.readdir(root)).toEqual(["stage"]);
    expect(await fs.readFile(temp, "utf8")).toBe("new");
});

it.each(["normal", "busy", "lost-ack"])("publishes a single verified link on %s", async mode => {
    const capacity = vi.spyOn(fs, "statfs");
    const spy = vi.spyOn(fs, "unlink");
    if (mode === "busy") spy.mockRejectedValueOnce(Object.assign(Error(), { code: "EBUSY" }));
    if (mode === "lost-ack") spy.mockImplementationOnce(async name => { await unlink(name); throw io(); });
    await publishFile(source, final);
    expect(spy).toHaveBeenCalledTimes(mode === "busy" ? 2 : 1);
    expect(await fs.readdir(root)).toEqual(["final"]);
    expect(await fs.readFile(final, "utf8")).toBe("new");
    expect(await fs.lstat(final, { bigint: true })).toMatchObject({
        nlink: BigInt(1), dev: source.dev, ino: source.ino,
    });
    await inspectPath(final, false, BigInt(3));
    expect(capacity).not.toHaveBeenCalled();
});

it("protects a pre-existing temporary file and destination", async () => {
    await fs.writeFile(final, "original");
    await expect(stageFile(temp, 11, async h => h.writeFile("replacement"))).rejects.toMatchObject({ code: "EEXIST" });
    await expect(publishFile(source, final)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(final, "utf8")).toBe("original");
    expect(await fs.readFile(temp, "utf8")).toBe("new");
});

it("cleans partial writes and close failures only on owned handles", async () => {
    for (const phase of ["ENOSPC", "close"]) {
        const result = stageFile(final, 7, async handle => {
            await handle.writeFile("partial");
            if (phase === "ENOSPC") throw Object.assign(Error(phase), { code: phase });
            const close = handle.close.bind(handle);
            vi.spyOn(handle, "close").mockImplementationOnce(async () => { await close(); throw Error(phase); });
        });
        if (phase === "ENOSPC") await expect(result).rejects.toMatchObject({ status: 507, code: "STORAGE_CAPACITY_INSUFFICIENT" });
        else await expect(result).rejects.toThrow(phase);
        expect(await fs.readdir(root)).toEqual(["stage"]);
    }
});

it("preserves a replaced destination during compensation", async () => {
    vi.spyOn(fs, "unlink").mockImplementationOnce(async () => {
        await unlink(final);
        await fs.writeFile(final, "unrelated");
        throw io();
    });
    await expect(publishFile(source, final)).rejects.toThrow();
    expect(await fs.readFile(final, "utf8")).toBe("unrelated");
    expect(await fs.readFile(temp, "utf8")).toBe("new");
});

it("reports unresolved compensation and preserves both links", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(fs, "unlink").mockRejectedValue(io());
    await expect(publishFile(source, final)).rejects.toThrow();
    expect(log).toHaveBeenCalledWith("STORAGE_CLEANUP_UNRESOLVED", { operation: "unlinkOwned" });
    expect((await fs.lstat(final)).nlink).toBe(2);
    expect((await fs.lstat(temp)).ino).toBe((await fs.lstat(final)).ino);
});

it("refuses replaced temporary paths including non-regular files", async () => {
    await fs.rename(temp, final);
    await fs.mkdir(temp);
    await expect(publishFile(source, join(root, "unused"))).rejects.toThrow("STORAGE_IDENTITY_CHANGED");
    await removeOwnedFile(source);
    expect((await fs.lstat(temp)).isDirectory()).toBe(true);
    expect(await fs.readFile(final, "utf8")).toBe("new");
});

it("does not begin persistence on a failed hard link or detach", async () => {
    const persist = vi.fn();
    vi.spyOn(fs, "link").mockRejectedValueOnce(Object.assign(Error(), { code: "EXDEV" }));
    await expect(saveDocumentToStorage(Buffer.from("new"), "x", "pdf", persist)).rejects.toMatchObject({ code: "EXDEV" });
    expect(await fs.readdir(join(root, "tmp"))).toEqual([]);
    vi.spyOn(fs, "unlink").mockImplementation(async p => {
        if (String(p).startsWith(join(root, "tmp"))) throw io();
        await unlink(p);
    });
    await expect(saveDocumentToStorage(Buffer.from("new"), "x", "pdf", persist)).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
    expect(await fs.readdir(join(root, "documents"))).toEqual([]);
    expect(await fs.readdir(join(root, "tmp"))).toHaveLength(1);
});

it("removes only uncommitted documents and publishes deletable files", async () => {
    await expect(saveDocumentToStorage(Buffer.from("new"), "x", "pdf", async () => {
        throw Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await fs.readdir(join(root, "documents"))).toEqual([]);
    const saved = await saveDocumentToStorage(Buffer.from("new"), "x", "pdf", async () => 1);
    const capacity = vi.spyOn(fs, "statfs").mockRejectedValue(io());
    await inspectPath(saved.filePath, false, BigInt(3));
    await removeStoredFilePaths({ storagePath: saved.relativeStoragePath, attachmentFiles: [] });
    expect(capacity).not.toHaveBeenCalled();
    expect(await fs.readdir(join(root, "documents"))).toEqual([]);
    expect(await fs.readdir(join(root, "tmp"))).toEqual([]);
});

it("compensates earlier copies when a later attachment collides", async () => {
    await fs.mkdir(join(root, "attachments"));
    const existing = join(root, "attachments", "b.pdf");
    await fs.writeFile(existing, "other");
    await expect(copyAttachmentFiles(["a.pdf", "b.pdf"].map(originalFileName => ({
        originalFileName, storagePath: "stage", fileExtension: "pdf", fileSize: 3, mimeType: "application/pdf",
    })))).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readdir(join(root, "attachments"))).toEqual(["b.pdf"]);
    expect(await fs.readFile(existing, "utf8")).toBe("other");
    expect(await fs.readdir(join(root, "tmp"))).toEqual([]);
    expect(await fs.readFile(temp, "utf8")).toBe("new");
});

it("keeps the actual published inode when commit acknowledgement is lost", async () => {
    transaction.mockImplementationOnce(async run => {
        await run();
        throw io();
    });
    await expect(saveDocumentToStorage(Buffer.from("keep"), "saved", "pdf", async () => 1))
        .rejects.toThrow("STORAGE_COMMIT_OUTCOME_UNKNOWN");
    const published = join(root, "documents", "saved.pdf");
    expect(await fs.readFile(published, "utf8")).toBe("keep");
    expect((await fs.lstat(published)).nlink).toBe(1);
    expect(await fs.readdir(join(root, "tmp"))).toEqual([]);
});

it("does not publish or remove a substituted junction", async () => {
    await unlink(temp);
    const dir = join(root, "other");
    await fs.mkdir(dir);
    await fs.symlink(dir, temp, "junction");
    await expect(publishFile(source, final)).rejects.toThrow("STORAGE_IDENTITY_CHANGED");
    await removeOwnedFile(source);
    expect((await fs.lstat(temp)).isSymbolicLink()).toBe(true);
    await expect(fs.lstat(final)).rejects.toMatchObject({ code: "ENOENT" });
});
