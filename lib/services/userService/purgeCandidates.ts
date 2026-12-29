import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { USER_LIFECYCLE_STATUS } from "@/lib/shared/constants";

export interface PurgeCandidate {
    id: number;
    /** Exact purge_after as epoch seconds with six decimals. Never parse it. */
    position: string;
}

/**
 * Where the next run continues. Held in memory by whoever runs the purge, so
 * each process rotates on its own and starts over after a restart.
 */
export interface PurgeSchedule {
    last: PurgeCandidate | null;
}

export interface PurgePage {
    candidates: PurgeCandidate[];
    more: boolean;
}

/**
 * Selects up to `limit` due accounts by (purge_after, id), continuing after the
 * last visited account and wrapping to the oldest one, each at most once.
 *
 * purge_after keeps microseconds that a JavaScript Date drops, so the position
 * is formatted and compared by MySQL. It is a value, not a row reference, and
 * stays usable once the account it came from has been deleted.
 */
export async function findPurgeCandidates(
    now: Date,
    limit: number,
    last: PurgeCandidate | null,
): Promise<PurgePage> {
    const select = (range: Prisma.Sql, take: number): Promise<PurgeCandidate[]> =>
        prisma.$queryRaw<PurgeCandidate[]>`
            SELECT id, CAST(UNIX_TIMESTAMP(purge_after) AS CHAR) AS position
            FROM User
            WHERE status = ${USER_LIFECYCLE_STATUS.DELETED}
            AND deleted_at IS NOT NULL AND purge_after <= ${now} ${range}
            ORDER BY purge_after, id LIMIT ${take}`;

    // One extra row tells whether anything is left without counting the backlog.
    const take = limit + 1;
    let rows: PurgeCandidate[];
    if (last === null) {
        rows = await select(Prisma.empty, take);
    } else {
        const at = Prisma.sql`FROM_UNIXTIME(CAST(${last.position} AS DECIMAL(20, 6)))`;
        rows = await select(
            Prisma.sql`AND purge_after >= ${at} AND (purge_after > ${at} OR id > ${last.id})`,
            take,
        );
        if (rows.length < take) {
            rows = rows.concat(await select(
                Prisma.sql`AND purge_after <= ${at} AND (purge_after < ${at} OR id <= ${last.id})`,
                take - rows.length,
            ));
        }
    }

    return { candidates: rows.slice(0, limit), more: rows.length > limit };
}
