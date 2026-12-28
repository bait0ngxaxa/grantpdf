/**
 * Remembers, in this tab only, which operation holds a scope. Every form in the
 * tab sees it, also after a reload. It holds a random token, a stage and a time,
 * and no key, file or form content, so it can only warn before a new request,
 * never replay the old one.
 *
 * Every function runs without an await, so no other operation can take the
 * scope between reading the marker and changing it.
 */
const PREFIX = "grant_pending_operation:";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const VERSION = 1;

/** "preparing" means that the main request has not been sent. */
export type PendingStage = "preparing" | "sending";

export interface PendingMarker {
    operationToken: string;
    stage: PendingStage;
    createdAt: number;
}

/**
 * Values that the browser refused to store or remove, at most one per scope.
 * null stands for a marker that could not be removed.
 */
const refusedWrites = new Map<string, string | null>();

function readRaw(id: string): string | null {
    const refused = refusedWrites.get(id);
    if (refused !== undefined) return refused;
    try {
        return window.sessionStorage.getItem(PREFIX + id);
    } catch {
        return null;
    }
}

function writeRaw(id: string, value: string | null): void {
    refusedWrites.set(id, value);
    try {
        const storage = window.sessionStorage;
        if (value === null) storage.removeItem(PREFIX + id);
        else storage.setItem(PREFIX + id, value);
        if (storage.getItem(PREFIX + id) === value) refusedWrites.delete(id);
    } catch {
        // Blocked or full storage. The value above lasts until a page reload.
    }
}

function parseMarker(raw: string): PendingMarker | null {
    // Written by a page from before markers had an owner.
    if (/^\d+$/.test(raw)) {
        return {
            operationToken: `legacy:${raw}`,
            stage: "sending",
            createdAt: Number(raw),
        };
    }
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return null;
    }
    if (typeof value !== "object" || value === null) return null;
    const { version, operationToken, stage, createdAt } = value as Record<
        string,
        unknown
    >;
    return version === VERSION &&
        typeof operationToken === "string" &&
        operationToken !== "" &&
        (stage === "preparing" || stage === "sending") &&
        typeof createdAt === "number"
        ? { operationToken, stage, createdAt }
        : null;
}

/** Drops a marker that has expired or cannot be read. */
export function readPendingMarker(id: string): PendingMarker | null {
    const raw = readRaw(id);
    if (raw === null) return null;
    const marker = parseMarker(raw);
    const age = marker ? Date.now() - marker.createdAt : -1;
    if (marker && age >= 0 && age < MAX_AGE_MS) return marker;
    writeRaw(id, null);
    return null;
}

export function ownsPendingMarker(id: string, token: string): boolean {
    return readPendingMarker(id)?.operationToken === token;
}

/** Takes a free scope or renews one's own marker. False when another holds it. */
export function holdPendingMarker(
    id: string,
    token: string,
    stage: PendingStage,
): boolean {
    const marker = readPendingMarker(id);
    if (marker && marker.operationToken !== token) return false;
    writeRaw(
        id,
        JSON.stringify({
            version: VERSION,
            operationToken: token,
            stage,
            createdAt: Date.now(),
        }),
    );
    return true;
}

export function clearPendingMarkerIfOwned(id: string, token: string): void {
    if (ownsPendingMarker(id, token)) writeRaw(id, null);
}
