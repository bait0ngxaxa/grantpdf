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
 * What this page last knew about a scope, so that storage which stops working
 * is not mistaken for a scope that nobody holds. At most one small entry per
 * scope, removed once the scope is released in storage too.
 */
interface PageRecord {
    raw: string | null;
    /** False when storage refused this value, so what it holds is older. */
    isStored: boolean;
}
const pageRecords = new Map<string, PageRecord>();

function readRaw(id: string): string | null {
    const known = pageRecords.get(id);
    if (known && !known.isStored) return known.raw;
    let raw: string | null;
    try {
        raw = window.sessionStorage.getItem(PREFIX + id);
    } catch {
        // Unreadable is not the same as absent.
        return known?.raw ?? null;
    }
    // Readable storage decides: this tab may have changed it on another page.
    if (raw === null) pageRecords.delete(id);
    else pageRecords.set(id, { raw, isStored: true });
    return raw;
}

function writeRaw(id: string, raw: string | null): void {
    pageRecords.set(id, { raw, isStored: false });
    try {
        const storage = window.sessionStorage;
        if (raw === null) storage.removeItem(PREFIX + id);
        else storage.setItem(PREFIX + id, raw);
        if (storage.getItem(PREFIX + id) !== raw) return;
    } catch {
        // Blocked or full storage. The record lasts until a page reload.
        return;
    }
    if (raw === null) pageRecords.delete(id);
    else pageRecords.set(id, { raw, isStored: true });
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

function readMarker(id: string): PendingMarker | null {
    const raw = readRaw(id);
    return raw === null ? null : parseMarker(raw);
}

/** Null when the scope is free, also because its marker expired or is damaged. */
export function readPendingMarker(id: string): PendingMarker | null {
    const marker = readMarker(id);
    if (!marker) return null;
    const age = Date.now() - marker.createdAt;
    return age >= 0 && age < MAX_AGE_MS ? marker : null;
}

/**
 * Expiry only lets others take the scope. Until one does, or the user gives the
 * operation up, it still belongs to its owner.
 */
export function ownsPendingMarker(id: string, token: string): boolean {
    return readMarker(id)?.operationToken === token;
}

function writeMarker(id: string, token: string, stage: PendingStage): void {
    writeRaw(
        id,
        JSON.stringify({
            version: VERSION,
            operationToken: token,
            stage,
            createdAt: Date.now(),
        }),
    );
}

/** Takes a free scope for an operation that has never held one. */
export function reservePendingMarker(
    id: string,
    token: string,
    stage: PendingStage,
): boolean {
    if (readPendingMarker(id)) return false;
    writeMarker(id, token, stage);
    return true;
}

/**
 * Continues an operation that already held the scope. A missing marker means
 * that it was given up or replaced, so it must never take the scope again.
 */
export function renewPendingMarkerIfOwned(
    id: string,
    token: string,
    stage: PendingStage,
): boolean {
    if (!ownsPendingMarker(id, token)) return false;
    writeMarker(id, token, stage);
    return true;
}

export function clearPendingMarkerIfOwned(id: string, token: string): void {
    if (ownsPendingMarker(id, token)) writeRaw(id, null);
}
