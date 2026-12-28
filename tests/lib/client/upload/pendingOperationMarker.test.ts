import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Markers from "@/lib/client/upload/pendingOperationMarker";

let { clearPendingMarkerIfOwned, ownsPendingMarker, readPendingMarker, renewPendingMarkerIfOwned, reservePendingMarker } =
    {} as typeof Markers;
const ID = "1:scope";
const KEY = `grant_pending_operation:${ID}`;
const DAY = 86_400_000;
const refuse = (): never => {
    throw new DOMException("denied", "SecurityError");
};

beforeEach(async () => {
    window.sessionStorage.clear();
    // A page load starts without the memory of the previous one.
    vi.resetModules();
    ({ clearPendingMarkerIfOwned, ownsPendingMarker, readPendingMarker, renewPendingMarkerIfOwned, reservePendingMarker } =
        await import("@/lib/client/upload/pendingOperationMarker"));
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
});
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("pending operation marker", () => {
    it("belongs to one token, even for operations of the same millisecond", () => {
        expect(reservePendingMarker(ID, "a", "preparing")).toBe(true);
        expect(reservePendingMarker(ID, "b", "sending")).toBe(false);
        clearPendingMarkerIfOwned(ID, "b");
        expect(readPendingMarker(ID)).toEqual({ operationToken: "a", stage: "preparing", createdAt: Date.now() });
        expect(renewPendingMarkerIfOwned(ID, "b", "sending")).toBe(false);
        expect(renewPendingMarkerIfOwned(ID, "a", "sending")).toBe(true);
        expect(readPendingMarker(ID)?.stage).toBe("sending");
        clearPendingMarkerIfOwned(ID, "a");
        expect(window.sessionStorage).toHaveLength(0);
        expect(renewPendingMarkerIfOwned(ID, "a", "sending")).toBe(false);
        expect(window.sessionStorage).toHaveLength(0);
    });

    it("stores only a version, a token, a stage and a time", () => {
        reservePendingMarker(ID, "a", "sending");
        expect(Object.keys(JSON.parse(String(window.sessionStorage.getItem(KEY)))).sort()).toEqual(
            ["createdAt", "operationToken", "stage", "version"]);
    });

    it("keeps an unexpired marker of an earlier version", () => {
        window.sessionStorage.setItem(KEY, String(Date.now() - DAY + 1));
        const marker = readPendingMarker(ID);
        expect(marker).toMatchObject({ stage: "sending" });
        expect(reservePendingMarker(ID, "a", "sending")).toBe(false);
        clearPendingMarkerIfOwned(ID, String(marker?.operationToken));
        expect(readPendingMarker(ID)).toBeNull();
    });

    it("frees the scope a day after the last attempt", () => {
        reservePendingMarker(ID, "a", "sending");
        vi.setSystemTime(Date.now() + DAY - 1);
        expect(reservePendingMarker(ID, "b", "sending")).toBe(false);
        vi.setSystemTime(Date.now() + 1);
        expect(readPendingMarker(ID)).toBeNull();
        expect(reservePendingMarker(ID, "b", "sending")).toBe(true);
        expect(ownsPendingMarker(ID, "a")).toBe(false);
        clearPendingMarkerIfOwned(ID, "b");
        expect(renewPendingMarkerIfOwned(ID, "a", "sending")).toBe(false);
    });

    it("lets its owner continue after a day while the scope is untouched", () => {
        reservePendingMarker(ID, "a", "sending");
        vi.setSystemTime(Date.now() + DAY);
        expect(renewPendingMarkerIfOwned(ID, "a", "sending")).toBe(true);
        expect(reservePendingMarker(ID, "b", "sending")).toBe(false);
    });

    it("remembers a marker that was read from an earlier page load", () => {
        window.sessionStorage.setItem(KEY, String(Date.now()));
        expect(readPendingMarker(ID)).not.toBeNull();
        vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
        expect(readPendingMarker(ID)).not.toBeNull();
        vi.setSystemTime(Date.now() + DAY);
        expect(readPendingMarker(ID)).toBeNull();
    });

    it("prefers what another page of the tab stored to its own memory", () => {
        reservePendingMarker(ID, "a", "sending");
        window.sessionStorage.setItem(KEY, JSON.stringify({ version: 1, operationToken: "b", stage: "sending", createdAt: Date.now() }));
        expect(renewPendingMarkerIfOwned(ID, "a", "sending")).toBe(false);
        window.sessionStorage.removeItem(KEY);
        expect(renewPendingMarkerIfOwned(ID, "a", "sending")).toBe(false);
        expect(readPendingMarker(ID)).toBeNull();
    });

    it("does not bring an old marker back when storage works again", () => {
        reservePendingMarker(ID, "a", "sending");
        const writes = (["setItem", "removeItem"] as const).map((method) =>
            vi.spyOn(Storage.prototype, method).mockImplementation(refuse));
        clearPendingMarkerIfOwned(ID, "a");
        reservePendingMarker(ID, "b", "sending");
        for (const write of writes) write.mockRestore();
        expect(window.sessionStorage.getItem(KEY)).toContain('"a"');
        expect(readPendingMarker(ID)?.operationToken).toBe("b");
        expect(renewPendingMarkerIfOwned(ID, "b", "sending")).toBe(true);
        expect(window.sessionStorage.getItem(KEY)).toContain('"b"');
        clearPendingMarkerIfOwned(ID, "b");
        expect(window.sessionStorage).toHaveLength(0);
    });

    it.each(["", "{", "null", "[]", "true", "-5", '{"version":1}', '{"version":2,"operationToken":"a","stage":"sending","createdAt":1}',
        '{"version":1,"operationToken":"","stage":"sending","createdAt":1800000000000}',
        '{"version":1,"operationToken":"a","stage":"other","createdAt":1800000000000}',
    ])("drops the malformed marker %s", (raw) => {
        window.sessionStorage.setItem(KEY, raw);
        expect(readPendingMarker(ID)).toBeNull();
        expect(reservePendingMarker(ID, "a", "sending")).toBe(true);
    });

    it.each(["getItem", "setItem", "removeItem"] as const)("still protects the page, and never locks it, when %s throws", (method) => {
        const spy = vi.spyOn(Storage.prototype, method).mockImplementation(refuse);
        expect(reservePendingMarker(ID, "a", "sending")).toBe(true);
        expect(reservePendingMarker(ID, "b", "sending")).toBe(false);
        clearPendingMarkerIfOwned(ID, "a");
        expect(readPendingMarker(ID)).toBeNull();
        expect(reservePendingMarker(ID, "b", "sending")).toBe(true);
        spy.mockRestore();
        clearPendingMarkerIfOwned(ID, "b");
        expect(readPendingMarker(ID)).toBeNull();
        expect(window.sessionStorage).toHaveLength(0);
    });
});
