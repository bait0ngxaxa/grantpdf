import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    clearPendingMarkerIfOwned,
    holdPendingMarker,
    ownsPendingMarker,
    readPendingMarker,
} from "@/lib/client/upload/pendingOperationMarker";

const ID = "1:scope";
const KEY = `grant_pending_operation:${ID}`;
const DAY = 86_400_000;
const refuse = (): never => {
    throw new DOMException("denied", "SecurityError");
};

beforeEach(() => {
    window.sessionStorage.clear();
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("pending operation marker", () => {
    it("belongs to one token, even for operations of the same millisecond", () => {
        expect(holdPendingMarker(ID, "a", "preparing")).toBe(true);
        expect(holdPendingMarker(ID, "b", "sending")).toBe(false);
        clearPendingMarkerIfOwned(ID, "b");
        expect(readPendingMarker(ID)).toEqual({ operationToken: "a", stage: "preparing", createdAt: Date.now() });
        expect(holdPendingMarker(ID, "a", "sending")).toBe(true);
        expect(readPendingMarker(ID)?.stage).toBe("sending");
        clearPendingMarkerIfOwned(ID, "a");
        expect(window.sessionStorage).toHaveLength(0);
    });

    it("stores only a version, a token, a stage and a time", () => {
        holdPendingMarker(ID, "a", "sending");
        expect(Object.keys(JSON.parse(String(window.sessionStorage.getItem(KEY)))).sort()).toEqual(
            ["createdAt", "operationToken", "stage", "version"]);
    });

    it("keeps an unexpired marker of an earlier version", () => {
        window.sessionStorage.setItem(KEY, String(Date.now() - DAY + 1));
        const marker = readPendingMarker(ID);
        expect(marker).toMatchObject({ stage: "sending" });
        expect(holdPendingMarker(ID, "a", "sending")).toBe(false);
        clearPendingMarkerIfOwned(ID, String(marker?.operationToken));
        expect(readPendingMarker(ID)).toBeNull();
    });

    it("frees the scope a day after the last attempt", () => {
        holdPendingMarker(ID, "a", "sending");
        vi.setSystemTime(Date.now() + DAY - 1);
        expect(holdPendingMarker(ID, "b", "sending")).toBe(false);
        vi.setSystemTime(Date.now() + 1);
        expect(ownsPendingMarker(ID, "a")).toBe(false);
        expect(holdPendingMarker(ID, "b", "sending")).toBe(true);
    });

    it.each(["", "{", "null", "[]", "true", "-5", '{"version":1}', '{"version":2,"operationToken":"a","stage":"sending","createdAt":1}',
        '{"version":1,"operationToken":"","stage":"sending","createdAt":1800000000000}',
        '{"version":1,"operationToken":"a","stage":"other","createdAt":1800000000000}',
    ])("drops the malformed marker %s", (raw) => {
        window.sessionStorage.setItem(KEY, raw);
        expect(readPendingMarker(ID)).toBeNull();
        expect(holdPendingMarker(ID, "a", "sending")).toBe(true);
    });

    it.each(["getItem", "setItem", "removeItem"] as const)("still protects the page, and never locks it, when %s throws", (method) => {
        const spy = vi.spyOn(Storage.prototype, method).mockImplementation(refuse);
        expect(holdPendingMarker(ID, "a", "sending")).toBe(true);
        expect(holdPendingMarker(ID, "b", "sending")).toBe(false);
        clearPendingMarkerIfOwned(ID, "a");
        expect(readPendingMarker(ID)).toBeNull();
        expect(holdPendingMarker(ID, "b", "sending")).toBe(true);
        spy.mockRestore();
        clearPendingMarkerIfOwned(ID, "b");
        expect(readPendingMarker(ID)).toBeNull();
        expect(window.sessionStorage).toHaveLength(0);
    });
});
