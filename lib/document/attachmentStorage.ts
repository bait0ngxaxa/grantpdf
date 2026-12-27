import { publishFile } from "@/lib/server/storage/publish";
import { constants } from "node:fs";
import fs from "fs/promises";
import {
    ensureStorageDir,
    getFullPathFromStoragePath,
    getRelativeStoragePath,
    getStoragePath,
} from "@/lib/server/storage";
import { generateUniqueFilename } from "./fixThaiwordUtils";

export interface AttachmentStorageSource {
    originalFileName: string;
    storagePath: string;
    fileExtension: string;
    fileSize: number;
    mimeType: string;
}

export interface CopiedAttachmentFiles {
    files: AttachmentStorageSource[];
    paths: string[];
}

export async function copyAttachmentFiles(
    files: AttachmentStorageSource[],
): Promise<CopiedAttachmentFiles> {
    if (files.length === 0) {
        return { files: [], paths: [] };
    }

    await ensureStorageDir("tmp");
    await ensureStorageDir("attachments");
    const copiedFiles: AttachmentStorageSource[] = [];
    const copiedPaths: string[] = [];
    const temporaryPaths: string[] = [];

    try {
        for (const file of files) {
            const fileName = generateUniqueFilename(file.originalFileName);
            const temporaryFileName = `tmp_${fileName}`;
            const temporaryFilePath = getStoragePath(
                "tmp",
                temporaryFileName,
            );
            const temporaryRelativePath = getRelativeStoragePath(
                "tmp",
                temporaryFileName,
            );
            const destinationPath = getStoragePath("attachments", fileName);
            const relativePath = getRelativeStoragePath("attachments", fileName);

            await fs.copyFile(
                getFullPathFromStoragePath(file.storagePath),
                temporaryFilePath,
                constants.COPYFILE_EXCL,
            );
            temporaryPaths.push(temporaryRelativePath);
            await publishFile(temporaryFilePath, destinationPath);
            temporaryPaths.pop();
            copiedPaths.push(relativePath);
            copiedFiles.push({ ...file, storagePath: relativePath });
        }

        return { files: copiedFiles, paths: copiedPaths };
    } catch (error: unknown) {
        await removeCopiedAttachmentFiles([...copiedPaths, ...temporaryPaths]);
        throw error;
    }
}

export async function removeCopiedAttachmentFiles(
    paths: string[],
): Promise<void> {
    await Promise.all(
        paths.map(async (storagePath) => {
            await fs
                .unlink(getFullPathFromStoragePath(storagePath))
                .catch(() => console.error("ATTACHMENT_CLEANUP_FAILED"));
        }),
    );
}
