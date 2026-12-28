import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyPurgeCounts, type UserPurgeResult } from "@/lib/services/userService/purgeOutcomes";

const mocks = vi.hoisted(() => ({ purgeDeletedUsers: vi.fn() }));
vi.mock("@/lib/services/userService/purge", () => ({ purgeDeletedUsers: mocks.purgeDeletedUsers }));

const MINUTE = 60 * 1000;

function purgeResult(override: Partial<UserPurgeResult> = {}): UserPurgeResult {
    return {
        ...emptyPurgeCounts(),
        scanned: 0,
        processed: 0,
        scanBudgetExhausted: false,
        moreCandidates: false,
        oldestDueAgeSeconds: null,
        ...override,
    };
}

describe("user purge worker", () => {
    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        mocks.purgeDeletedUsers.mockReset().mockResolvedValue(purgeResult());
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "error").mockImplementation(() => undefined);
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    async function start(): Promise<void> {
        const { startUserPurgeWorker } = await import("@/lib/services/userService/purgeWorker");
        startUserPurgeWorker();
        startUserPurgeWorker();
        await vi.advanceTimersByTimeAsync(0);
    }

    it("skips ticks while a run is pending and resumes afterwards", async () => {
        let finish: (value: UserPurgeResult) => void = () => undefined;
        mocks.purgeDeletedUsers.mockReturnValueOnce(
            new Promise<UserPurgeResult>((resolve) => { finish = resolve; }),
        );
        await start();
        await vi.advanceTimersByTimeAsync(3 * MINUTE);
        expect(mocks.purgeDeletedUsers).toHaveBeenCalledOnce();
        expect(console.warn).toHaveBeenCalledExactlyOnceWith("USER_PURGE_STILL_RUNNING", { skippedRuns: 1 });

        finish(purgeResult());
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(mocks.purgeDeletedUsers).toHaveBeenCalledTimes(2);
    });

    it("keeps running after an exception and logs no connection details", async () => {
        mocks.purgeDeletedUsers.mockRejectedValueOnce(
            Object.assign(new Error("Can't reach database server at db.invalid:3306"), { code: "P1001" }),
        );
        await start();
        expect(console.error).toHaveBeenCalledExactlyOnceWith("USER_PURGE_RUN_FAILED", { code: "P1001" });
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(mocks.purgeDeletedUsers).toHaveBeenCalledTimes(2);
    });

    it("reports failures on every run but a plain backlog once an hour", async () => {
        const failing = purgeResult({ scanned: 1, failed: 1 });
        mocks.purgeDeletedUsers.mockResolvedValue(failing);
        await start();
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(console.error).toHaveBeenCalledTimes(2);
        expect(console.error).toHaveBeenCalledWith("USER_PURGE_PARTIAL_FAILURE", { source: "worker", ...failing });

        mocks.purgeDeletedUsers.mockResolvedValue(purgeResult({ scanned: 1, blockedByQuota: 1 }));
        await vi.advanceTimersByTimeAsync(59 * MINUTE);
        expect(console.warn).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(3 * MINUTE);
        expect(console.warn).toHaveBeenCalledTimes(2);
    });
});

describe("purge log budget", () => {
    beforeEach(() => { vi.resetModules(); });

    it("limits accounts per run and repeats of one reason, but not a new reason", async () => {
        const { createPurgeLogBudget } = await import("@/lib/services/userService/purgeLog");
        const first = createPurgeLogBudget();
        const logged = Array.from({ length: 30 }, (_, id) => first(id, "A")).filter(Boolean);
        expect(logged).toHaveLength(10);
        const second = createPurgeLogBudget();
        expect(second(0, "A")).toBe(false);
        expect(second(0, "B")).toBe(true);
        // Not logged before because of the budget, so it still gets its turn.
        expect(second(20, "A")).toBe(true);
    });
});
