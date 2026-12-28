/**
 * Remembers, in this tab only, that a request may still be unresolved after the
 * page is reloaded or left. It holds a time and no key, file or form content,
 * so it can only warn before a new request, never replay the old one.
 */
const PREFIX = "grant_pending_operation:";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function setPendingMarker(operationId: string): void {
    try {
        window.sessionStorage.setItem(PREFIX + operationId, String(Date.now()));
    } catch {
        // Storage can be blocked. Recovery then works only while the page is open.
    }
}

export function clearPendingMarker(operationId: string): void {
    try {
        window.sessionStorage.removeItem(PREFIX + operationId);
    } catch {
        // Nothing was stored.
    }
}

export function hasPendingMarker(operationId: string): boolean {
    try {
        const stored = window.sessionStorage.getItem(PREFIX + operationId);
        if (stored === null) return false;
        const age = Date.now() - Number(stored);
        if (age >= 0 && age < MAX_AGE_MS) return true;
        clearPendingMarker(operationId);
        return false;
    } catch {
        return false;
    }
}
