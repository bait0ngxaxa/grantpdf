import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import * as reconciliation from "@/lib/services/fileService/reconciliation";
import { purgeDeletedUsers } from "@/lib/services/userService/purge";
import type { PurgeSchedule } from "@/lib/services/userService/purgeCandidates";
import { createUser, injectFaults, removeDeletedAccounts, removeFixtures, waitForStatement } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);
const now = new Date("2026-01-01T00:00:00Z");

beforeAll(removeDeletedAccounts);
beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
    vi.restoreAllMocks();
    await removeFixtures();
});
afterAll(async () => prisma.$disconnect());

function dueUser(minute = 0) {
    const purgeAfter = new Date(Date.UTC(2025, 0, 1, 0, minute));
    return createUser({ status: "deleted", deletedAt: new Date("2024-12-01Z"), purgeAfter });
}
async function sharedUser(minute = 0) {
    const id = await dueUser(minute);
    const project = await prisma.project.create({ data: { userId: id, name: "shared" } });
    await prisma.projectCoOwner.create({ data: { projectId: project.id, coOwnerUserId: await createUser() } });
    return id;
}
/** Separate rotation state, as another process or a restarted one would have. */
const newSchedule = (): PurgeSchedule => ({ last: null });
const audits = (id: number) =>
    prisma.auditLog.count({ where: { action: "USER_PURGE", targetId: String(id), outcome: "success" } });
async function visit(schedule: PurgeSchedule, runs: number, limit = 1) {
    const visited: (number | undefined)[] = [];
    for (let run = 0; run < runs; run++) {
        await purgeDeletedUsers({ now, limit, schedule });
        visited.push(schedule.last?.id);
    }
    return visited;
}
const exists = async (id: number) => (await prisma.user.count({ where: { id } })) === 1;

it("reaches an eligible account behind a full page of blocked accounts", async () => {
    await sharedUser(0);
    await sharedUser(1);
    const eligible = await dueUser(2);
    for (let run = 0; run < 2; run++) await purgeDeletedUsers({ now, limit: 2 });
    expect(await exists(eligible)).toBe(false);
});

it("blames the quota, not a shared project, when only the balance is wrong", async () => {
    const id = await createUser({ status: "deleted", deletedAt: now, purgeAfter: now, storageUsedBytes: BigInt(9) });
    const result = await purgeDeletedUsers({ now });
    expect(result.blockedBySharedProjects).toBe(0);
    expect(await exists(id)).toBe(true);
});

it("reports a committed purge although the cache fails afterwards", async () => {
    const cache = await import("@/lib/services/dashboardStatsCache");
    vi.spyOn(cache, "invalidateDashboardStats").mockRejectedValue(new Error("CACHE_DOWN"));
    const id = await dueUser();
    await expect(purgeDeletedUsers({ now })).resolves.toMatchObject({ purged: 1, failed: 0 });
    expect(await exists(id)).toBe(false);
});

it("does not count an account that another worker already purged as a failure", async () => {
    await dueUser();
    const results = await Promise.all([purgeDeletedUsers({ now }), purgeDeletedUsers({ now })]);
    expect(results.map((r) => r.purged).sort()).toEqual([0, 1]);
    expect(results.map((r) => r.failed)).toEqual([0, 0]);
});

it("visits every account in order, wraps around and purges one that becomes eligible", async () => {
    const [a, b, c] = [await sharedUser(0), await sharedUser(1), await sharedUser(2)];
    const schedule = newSchedule();
    expect(await visit(schedule, 5)).toEqual([a, b, c, a, b]);
    await prisma.projectCoOwner.deleteMany({ where: { project: { userId: a } } });
    expect(await visit(schedule, 2)).toEqual([c, a]);
    expect(await exists(a)).toBe(false);
});

it("orders equal timestamps by id without skipping or repeating", async () => {
    const ids = [await sharedUser(), await sharedUser(), await sharedUser(), await sharedUser(), await sharedUser()];
    const schedule = newSchedule();
    expect(await visit(schedule, 5)).toEqual(ids);
    expect(await visit(schedule, 3, 2)).toEqual([ids[1], ids[3], ids[0]]);
});

it("separates accounts that differ only below a millisecond", async () => {
    const [a, b, c] = [await sharedUser(), await sharedUser(), await sharedUser()];
    // Reversed against the ids, so ordering by a truncated value would be visible.
    for (const [id, fraction] of [[c, "000100"], [b, "000101"], [a, "000900"]] as const) {
        await prisma.$executeRaw`UPDATE User SET purge_after = ${`2025-01-01 00:00:00.${fraction}`} WHERE id = ${id}`;
    }
    expect(await visit(newSchedule(), 7)).toEqual([c, b, a, c, b, a, c]);
});

it("continues after the account it stopped at was deleted", async () => {
    const [a, b, c] = [await dueUser(0), await sharedUser(1), await dueUser(2)];
    const schedule = newSchedule();
    expect(await visit(schedule, 3)).toEqual([a, b, c]);
    expect([await exists(a), await exists(b), await exists(c)]).toEqual([false, true, false]);
    expect(await visit(schedule, 1)).toEqual([b]);
});

it("picks up accounts that become due on either side of the current position", async () => {
    const [a, b] = [await sharedUser(5), await sharedUser(10)];
    const schedule = newSchedule();
    expect(await visit(schedule, 1)).toEqual([a]);
    const [later, earlier] = [await dueUser(20), await dueUser(1)];
    expect(await visit(schedule, 3)).toEqual([b, later, earlier]);
    expect([await exists(later), await exists(earlier)]).toEqual([false, false]);
});

it("respects scan and processing budgets and reports the backlog", async () => {
    await sharedUser(0);
    const eligible = [await dueUser(1), await dueUser(2), await dueUser(3)];
    const schedule = newSchedule();
    expect(await purgeDeletedUsers({ now, limit: 4, processLimit: 1, schedule })).toMatchObject({
        scanned: 2, processed: 1, purged: 1, blockedBySharedProjects: 1,
        scanBudgetExhausted: false, moreCandidates: true, oldestDueAgeSeconds: 365 * 86400,
    });
    expect(await purgeDeletedUsers({ now, limit: 1, schedule })).toMatchObject({
        scanned: 1, processed: 1, purged: 1, scanBudgetExhausted: true, moreCandidates: true,
    });
    expect(await Promise.all(eligible.map(exists))).toEqual([false, false, true]);
    expect(await purgeDeletedUsers({ now, limit: 2, schedule })).toMatchObject({
        scanned: 2, purged: 1, scanBudgetExhausted: false, moreCandidates: false,
    });
});

it("finishes at once without due accounts and never selects the others", async () => {
    await createUser();
    const waiting = await createUser({ status: "deleted", deletedAt: now, purgeAfter: new Date(now.getTime() + 1) });
    const schedule = newSchedule();
    expect(await purgeDeletedUsers({ now, schedule })).toMatchObject({
        scanned: 0, processed: 0, moreCandidates: false, oldestDueAgeSeconds: null,
    });
    expect(schedule.last).toBeNull();
    expect(await exists(waiting)).toBe(true);
});

it("restarts from the oldest account because progress is kept in memory only", async () => {
    const [a, b] = [await sharedUser(0), await dueUser(1)];
    expect(await visit(newSchedule(), 1)).toEqual([a]);
    expect(await visit(newSchedule(), 1)).toEqual([a]);
    expect(await exists(b)).toBe(true);
    // One process that lives for a second run makes progress again.
    expect(await visit(newSchedule(), 2)).toEqual([a, b]);
    expect(await exists(b)).toBe(false);
});

it("rolls back with its audit and lets other accounts pass a failing one", async () => {
    const [broken, healthy] = [await dueUser(0), await dueUser(1)];
    injectFaults({
        "auditLog.create": async (run, args) => {
            if ((args.data as { targetId?: string }).targetId === String(broken)) throw new Error("AUDIT_DOWN");
            return run(args);
        },
    });
    const schedule = newSchedule();
    expect(await visit(schedule, 2)).toEqual([broken, healthy]);
    expect([await exists(broken), await audits(broken)]).toEqual([true, 0]);
    expect([await exists(healthy), await audits(healthy)]).toEqual([false, 1]);
    expect(await purgeDeletedUsers({ now, schedule })).toMatchObject({ scanned: 1, failed: 1, purged: 0 });
});

it("writes one audit when a timer run and an API run take the same account", async () => {
    const id = await dueUser();
    const runs: ReturnType<typeof purgeDeletedUsers>[] = [];
    await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
        runs.push(purgeDeletedUsers({ now, schedule: newSchedule() }));
        await waitForStatement("FROM User WHERE id", "FOR UPDATE");
        runs.push(purgeDeletedUsers({ now, schedule: newSchedule() }));
    });
    const results = await Promise.all(runs);
    expect(results.map((r) => r.purged + r.alreadyPurged + (r.scanned === 0 ? 1 : 0))).toEqual([1, 1]);
    expect(results.reduce((sum, r) => sum + r.purged, 0)).toBe(1);
    expect(results.map((r) => r.failed)).toEqual([0, 0]);
    expect([await exists(id), await audits(id)]).toEqual([false, 1]);
});

const later = new Date("2026-02-01Z");
const changes = {
    "a postponed deadline": ["noLongerEligible", (id: number) =>
        prisma.user.update({ where: { id }, data: { purgeAfter: later } })],
    "a restored account": ["noLongerEligible", (id: number) =>
        prisma.user.update({ where: { id }, data: { status: "active", deletedAt: null, purgeAfter: null } })],
    "inconsistent timestamps": ["noLongerEligible", (id: number) =>
        prisma.user.update({ where: { id }, data: { deletedAt: now } })],
    "a new co-owner": ["blockedBySharedProjects", async (id: number) =>
        prisma.project.create({ data: { userId: id, name: "late", coOwners: { create: { coOwnerUserId: await createUser() } } } })],
    "an own membership": ["blockedBySharedProjects", async (id: number) =>
        prisma.project.create({ data: { userId: await createUser(), name: "late", coOwners: { create: { coOwnerUserId: id } } } })],
    "an unexplained balance": ["blockedByQuota", (id: number) =>
        prisma.user.update({ where: { id }, data: { storageUsedBytes: BigInt(1) } })],
} as const;
it.each(Object.entries(changes))("rechecks %s right before the hard delete", async (_name, [counter, change]) => {
    const id = await dueUser();
    const run = reconciliation.reconcileDeletingFiles;
    const spy = vi.spyOn(reconciliation, "reconcileDeletingFiles").mockImplementationOnce(async (options) => {
        const result = await run(options);
        await change(id);
        return result;
    });
    const result = await purgeDeletedUsers({ now, schedule: newSchedule() });
    expect(spy).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ scanned: 1, processed: 1, purged: 0, failed: 0, [counter]: 1 });
    expect([await exists(id), await audits(id)]).toEqual([true, 0]);
});

it("rechecks the lifecycle after waiting for the account lock", async () => {
    const id = await dueUser();
    const { run } = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM User WHERE id = ${id} FOR UPDATE`;
        const run = purgeDeletedUsers({ now, schedule: newSchedule() });
        await waitForStatement("FROM User WHERE id", "FOR UPDATE");
        await tx.user.update({ where: { id }, data: { purgeAfter: later } });
        return { run };
    });
    expect(await run).toMatchObject({ scanned: 1, noLongerEligible: 1, purged: 0 });
    expect(await exists(id)).toBe(true);
});

it("reports an account above the file limit and moves on", async () => {
    const [large, next] = [await dueUser(0), await dueUser(1)];
    await prisma.userFile.createMany({
        data: Array.from({ length: 501 }, (_, i) => ({
            userId: large, originalFileName: "fixture", fileExtension: "pdf", storagePath: `documents/limit-${i}`,
        })),
    });
    expect(await purgeDeletedUsers({ now, schedule: newSchedule() })).toMatchObject({
        scanned: 2, blockedBySafetyLimit: 1, purged: 1,
    });
    expect(await prisma.userFile.count({ where: { userId: large, deletionStatus: "active" } })).toBe(501);
    expect(await exists(next)).toBe(false);
});
