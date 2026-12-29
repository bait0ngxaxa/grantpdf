import type { Prisma } from "@prisma/client";

/**
 * The account's schedule as MySQL sees it. A JavaScript Date drops the last
 * three digits of TIMESTAMP(6), so `ordered` and `due` must never be derived
 * from Date values.
 */
export interface AccountLifecycle {
    status: string;
    storageUsedBytes: bigint;
    /** Neither deleted_at nor purge_after is set. */
    unscheduled: boolean;
    /** Both are set and deleted_at <= purge_after. */
    ordered: boolean;
    /** Both are set and purge_after <= now. */
    due: boolean;
    /** purge_after rounded up to a millisecond, so a retry is never early. */
    resumeAt: Date | null;
}

interface LifecycleRow {
    status: string;
    storageUsedBytes: bigint;
    unscheduled: bigint | number;
    ordered: bigint | number;
    due: bigint | number;
    purgeAfter: Date | null;
    fractional: bigint | number;
}

/**
 * Call inside the deletion transaction once the user row is locked. FOR UPDATE
 * takes no further lock then, but always reads the current row instead of the
 * transaction's REPEATABLE READ snapshot.
 */
export async function readAccountLifecycle(
    tx: Pick<Prisma.TransactionClient, "$queryRaw">,
    userId: number,
    now: Date,
): Promise<AccountLifecycle | null> {
    const [row] = await tx.$queryRaw<LifecycleRow[]>`
        SELECT status, storage_used_bytes AS storageUsedBytes, purge_after AS purgeAfter,
        deleted_at IS NULL AND purge_after IS NULL AS unscheduled,
        COALESCE(deleted_at <= purge_after, 0) AS ordered,
        COALESCE(deleted_at IS NOT NULL AND purge_after <= ${now}, 0) AS due,
        COALESCE(MICROSECOND(purge_after) % 1000 <> 0, 0) AS fractional
        FROM User WHERE id = ${userId} FOR UPDATE`;
    if (!row) return null;
    return {
        status: row.status,
        storageUsedBytes: row.storageUsedBytes,
        unscheduled: Boolean(row.unscheduled),
        ordered: Boolean(row.ordered),
        due: Boolean(row.due),
        resumeAt: row.purgeAfter &&
            new Date(row.purgeAfter.getTime() + (row.fractional ? 1 : 0)),
    };
}
