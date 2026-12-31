import { removeOwnedFile, copyToStage, type OwnedFile } from "@/lib/server/storage/ownedFile";
import { publishFile } from "@/lib/server/storage/publish";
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
    paths: OwnedFile[];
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
    const copiedPaths: OwnedFile[] = [];

    try {
        for (const file of files) {
            const fileName = generateUniqueFilename(file.originalFileName);
            const temporaryFileName = `tmp_${fileName}`;
            const temporaryFilePath = getStoragePath(
                "tmp",
                temporaryFileName,
            );
            const destinationPath = getStoragePath("attachments", fileName);
            const relativePath = getRelativeStoragePath("attachments", fileName);

            const staged = await copyToStage(getFullPathFromStoragePath(file.storagePath), temporaryFilePath, file.fileSize);
            try {
                copiedPaths.push(await publishFile(staged, destinationPath));
            } catch (error) {
                await removeOwnedFile(staged);
                throw error;
            }
            copiedFiles.push({ ...file, storagePath: relativePath });
        }

        return { files: copiedFiles, paths: copiedPaths };
    } catch (error: unknown) {
        await removeCopiedAttachmentFiles(copiedPaths);
        throw error;
    }
}

export async function removeCopiedAttachmentFiles(
    paths: OwnedFile[],
): Promise<void> {
    await Promise.all(paths.map(file => removeOwnedFile(file)));
}
