import { randomBytes, createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { SESSION, USER_LIFECYCLE_STATUS } from "@/lib/shared/constants";
import {
    createAccessToken,
    verifyAccessToken,
    type AccessTokenPayload,
} from "@/lib/server/auth/accessToken";
import {
    deleteFamilySessionCache,
    deleteSessionCache,
    deleteUserSessionCache,
} from "@/lib/services/sessionCacheService";

const REFRESH_TOKEN_BYTES = 48;
const TOKEN_ID_BYTES = 24;
const TOKEN_HASH_ALGORITHM = "sha256";
const CONCURRENT_ROTATION_GRACE_MS = 10_000;

export { createAccessToken, verifyAccessToken };
export type { AccessTokenPayload };

export type CreateRefreshSessionInput = {
    userId: number;
    role: string;
    sessionVersion: number;
    ip?: string | null;
    userAgent?: string | null;
};

export type CreateRefreshSessionResult = {
    sessionId: string;
    familyId: string;
    refreshToken: string;
    accessToken: string;
    expiresAt: Date;
};

export type RotateRefreshSessionResult =
    | {
          status: "rotated";
          sessionId: string;
          familyId: string;
          refreshToken: string;
          accessToken: string;
          expiresAt: Date;
      }
    | { status: "invalid" | "expired" | "revoked" | "reused" | "stale" };

type LockedSession = {
    id: bigint;
    userId: number;
    sessionId: string;
    familyId: string;
    sessionVersion: number;
    expiresAt: Date;
    revokedAt: Date | null;
    rotatedAt: Date | null;
    ip: string | null;
    userAgent: string | null;
};

type LockedUser = {
    id: number;
    role: string;
    status: string;
    sessionVersion: number;
};

function addSeconds(date: Date, seconds: number): Date {
    const result = new Date(date);
    result.setSeconds(result.getSeconds() + seconds);
    return result;
}

function generateTokenId(): string {
    return randomBytes(TOKEN_ID_BYTES).toString("base64url");
}

export function generateRefreshToken(): string {
    return randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
}

export function hashRefreshToken(refreshToken: string): string {
    return createHash(TOKEN_HASH_ALGORITHM).update(refreshToken).digest("hex");
}

export async function createRefreshSession(
    input: CreateRefreshSessionInput
): Promise<CreateRefreshSessionResult> {
    const sessionId = generateTokenId();
    const familyId = generateTokenId();
    const refreshToken = generateRefreshToken();
    const expiresAt = addSeconds(
        new Date(),
        SESSION.REFRESH_TOKEN_MAX_AGE_SECONDS
    );

    await prisma.authSession.create({
        data: {
            userId: input.userId,
            sessionId,
            familyId,
            refreshTokenHash: hashRefreshToken(refreshToken),
            sessionVersion: input.sessionVersion,
            expiresAt,
            ip: input.ip ?? null,
            userAgent: input.userAgent ?? null,
        },
    });

    const accessToken = await createAccessToken({
        userId: input.userId,
        role: input.role,
        sessionId,
        sessionVersion: input.sessionVersion,
    });

    return { sessionId, familyId, refreshToken, accessToken, expiresAt };
}

async function revokeFamily(
    tx: Prisma.TransactionClient,
    familyId: string,
    now: Date
): Promise<void> {
    await tx.authSession.updateMany({
        where: {
            familyId,
            revokedAt: null,
        },
        data: { revokedAt: now },
    });
}

function shouldRejectSession(
    session: LockedSession,
    user: LockedUser,
    now: Date,
): "expired" | "revoked" | "reused" | null {
    if (session.revokedAt) return "revoked";
    if (user.status !== USER_LIFECYCLE_STATUS.ACTIVE) return "revoked";
    if (session.rotatedAt) return "reused";
    if (session.expiresAt.getTime() <= now.getTime()) return "expired";
    if (session.sessionVersion !== user.sessionVersion) return "revoked";
    return null;
}

/**
 * Locks and returns the current committed rows. An ordinary read would return
 * the REPEATABLE READ snapshot, which can predate a rotation or revocation this
 * transaction has just waited for.
 *
 * User is locked before AuthSession, the order used by password reset, role
 * change and account deactivation. A shared User lock is enough to keep its
 * status and session version fixed until the successor is committed.
 */
async function lockSession(
    tx: Prisma.TransactionClient,
    target: { id: bigint; userId: number },
): Promise<{ session: LockedSession; user: LockedUser } | null> {
    const [user] = await tx.$queryRaw<LockedUser[]>`
        SELECT id, role, status, sessionVersion
        FROM User WHERE id = ${target.userId} FOR SHARE`;
    if (!user) return null;
    const [session] = await tx.$queryRaw<LockedSession[]>`
        SELECT id, user_id AS userId, session_id AS sessionId, family_id AS familyId,
            session_version AS sessionVersion, expires_at AS expiresAt,
            revoked_at AS revokedAt, rotated_at AS rotatedAt,
            ip, user_agent AS userAgent
        FROM auth_sessions WHERE id = ${target.id} FOR UPDATE`;
    return session ? { session, user } : null;
}

function isWithinConcurrentRotationGrace(
    rotatedAt: Date | null,
    now: Date
): boolean {
    return (
        rotatedAt !== null &&
        now.getTime() - rotatedAt.getTime() <= CONCURRENT_ROTATION_GRACE_MS
    );
}

export async function rotateRefreshSession(
    refreshToken: string,
    ip?: string | null,
): Promise<RotateRefreshSessionResult> {
    // Only identifies the rows to lock. A token hash never moves to another row.
    const target = await prisma.authSession.findUnique({
        where: { refreshTokenHash: hashRefreshToken(refreshToken) },
        select: { id: true, userId: true },
    });
    if (!target) return { status: "invalid" };

    let sessionCacheToDelete: string | null = null;
    let familyCacheToDelete: string | null = null;

    const result = await prisma.$transaction(
        async (tx): Promise<RotateRefreshSessionResult> => {
            const locked = await lockSession(tx, target);
            if (!locked) return { status: "invalid" };
            const { session, user } = locked;
            // Read after the lock waits, so waiting never extends the grace window.
            const now = new Date();

            const rejectStatus = shouldRejectSession(session, user, now);
            if (rejectStatus === "reused") {
                if (isWithinConcurrentRotationGrace(session.rotatedAt, now)) {
                    return { status: "stale" };
                }

                await revokeFamily(tx, session.familyId, now);
                familyCacheToDelete = session.familyId;
                return { status: "reused" };
            }
            if (rejectStatus) {
                await revokeFamily(tx, session.familyId, now);
                familyCacheToDelete = session.familyId;
                return { status: rejectStatus };
            }

            const nextRefreshToken = generateRefreshToken();
            const nextSessionId = generateTokenId();
            const nextIp = ip ?? session.ip;
            const expiresAt = addSeconds(
                now,
                SESSION.REFRESH_TOKEN_MAX_AGE_SECONDS
            );

            const rotation = await tx.authSession.updateMany({
                where: {
                    id: session.id,
                    revokedAt: null,
                    rotatedAt: null,
                },
                data: {
                    rotatedAt: now,
                    lastUsedAt: now,
                    ip: nextIp,
                },
            });

            // Unreachable while the row lock is held. Rolls back rather than guessing.
            if (rotation.count !== 1) {
                throw new Error("SESSION_ROTATION_STATE_CHANGED");
            }

            sessionCacheToDelete = session.sessionId;
            await tx.authSession.create({
                data: {
                    userId: user.id,
                    sessionId: nextSessionId,
                    familyId: session.familyId,
                    refreshTokenHash: hashRefreshToken(nextRefreshToken),
                    sessionVersion: user.sessionVersion,
                    expiresAt,
                    ip: nextIp,
                    userAgent: session.userAgent,
                },
            });

            const accessToken = await createAccessToken({
                userId: user.id,
                role: user.role,
                sessionId: nextSessionId,
                sessionVersion: user.sessionVersion,
            });

            return {
                status: "rotated",
                sessionId: nextSessionId,
                familyId: session.familyId,
                refreshToken: nextRefreshToken,
                accessToken,
                expiresAt,
            };
        },
        {
            maxWait: 10_000,
            timeout: 15_000,
        }
    );

    if (familyCacheToDelete) {
        await deleteFamilySessionCache(familyCacheToDelete);
    } else if (sessionCacheToDelete) {
        await deleteSessionCache(sessionCacheToDelete);
    }

    return result;
}

export async function revokeSession(sessionId: string): Promise<void> {
    await prisma.authSession.updateMany({
        where: {
            sessionId,
            revokedAt: null,
        },
        data: { revokedAt: new Date() },
    });
    await deleteSessionCache(sessionId);
}

/**
 * Signs out the device that holds this token. The whole family is revoked so a
 * refresh that commits just before the logout cannot leave its successor usable.
 */
export async function revokeRefreshSession(refreshToken: string): Promise<void> {
    const session = await prisma.authSession.findUnique({
        where: {
            refreshTokenHash: hashRefreshToken(refreshToken),
        },
        select: {
            familyId: true,
        },
    });
    if (!session) return;

    await prisma.authSession.updateMany({
        where: {
            familyId: session.familyId,
            revokedAt: null,
        },
        data: { revokedAt: new Date() },
    });
    await deleteFamilySessionCache(session.familyId);
}

export async function revokeAllUserSessions(userId: number): Promise<void> {
    await prisma.authSession.updateMany({
        where: {
            userId,
            revokedAt: null,
        },
        data: { revokedAt: new Date() },
    });
    await deleteUserSessionCache(userId);
}
