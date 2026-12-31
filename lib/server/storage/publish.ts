import type { Prisma } from "@prisma/client";
import { storageWriteFailure } from "./capacity";
import fs from "fs/promises";
import path from "node:path";
import { prisma } from "@/lib/server/db";
import { inspectOwned, removeOwnedFile, type OwnedFile } from "./ownedFile";

async function detachTemporary(source: OwnedFile, target: OwnedFile): Promise<void> {
    for (let attempt = 0; ; attempt++) {
        const temp = await inspectOwned(source);
        const final = await inspectOwned(target);
        if (!temp || !final || temp.nlink !== BigInt(2) || final.nlink !== BigInt(2)) {
            throw Error("STORAGE_LINK_INVALID");
        }
        try {
            await fs.unlink(source.path);
            return;
        } catch (error) {
            // A failed syscall acknowledgement does not prove the name still exists.
            if (!(await inspectOwned(source))) return;
            const code = typeof error === "object" && error && "code" in error ? error.code : null;
            if (attempt >= 1 || (code !== "EBUSY" && code !== "EINTR" && code !== "EAGAIN")) {
                throw Error("STORAGE_TEMP_CLEANUP_FAILED");
            }
        }
    }
}

// All callers generate a fresh UUID basename. Even absent content can have
// published metadata (including interrupted deletions). Never reuse it.
export async function publishFile(
    source: OwnedFile,
    destination: string,
    db: Prisma.TransactionClient = prisma,
): Promise<OwnedFile> {
    const name = path.basename(destination);
    if (!(await fs.lstat(path.dirname(destination))).isDirectory()) throw Error("INVALID_STORAGE_DIRECTORY");
    if (await db.userFile.findFirst({ where: { storagePath: { contains: name } }, select: { id: true } }) ||
        await db.attachmentFile.findFirst({ where: { filePath: { contains: name } }, select: { id: true } })) {
        throw Error("STORAGE_PATH_RESERVED");
    }
    if ((await inspectOwned(source))?.nlink !== BigInt(1)) throw Error("INVALID_STORAGE_SOURCE");
    const target = { ...source, path: destination };
    try {
        await fs.link(source.path, destination);
    } catch (error) {
        // No acknowledged exclusive creation. Never compensate the destination.
        console.error("STORAGE_PUBLICATION_UNCONFIRMED", { operation: "link" });
        storageWriteFailure(error);
    }
    try {
        await detachTemporary(source, target);
        if (await inspectOwned(source) || (await inspectOwned(target))?.nlink !== BigInt(1)) {
            throw Error("STORAGE_PUBLICATION_INVALID");
        }
        return target;
    } catch (error) {
        // The caller still owns the temporary name. Only compensate our link.
        try {
            await inspectOwned(source);
            await removeOwnedFile(target);
        } catch {
            console.error("STORAGE_CLEANUP_UNRESOLVED", { operation: "verifyTemporary" });
        }
        console.error("STORAGE_PUBLICATION_FAILED", { operation: "verifyLink" });
        storageWriteFailure(error);
    }
}
