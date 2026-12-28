import type { OperationIdentity } from "@/lib/client/upload";
import { withUploadIdempotencyKey } from "./uploadRequest";

export interface DocumentSuccess {
    /** Absent from some results stored by earlier versions. */
    downloadUrl: string | null;
    projectName: string | null;
    body: unknown;
}

/** One attempt. A document request is retried only when the user asks. */
export function sendDocumentRequest(
    url: string,
    init: RequestInit,
    identity: OperationIdentity,
): Promise<Response> {
    return fetch(url, withUploadIdempotencyKey(init, identity));
}

function readField(value: unknown, key: string): unknown {
    return typeof value === "object" && value !== null
        ? Reflect.get(value, key)
        : undefined;
}

export function parseDocumentSuccess(body: unknown): DocumentSuccess | null {
    if (readField(body, "success") !== true) return null;
    const downloadUrl = readField(body, "downloadUrl");
    const projectName = readField(readField(body, "project"), "name");
    return {
        downloadUrl: typeof downloadUrl === "string" ? downloadUrl : null,
        projectName: typeof projectName === "string" ? projectName : null,
        body,
    };
}
