import fs, { type FileHandle } from "fs/promises";
import path from "node:path";
import { createReadStream, type BigIntStats } from "node:fs";

export interface OwnedFile {
    path: string;
    dev: bigint;
    ino: bigint;
}

export async function inspectOwned(file: OwnedFile): Promise<BigIntStats | null> {
    if (!(await fs.lstat(path.dirname(file.path))).isDirectory()) throw Error("INVALID_STORAGE_DIRECTORY");
    try {
        const stat = await fs.lstat(file.path, { bigint: true });
        if (!stat.isFile() || stat.dev !== file.dev || stat.ino !== file.ino) {
            throw Error("STORAGE_IDENTITY_CHANGED");
        }
        return stat;
    } catch (error) {
        if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

// Best effort only for a resource whose exclusive creation succeeded.
export async function removeOwnedFile(file: OwnedFile): Promise<void> {
    try {
        if (await inspectOwned(file)) await fs.unlink(file.path);
    } catch {
        console.error("STORAGE_CLEANUP_UNRESOLVED", { operation: "unlinkOwned" });
    }
}

export async function stageFile(
    temporary: string,
    write: (handle: FileHandle) => Promise<void>,
): Promise<OwnedFile> {
    if (!(await fs.lstat(path.dirname(temporary))).isDirectory()) throw Error("INVALID_STORAGE_DIRECTORY");
    const handle = await fs.open(temporary, "wx");
    let owned: OwnedFile | undefined;
    try {
        try {
            const { dev, ino } = await handle.stat({ bigint: true });
            owned = { path: temporary, dev, ino };
            await write(handle);
        } finally {
            await handle.close();
        }
        return owned;
    } catch (error) {
        if (owned) await removeOwnedFile(owned);
        else console.error("STORAGE_CLEANUP_UNRESOLVED", { operation: "identifyTemporary" });
        throw error;
    }
}

export async function copyToStage(source: string, temporary: string): Promise<OwnedFile> {
    return stageFile(temporary, handle => fs.writeFile(handle, createReadStream(source)));
}
