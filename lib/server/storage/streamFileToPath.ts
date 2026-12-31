import { writeFile } from "node:fs/promises";
import { removeOwnedFile, stageFile, type OwnedFile } from "@/lib/server/storage/ownedFile";
import { createHash } from "node:crypto";
import { Readable, Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileTypeStream } from "file-type";
import {
    isOfficeOpenXmlExtension,
    validateOfficeOpenXmlFile,
    type OfficeOpenXmlValidationResult,
} from "./officeOpenXml";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

class HashingTransform extends Transform {
    private readonly hash = createHash("sha256");

    public getDigest(): string {
        return this.hash.digest("hex");
    }

    public _transform(
        chunk: Buffer,
        _encoding: BufferEncoding,
        callback: TransformCallback,
    ): void {
        this.hash.update(chunk);
        callback(null, chunk);
    }
}

export interface StreamedFileMetadata {
    staged: OwnedFile;
    contentHash: string;
    detectedMime: string | undefined;
    officeStructure?: OfficeOpenXmlValidationResult;
}

export async function streamFileToPath(
    file: File,
    destinationPath: string,
): Promise<StreamedFileMetadata> {
    const hashingStream = new HashingTransform();
    let detectedMime: string | undefined;
    const staged = await stageFile(destinationPath, file.size, async handle => {
        const detectionStream = await fileTypeStream(
            file.stream() as unknown as NodeReadableStream<Uint8Array>,
            { sampleSize: 4100 },
        );
        detectedMime = detectionStream.fileType?.mime;
        const nodeDetectionStream = Readable.fromWeb(
            detectionStream as unknown as NodeReadableStream<Uint8Array>,
        );
        await pipeline(nodeDetectionStream, hashingStream, async chunks => {
            await writeFile(handle, chunks);
        });
    });
    try {
        const officeStructure = isOfficeOpenXmlExtension(file.name)
            ? await validateOfficeOpenXmlFile(destinationPath, file.name)
            : undefined;
        return {
            staged,
            contentHash: hashingStream.getDigest(),
            detectedMime,
            ...(officeStructure ? { officeStructure } : {}),
        };
    } catch (error) {
        await removeOwnedFile(staged);
        throw error;
    }
}
