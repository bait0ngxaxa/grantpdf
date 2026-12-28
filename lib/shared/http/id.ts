export function parsePositiveIntId(value: unknown): number | null {
    const parsed =
        typeof value === "number"
            ? value
            : typeof value === "string"
              ? Number(value)
              : Number.NaN;

    if (!Number.isInteger(parsed) || parsed <= 0) {
        return null;
    }

    return parsed;
}

/** Accepts only the exact text that String(id) produces, unlike a numeric parse. */
export function isCanonicalId(value: string): boolean {
    return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

export function isPositiveIntId(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value > 0;
}
