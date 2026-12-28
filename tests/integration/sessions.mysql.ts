import type { Prisma } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import { USER_LIFECYCLE_STATUS } from "@/lib/shared/constants";
import {
    createRefreshSession,
    hashRefreshToken,
    revokeRefreshSession,
    rotateRefreshSession,
    verifyAccessToken,
    type CreateRefreshSessionResult,
} from "@/lib/services/authSessionService";
import { revokeOtherUserSessionFamilies, revokeUserSessionFamily } from "@/lib/services/deviceSessionService";
import { deleteUser, updateUser } from "@/lib/services/userService";
import { createUser, injectFaults, removeFixtures } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);

type Tx = Prisma.TransactionClient;
type Rotation = Awaited<ReturnType<typeof rotateRefreshSession>>;

let userId = 0;
let session: CreateRefreshSessionResult;

beforeEach(async () => {
    vi.stubEnv("AUTH_ACCESS_TOKEN_SECRET", "integration-secret-with-32-characters");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    userId = await createUser();
    session = await signIn();
});
afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeFixtures();
});
afterAll(() => prisma.$disconnect());

function signIn(): Promise<CreateRefreshSessionResult> {
    return createRefreshSession({ userId, role: "member", sessionVersion: 0, userAgent: "vitest" });
}
const rotate = (token = session.refreshToken): Promise<Rotation> => rotateRefreshSession(token);
const family = (familyId = session.familyId) =>
    prisma.authSession.findMany({ where: { familyId }, orderBy: { id: "asc" } });
const active = async (): Promise<number> =>
    (await family()).filter((row) => !row.revokedAt && !row.rotatedAt).length;
const edit = (data: Prisma.AuthSessionUpdateInput) =>
    prisma.authSession.update({ where: { sessionId: session.sessionId }, data });
const secondsAgo = (seconds: number): Date => new Date(Date.now() - seconds * 1000);
/** Compares states without ever printing token material in a failure. */
const statuses = (results: Rotation[]): string[] => results.map((result) => result.status).sort();

/** Waits until exactly this many other connections stay inside a locking statement. */
async function waitForBlocked(count: number): Promise<void> {
    let previous = "";
    await vi.waitFor(
        async () => {
            const rows = await prisma.$queryRaw<{ id: bigint; info: string }[]>`
                SELECT ID AS id, INFO AS info FROM information_schema.PROCESSLIST
                WHERE ID <> CONNECTION_ID() AND DB = DATABASE() AND COMMAND <> 'Sleep'
                AND (INFO LIKE 'UPDATE%' OR INFO LIKE '%FOR UPDATE%' OR INFO LIKE '%FOR SHARE%')
                ORDER BY ID`;
            const current = rows.map((row) => `${row.id} ${row.info}`).join();
            const unchanged = current === previous;
            previous = current;
            expect([rows.length, unchanged]).toEqual([count, true]);
        },
        { timeout: 6000, interval: 40 },
    );
}

/**
 * Holds the original session row while starting the operations one by one, each
 * after the previous one is blocked, then commits an optional change. Every
 * operation has therefore begun, any ordinary read it made precedes the change,
 * and the locks are requested in the given order.
 */
async function overlapOnSession<T>(
    operations: (() => Promise<T>)[],
    change: (tx: Tx) => Promise<unknown> = async () => undefined,
): Promise<T[]> {
    let started: Promise<T[]> | undefined;
    await prisma.$transaction(
        async (tx) => {
            await tx.$queryRaw`SELECT id FROM auth_sessions WHERE session_id = ${session.sessionId} FOR UPDATE`;
            const pending: Promise<T>[] = [];
            for (const operation of operations) {
                const promise = operation();
                promise.catch(() => undefined);
                pending.push(promise);
                await waitForBlocked(pending.length);
            }
            started = Promise.all(pending);
            started.catch(() => undefined);
            await change(tx);
        },
        { timeout: 15_000 },
    );
    if (!started) throw new Error("Operations did not start");
    return started;
}

it("runs under the production isolation level", async () => {
    const [row] = await prisma.$queryRaw<{ level: string }[]>`SELECT @@transaction_isolation AS level`;
    expect(row.level).toBe("REPEATABLE-READ");
});

describe("concurrent legitimate refreshes", () => {
    // Two more connections hold the lock and poll. A two-core CI runner pools five.
    it.each([2, 3])("creates one successor for %i overlapping requests", async (count) => {
        const results = await overlapOnSession(Array.from({ length: count }, () => () => rotate()));
        expect(statuses(results)).toEqual(["rotated", ...Array(count - 1).fill("stale")]);
        const rows = await family();
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => [row.rotatedAt !== null, row.revokedAt])).toEqual([[true, null], [false, null]]);
        const winner = results.find((result) => result.status === "rotated");
        if (winner?.status !== "rotated") throw new Error("No rotation succeeded");
        expect(rows[1].refreshTokenHash === hashRefreshToken(winner.refreshToken)).toBe(true);
        expect((await rotate(winner.refreshToken)).status).toBe("rotated");
    });
});

describe("sequential refreshes", () => {
    it("issues one usable successor with the same family, device and version", async () => {
        const result = await rotate();
        if (result.status !== "rotated") throw new Error(result.status);
        const [original, successor] = await family();
        expect(original.rotatedAt).toBeInstanceOf(Date);
        expect(successor).toMatchObject({ userId, sessionId: result.sessionId, sessionVersion: 0, userAgent: "vitest" });
        expect(await verifyAccessToken(result.accessToken)).toMatchObject({ userId, sessionId: result.sessionId });
    });

    it("returns stale inside the grace window and keeps the successor", async () => {
        await rotate();
        expect((await rotate()).status).toBe("stale");
        expect(await active()).toBe(1);
    });

    it("revokes the family when a token is reused after the grace window", async () => {
        await rotate();
        await edit({ rotatedAt: secondsAgo(11) });
        expect((await rotate()).status).toBe("reused");
        expect(await active()).toBe(0);
    });

    it.each([
        ["expired", () => edit({ expiresAt: secondsAgo(1) })],
        ["revoked", () => edit({ revokedAt: secondsAgo(1) })],
        ["revoked", () => prisma.user.update({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } })],
        ["revoked", () => prisma.user.update({ where: { id: userId }, data: { status: USER_LIFECYCLE_STATUS.DELETED } })],
    ] as const)("rejects a session as %s", async (status, change) => {
        await change();
        expect((await rotate()).status).toBe(status);
        expect(await family()).toHaveLength(1);
        expect(await active()).toBe(0);
    });

    it("does not recognise an unknown token", async () => {
        expect((await rotate("unknown-token")).status).toBe("invalid");
        expect(await active()).toBe(1);
    });
});

describe("rotation racing with revocation", () => {
    const revokeAll = async (tx: Tx) => {
        await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    };

    it("does not undo a revocation that commits first", async () => {
        const [result] = await overlapOnSession([() => rotate()], revokeAll);
        expect(result.status).not.toBe("rotated");
        expect(await family()).toHaveLength(1);
        expect(await active()).toBe(0);
    });

    it("measures the grace window after waiting for the lock", async () => {
        const [result] = await overlapOnSession([() => rotate()], (tx) =>
            tx.authSession.update({ where: { sessionId: session.sessionId }, data: { rotatedAt: secondsAgo(11) } }),
        );
        expect(result.status).toBe("reused");
    });

    it.each([
        ["logout", () => revokeRefreshSession(session.refreshToken)],
        ["device revocation", () => revokeUserSessionFamily({ userId, familyId: session.familyId })],
        ["revoking other devices", () => revokeOtherUserSessionFamilies({ userId, currentFamilyId: "another-family" })],
        ["account deactivation", () => deleteUser(userId)],
        ["a role change", () => updateUser(userId, { role: "admin" })],
        ["a password change", () => prisma.$transaction(async (tx) => {
            await tx.user.updateMany({ where: { id: userId }, data: { sessionVersion: { increment: 1 } } });
            await revokeAll(tx);
        })],
    ] as [string, () => Promise<unknown>][])("leaves no active session after %s, whichever commits first", async (_name, revoke) => {
        for (const order of ["rotate", "revoke"]) {
            session = await signIn();
            await prisma.user.update({ where: { id: userId }, data: { status: "active", sessionVersion: 0, role: "member", deletedAt: null } });
            const operations = [() => rotate(), revoke];
            await overlapOnSession<unknown>(order === "rotate" ? operations : operations.reverse());
            const { sessionVersion, status } = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
            const usable = (await family()).filter(
                (row) => !row.revokedAt && row.sessionVersion === sessionVersion && status === "active",
            );
            expect(usable.length, order).toBe(0);
        }
    });

    it("revokes the successor when logout presents the token that was just rotated", async () => {
        await rotate();
        await revokeRefreshSession(session.refreshToken);
        expect(await active()).toBe(0);
    });

    it("keeps other devices signed in after logout", async () => {
        const other = await signIn();
        await revokeRefreshSession(session.refreshToken);
        expect((await rotate(other.refreshToken)).status).toBe("rotated");
    });
});

it("keeps the original session usable when the successor cannot be created", async () => {
    injectFaults({ "authSession.create": () => Promise.reject(new Error("CREATE_FAILED")) });
    await expect(rotate()).rejects.toThrow("CREATE_FAILED");
    vi.mocked(prisma.$transaction).mockRestore();
    const rows = await family();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rotatedAt: null, revokedAt: null, lastUsedAt: null });
    expect((await rotate()).status).toBe("rotated");
});
