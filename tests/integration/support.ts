import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import { expect, vi } from "vitest";
import { prisma } from "@/lib/server/db";

type Tx = Prisma.TransactionClient;
type Call = (args: Record<string, unknown>) => Promise<unknown>;
/** Replaces one model call, keyed like "auditLog.create", inside real transactions. */
export type Faults = Record<string, (run: Call, args: Record<string, unknown>) => Promise<unknown>>;

export function injectFaults(faults: Faults): void {
    const begin = prisma.$transaction.bind(prisma) as (
        callback: (tx: Tx) => Promise<unknown>,
    ) => Promise<unknown>;
    const wrap = (tx: Tx): Tx =>
        new Proxy(tx, {
            get(target, model) {
                const delegate: unknown = Reflect.get(target, model);
                if (typeof model !== "string" || typeof delegate !== "object" || !delegate) {
                    return delegate;
                }
                return new Proxy(delegate, {
                    get(methods, name) {
                        const method: Call = Reflect.get(methods, name);
                        const fault = faults[`${model}.${String(name)}`];
                        return fault
                            ? (args: Record<string, unknown>) => fault((next) => method(next), args)
                            : method;
                    },
                });
            },
        });
    vi.spyOn(prisma, "$transaction").mockImplementation(((
        callback: (tx: Tx) => Promise<unknown>,
    ) => begin((tx) => callback(wrap(tx)))) as never);
}

const createdUsers: number[] = [];

/** Other suites inspect the whole database, so each test removes its own rows. */
export async function removeFixtures(): Promise<void> {
    const userId = { in: createdUsers.splice(0) };
    await prisma.notificationEvent.deleteMany({ where: { project: { userId } } });
    await prisma.user.deleteMany({ where: { id: userId } });
}

/**
 * Suites that count purge results need a database without due accounts, but
 * others leave some behind. Files run one at a time on a disposable database.
 */
export async function removeDeletedAccounts(): Promise<void> {
    await prisma.user.deleteMany({ where: { status: "deleted" } });
}

export async function createUser(data: Partial<Prisma.UserUncheckedCreateInput> = {}): Promise<number> {
    const { id } = await prisma.user.create({
        data: { name: "fixture", email: `${randomUUID()}@example.invalid`, password: "disabled", ...data },
    });
    createdUsers.push(id);
    return id;
}

/**
 * Holds the project row until every started operation is waiting for it, then
 * optionally commits a change of its own first. This proves the operations
 * overlap instead of hoping that Promise.all interleaves them.
 */
export async function overlapOnProject<T>(
    projectId: number,
    operations: (() => Promise<T>)[],
    change: (tx: Tx) => Promise<unknown> = async () => undefined,
): Promise<PromiseSettledResult<T>[]> {
    let settled = 0;
    let started: Promise<PromiseSettledResult<T>[]> | undefined;
    await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM Project WHERE id = ${projectId} FOR UPDATE`;
        started = Promise.allSettled(
            operations.map((operation) => operation().finally(() => (settled += 1))),
        );
        await delay(400);
        expect(settled).toBe(0);
        await change(tx);
    });
    if (!started) throw new Error("Operations did not start");
    return started;
}

/**
 * Waits until another connection is executing a matching statement. Call it
 * while holding the lock that statement needs: it is then blocked, not merely
 * slow, so no fixed delay is involved.
 */
export async function waitForStatement(...fragments: string[]): Promise<void> {
    const pattern = `%${fragments.join("%")}%`;
    await vi.waitFor(
        async () => {
            const rows = await prisma.$queryRaw<{ id: bigint }[]>`
                SELECT ID AS id FROM information_schema.PROCESSLIST
                WHERE ID <> CONNECTION_ID() AND DB = DATABASE()
                AND COMMAND <> 'Sleep' AND INFO LIKE ${pattern}`;
            expect(rows).toHaveLength(1);
        },
        { timeout: 4000, interval: 20 },
    );
}

/** Everything one project mutation may write. Compare before and after a failure. */
export async function projectState(projectId: number) {
    const [project, reports, events, audits] = await Promise.all([
        prisma.project.findUniqueOrThrow({
            where: { id: projectId },
            include: { coOwners: { orderBy: { id: "asc" } } },
        }),
        prisma.projectReport.findMany({ where: { projectId }, orderBy: { id: "asc" } }),
        prisma.notificationEvent.findMany({
            where: { projectId },
            include: { recipients: { orderBy: { recipientUserId: "asc" } } },
            orderBy: { id: "asc" },
        }),
        prisma.auditLog.findMany({
            where: {
                OR: [
                    { targetType: "project", targetId: String(projectId) },
                    { targetType: "project_report", details: { path: "$.projectId", equals: projectId } },
                ],
            },
            orderBy: { id: "asc" },
        }),
    ]);
    return { project, reports, events, audits };
}

export function recipientsOf(event: { recipients: { recipientUserId: number }[] } | undefined): number[] {
    return (event?.recipients ?? []).map((recipient) => recipient.recipientUserId);
}

export const missingUserId = 2_147_483_647;
