import type { Prisma } from "@prisma/client";
import fs from "fs/promises";
import path from "node:path";
import { prisma } from "@/lib/server/db";

// All callers generate a fresh UUID basename. Even an absent object may have
// published metadata (including an interrupted deletion). Never reuse it.
export async function publishFile(
    temporary: string,
    destination: string,
    db: Prisma.TransactionClient = prisma,
): Promise<void> {
    const name = path.basename(destination);
    for (const dir of [path.dirname(destination), path.dirname(temporary)]) {
        if (!(await fs.lstat(dir)).isDirectory()) throw new Error("INVALID_STORAGE_DIRECTORY");
    }
    if (await db.userFile.findFirst({ where: { storagePath: { contains: name } }, select: { id: true } }) ||
        await db.attachmentFile.findFirst({ where: { filePath: { contains: name } }, select: { id: true } })) {
        throw new Error("STORAGE_PATH_RESERVED");
    }
    await fs.link(temporary, destination);
    await fs.unlink(temporary).catch(() => console.error("STORAGE_TEMP_CLEANUP_FAILED"));
}
