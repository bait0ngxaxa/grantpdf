import { beforeEach, describe, expect, it, vi } from "vitest";
import { refuseUnexpectedFormUser, refuseUnexpectedUser } from "@/lib/api/expectedUser";

const request = (value?: string) =>
    new Request("http://localhost/api", value === undefined ? {} : { headers: { "X-Expected-User-Id": value } });
const form = (...values: (string | File)[]) => {
    const data = new FormData();
    for (const value of values) data.append("userId", value);
    return data;
};

beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("expected user", () => {
    it("accepts the signed-in user and clients that name none", () => {
        expect(refuseUnexpectedUser(request("7"), 7)).toBeNull();
        expect(refuseUnexpectedUser(request(), 7)).toBeNull();
        expect(refuseUnexpectedFormUser(form(), 7)).toBeNull();
        expect(refuseUnexpectedFormUser(form("", "7"), 7)).toBeNull();
    });

    it("refuses another user with a stable code and no ID in the log", async () => {
        const response = refuseUnexpectedUser(request("8"), 7, { "X-Limit": "1" });
        expect(response?.status).toBe(403);
        expect(response?.headers.get("Idempotency-Outcome")).toBe("OPERATION_ACCOUNT_MISMATCH");
        expect(response?.headers.get("X-Limit")).toBe("1");
        expect(await response?.json()).toEqual({ code: "OPERATION_ACCOUNT_MISMATCH", error: expect.stringContaining("บัญชี") });
        expect(console.warn).toHaveBeenCalledWith("OPERATION_ACCOUNT_MISMATCH");
    });

    it.each(["", "abc", "7abc", "7.0", "7e0", "0x7", "+7", "-7", "0", "07", "7, 7", "9007199254740993"])(
        "refuses the malformed value %j instead of ignoring it", (value) => {
            expect(refuseUnexpectedUser(request(value), 7)?.status).toBe(400);
        },
    );

    it.each([[["8"]], [["7", "8"]], [["7.0"]], [[new File(["7"], "7")]]])("refuses the form users %j", (values) => {
        expect(refuseUnexpectedFormUser(form(...values), 7)?.status).toBe(403);
    });
});
