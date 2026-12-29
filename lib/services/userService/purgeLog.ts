import { hasPurgeFailure, type UserPurgeResult } from "./purgeOutcomes";

const REPEAT_AFTER_MS = 60 * 60 * 1000;
const MAX_REMEMBERED_ACCOUNTS = 500;
const MAX_ACCOUNT_LOGS_PER_RUN = 10;

const lastLogged = new Map<number, { reason: string; at: number }>();
let lastBacklogLog = Number.NEGATIVE_INFINITY;

/**
 * Decides which accounts one run may log. A repeated reason is logged once an
 * hour and a run logs at most ten accounts. The counters cover the others.
 */
export function createPurgeLogBudget(): (userId: number, reason: string) => boolean {
    let remaining = MAX_ACCOUNT_LOGS_PER_RUN;
    return (userId, reason) => {
        const at = Date.now();
        const previous = lastLogged.get(userId);
        if (previous?.reason === reason && at - previous.at < REPEAT_AFTER_MS) return false;
        if (remaining === 0) return false;
        remaining -= 1;

        lastLogged.delete(userId);
        lastLogged.set(userId, { reason, at });
        if (lastLogged.size > MAX_REMEMBERED_ACCOUNTS) {
            const oldest = lastLogged.keys().next();
            if (!oldest.done) lastLogged.delete(oldest.value);
        }
        return true;
    };
}

/** Prisma messages can carry the database host, so only its code is logged. */
export function purgeErrorCode(error: unknown): string | undefined {
    const code =
        typeof error === "object" && error !== null && "code" in error
            ? error.code
            : undefined;
    return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,31}$/.test(code)
        ? code
        : undefined;
}

/** Account and file failures are reported on every run, a backlog without failures once an hour. */
export function logPurgeResult(
    source: "worker" | "internal_api",
    result: UserPurgeResult,
): void {
    if (hasPurgeFailure(result)) {
        console.error("USER_PURGE_PARTIAL_FAILURE", { source, ...result });
        return;
    }
    const settled = result.purged + result.alreadyPurged;
    if (result.scanned === settled && !result.moreCandidates) return;
    if (Date.now() - lastBacklogLog < REPEAT_AFTER_MS) return;
    lastBacklogLog = Date.now();
    console.warn("USER_PURGE_BACKLOG", { source, ...result });
}
