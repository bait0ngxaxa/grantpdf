/** Reads the file ID from a file-upload response, or null when it is unusable. */
export function parseUploadedFileId(body: unknown): string | null {
    if (
        typeof body !== "object" ||
        body === null ||
        !("success" in body) ||
        body.success !== true ||
        !("file" in body) ||
        typeof body.file !== "object" ||
        body.file === null ||
        !("id" in body.file) ||
        typeof body.file.id !== "string" ||
        !body.file.id
    ) {
        return null;
    }
    return body.file.id;
}
