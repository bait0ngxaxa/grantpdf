import { lstat, unlink } from "fs/promises";
import path from "node:path";
import type { Prisma } from "@prisma/client";
import { getFullPathFromStoragePath, STORAGE_ROOT } from "@/lib/server/storage";
import type { FileForDeletion } from "@/lib/domain/files/types";

import { DeletionBlocked } from "./deletionState";

export function canonicalPath(raw: string): string {
    const relative = raw.replaceAll("\\", "/");
    if (!relative || relative.endsWith("/") || relative.replace(/^storage\//, "").startsWith("/") || relative.includes(":") ||
        relative.includes("\0") || relative.split("/").includes("..")) {
        throw new DeletionBlocked("INVALID_STORAGE_PATH");
    }
    const full = getFullPathFromStoragePath(raw);
    const parts = path.relative(STORAGE_ROOT, full).split(path.sep);
    if (parts.length !== 2 || !["attachments", "documents", "reports"].includes(parts[0]) ||
        !parts[1] || /[. ]$/.test(parts[1])) {
        throw new DeletionBlocked("INVALID_STORAGE_PATH");
    }
    return full;
}

function missing(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export async function inspectPath(full: string, retry: boolean, expected?: bigint): Promise<void> {
    // The trusted storage root may itself be a release symlink (deploy/README.md).
    if (!(await lstat(path.dirname(full))).isDirectory()) throw new DeletionBlocked("INVALID_DIRECTORY");
    try {
        const stat = await lstat(full, { bigint: true });
        if (!stat.isFile() || BigInt(stat.nlink) !== BigInt(1)) throw new DeletionBlocked("INVALID_STORAGE_FILE");
        if (expected !== undefined && stat.size !== expected) throw new DeletionBlocked("FILE_SIZE_MISMATCH");
    } catch (error) {
        if (!missing(error)) throw error;
        if (!retry) throw new DeletionBlocked("MISSING_STORAGE_FILE");
    }
}

// No normalized index exists. Include tombstones and reject incomplete scans.
export async function assertExclusivePaths(
    tx: Prisma.TransactionClient, paths: Set<string>,
): Promise<void> {
    if (!paths.size) return;
    const seen = new Set<string>();
    const names = new Set(Array.from(paths, full => path.basename(full)));
    for (const primary of [true, false]) {
        let cursor = 0;
        for (let page = 0; ; page++) {
            if (page >= 500) throw new DeletionBlocked("REFERENCE_SCAN_LIMIT");
            const pagination = { where: page === 0 ? {} : { id: { gt: cursor } }, orderBy: { id: "asc" as const }, take: 500 };
            const rows = primary
                ? await tx.userFile.findMany({ ...pagination, select: { id: true, storagePath: true } })
                : await tx.attachmentFile.findMany({ ...pagination, select: { id: true, filePath: true } });
            for (const row of rows) {
                cursor = row.id;
                const raw = "storagePath" in row ? row.storagePath : row.filePath;
                // Invalid, unrelated historical paths must not starve other candidates.
                const resolved = path.resolve(STORAGE_ROOT, raw.replaceAll("\\", "/").replace(/^storage\//, ""));
                if (!names.has(path.basename(resolved))) continue;
                const full = canonicalPath(raw);
                if (!paths.has(full)) continue;
                if (seen.has(full)) throw new DeletionBlocked("FILE_SHARED_REFERENCE");
                seen.add(full);
            }
            if (rows.length < pagination.take) break;
        }
    }
    if (seen.size !== paths.size) throw new DeletionBlocked("INCOMPLETE_REFERENCES");
}

export async function removeStoredFilePaths(
    document: Pick<FileForDeletion, "storagePath" | "attachmentFiles">,
): Promise<void> {
    const paths = [document.storagePath, ...(document.attachmentFiles ?? []).map(a => a.filePath)]
        .map(canonicalPath);
    for (const full of paths) await inspectPath(full, true);
    for (const full of paths) {
        try {
            await unlink(full);
        } catch (error) {
            if (!missing(error)) throw error;
        }
    }
}
