import { PROJECT_VERSION_CONFLICT_CODE } from "@/lib/shared/constants";

/** A refused API request, with a message that is safe to show. */
export class ApiRequestError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly code?: string,
    ) {
        super(message);
        this.name = "ApiRequestError";
    }
}

function readString(value: unknown, key: string): string | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const field: unknown = Reflect.get(value, key);
    return typeof field === "string" ? field : undefined;
}

export async function readApiRequestError(
    response: Response,
    fallbackMessage: string,
): Promise<ApiRequestError> {
    const data: unknown = await response.json().catch(() => null);
    return new ApiRequestError(
        readString(data, "error") ?? fallbackMessage,
        response.status,
        readString(data, "code"),
    );
}

/** Other 409 responses, such as a duplicate name, are not version conflicts. */
export function isProjectVersionConflict(
    error: unknown,
): error is ApiRequestError {
    return (
        error instanceof ApiRequestError &&
        error.status === 409 &&
        error.code === PROJECT_VERSION_CONFLICT_CODE
    );
}
