import { purgeDeletedUsers } from "./purge";
import { logPurgeResult, purgeErrorCode } from "./purgeLog";

const PURGE_INTERVAL_MS = 60 * 1000;
const OVERLAP_LOG_EVERY = 10;
let workerStarted = false;
// Limits load only. Row locks keep other processes and the internal API correct.
let running = false;
let skippedRuns = 0;

async function runPurge(): Promise<void> {
    if (running) {
        skippedRuns += 1;
        if (skippedRuns % OVERLAP_LOG_EVERY === 1) {
            console.warn("USER_PURGE_STILL_RUNNING", { skippedRuns });
        }
        return;
    }
    running = true;
    try {
        logPurgeResult("worker", await purgeDeletedUsers());
    } catch (error: unknown) {
        console.error("USER_PURGE_RUN_FAILED", { code: purgeErrorCode(error) });
    } finally {
        running = false;
        skippedRuns = 0;
    }
}

export function startUserPurgeWorker(): void {
    if (workerStarted) return;
    workerStarted = true;

    void runPurge();
    const timer = setInterval(() => void runPurge(), PURGE_INTERVAL_MS);
    timer.unref?.();
}
