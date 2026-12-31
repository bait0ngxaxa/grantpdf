// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import PizZip from "pizzip";
import {
    streamFileToPath,
    type StreamedFileMetadata,
} from "@/lib/server/storage/streamFileToPath";

vi.mock(import("node:fs/promises"), async importOriginal => {
    const fs = await importOriginal();
    return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

const temporaryDirectories: string[] = [];

function createZip(entries: Record<string, string>): Buffer {
    const zip = new PizZip();
    Object.entries(entries).forEach(([name, content]) => {
        zip.file(name, content);
    });
    return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
}

afterEach(async () => {
    await Promise.all(
        temporaryDirectories.splice(0).map((directory) =>
            rm(directory, { recursive: true, force: true }),
        ),
    );
});

describe("streamFileToPath", () => {
    it("refuses low capacity before opening the input stream", async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), "grant-online-upload-"));
        temporaryDirectories.push(directory);
        const file = new File(["content"], "upload.pdf");
        const stream = vi.spyOn(file, "stream");
        vi.stubEnv("STORAGE_MIN_FREE_BYTES", String(Number.MAX_SAFE_INTEGER));
        try {
            await expect(streamFileToPath(file, path.join(directory, file.name)))
                .rejects.toMatchObject({ status: 507, code: "STORAGE_CAPACITY_INSUFFICIENT" });
            expect(stream).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("removes a partial stream on EDQUOT", async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), "grant-online-upload-"));
        temporaryDirectories.push(directory);
        const file = new File([new Uint8Array(16384)], "upload.pdf");
        vi.mocked(writeFile).mockImplementationOnce(async (target, data) => {
            if (typeof target !== "object" || !("writeFile" in target) ||
                typeof data !== "object" || !(Symbol.asyncIterator in data)) throw Error("Expected streaming write");
            for await (const chunk of data) {
                if (!(chunk instanceof Uint8Array)) throw Error("Expected byte stream");
                await target.writeFile(chunk.subarray(0, 1));
                throw Object.assign(Error(directory), { code: "EDQUOT" });
            }
            throw Error("Expected stream content");
        });
        const destination = path.join(directory, file.name);
        await expect(streamFileToPath(file, destination)).rejects.toMatchObject({
            status: 507, code: "STORAGE_CAPACITY_INSUFFICIENT",
        });
        await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("records invalid Office structure after streaming a generic ZIP", async () => {
        const directory = await mkdtemp(
            path.join(os.tmpdir(), "grant-online-upload-"),
        );
        temporaryDirectories.push(directory);

        const content = createZip({ "readme.txt": "not an Office file" });
        const file = new File(
            [content as unknown as ArrayBuffer],
            "document.docx",
            {
                type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            },
        );
        const destination = path.join(directory, "document.docx");

        const metadata = await streamFileToPath(file, destination);

        expect(metadata.detectedMime).toBe("application/zip");
        expect(metadata.officeStructure?.valid).toBe(false);
    });

    it("detects and persists the file without calling arrayBuffer", async () => {
        const directory = await mkdtemp(
            path.join(os.tmpdir(), "grant-online-upload-"),
        );
        temporaryDirectories.push(directory);

        const content = Buffer.from("%PDF-1.7\nstreamed-content");
        const file = new File([content], "document.pdf", {
            type: "application/pdf",
        });
        const arrayBufferSpy = vi.spyOn(file, "arrayBuffer");
        const destination = path.join(directory, "document.pdf");

        const metadata: StreamedFileMetadata = await streamFileToPath(
            file,
            destination,
        );
        const persistedContent = await readFile(destination);
        const expectedHash = createHash("sha256")
            .update(content)
            .digest("hex");

        expect(metadata).toEqual({
            staged: { path: destination, dev: expect.any(BigInt), ino: expect.any(BigInt) },
            contentHash: expectedHash,
            detectedMime: "application/pdf",
        });
        expect(persistedContent.equals(content)).toBe(true);
        expect(arrayBufferSpy).not.toHaveBeenCalled();
    });
});
