import { Prisma } from "@prisma/client";
import { marker, pages } from "./database.mjs";
import { createChecks } from "./report.mjs";
import { digest, folders, normalize, storageChecks } from "./storage.mjs";

const { sql } = Prisma;
const CAPACITY = 250000;

const accounts = sql`t.status,CAST(t.storage_used_bytes AS CHAR) AS recorded FROM User t`;
const primaries = sql`t.userId,u.id AS owner,t.projectId,p.userId AS projectOwner,t.storagePath AS path,
t.deletion_status AS state,CAST(t.file_size AS CHAR) AS bytes,${marker(sql`t`)} AS marker,
t.deletion_attempts AS attempts,t.deletion_next_attempt_at IS NOT NULL AS scheduled,
(SELECT COUNT(*) FROM AttachmentFile a WHERE a.userFileId=t.id) AS attachments
FROM UserFile t LEFT JOIN User u ON u.id=t.userId LEFT JOIN Project p ON p.id=t.projectId`;
const attachments = sql`t.userFileId AS parent,f.id AS parentId,CAST(f.file_size AS CHAR) AS parentBytes,
f.userId,u.id AS owner,f.projectId,p.userId AS projectOwner,t.filePath AS path,
f.deletion_status AS state,CAST(t.fileSize AS CHAR) AS bytes,${marker(sql`f`)} AS marker,
f.deletion_attempts AS attempts,f.deletion_next_attempt_at IS NOT NULL AS scheduled,1 AS attachment
FROM AttachmentFile t LEFT JOIN UserFile f ON f.id=t.userFileId
LEFT JOIN User u ON u.id=f.userId LEFT JOIN Project p ON p.id=f.projectId`;

const recordKey = (row) => (row.attachment ? "A" : "P") + row.id;
/** Everything a conclusion depends on. A download only touches updated_at, so that is left out. */
const fingerprint = (row) =>
    digest(
        JSON.stringify(
            [
                row.userId, row.owner, row.projectId, row.projectOwner, row.path, row.state, row.bytes,
                row.marker, row.attempts, row.scheduled, row.attachments, row.parent, row.parentBytes,
            ].map(String),
        ),
    );

function toRecord(row, found) {
    return {
        kind: row.attachment ? "ATTACHMENT" : "PRIMARY",
        id: row.id,
        parentId: row.attachment ? row.parent : null,
        parentExists: !row.attachment || row.parentId !== null,
        userId: row.userId,
        ownerExists: row.owner !== null,
        projectId: row.projectId,
        projectOwnerId: row.projectOwner,
        state: row.state,
        bytes: BigInt(row.bytes),
        parentBytes: row.parentBytes === undefined || row.parentBytes === null ? null : BigInt(row.parentBytes),
        attachments: Number(row.attachments ?? 0),
        marker: row.marker ?? "none",
        attempts: row.attempts,
        scheduled: Boolean(row.scheduled),
        // The exact normalized path groups references. Reports only show a digest of it.
        path: found.path ?? null,
        error: found.error ?? null,
        size: found.error ? null : found.size,
        links: found.links ?? null,
        identity: found.identity ?? null,
        fingerprint: fingerprint(row),
        changed: false,
    };
}

/**
 * Reads every account, reference and reachable file, then reads the database
 * and file metadata a second time. There is no shared snapshot of MySQL and the
 * disk, so whatever differs between the passes is marked as changed. Nothing is
 * concluded here.
 *
 * @param {(statement: import("@prisma/client").Prisma.Sql) => Promise<Record<string, unknown>[]>} read
 * @param {{ root: string, batchSize: number, concurrency: number }} options
 * @param {AbortSignal} signal
 * @param {number} [capacity] Internal test override. The CLI never accepts one.
 */
export async function collectEvidence(read, options, signal, capacity = CAPACITY) {
    const checks = createChecks({ mode: "deep", sampleLimit: 0 });
    const users = new Map();
    const records = new Map();
    const unreferenced = new Map();
    const directories = Object.fromEntries(
        folders.map((folder) => [folder, { verification: "UNVERIFIED", traversed: false }]),
    );
    const incomplete = [];
    const late = { records: 0, accounts: 0 };
    let capacityExceeded = false;

    const bounded = (map, key, value) => {
        if (map.size >= capacity && !map.has(key)) {
            capacityExceeded = true;
            throw Error("capacity");
        }
        map.set(key, value);
    };
    async function phase(name, task) {
        try {
            signal.throwIfAborted();
            await task();
            return true;
        } catch {
            incomplete.push(name);
            return false;
        }
    }
    const scan = (projection) => pages(read, projection, options.batchSize, signal);

    const disk = await storageChecks(
        checks,
        { ...options, mode: "deep", sampleLimit: 0 },
        signal,
        capacity,
        {
            record: (row, found) => bounded(records, recordKey(row), toRecord(row, found)),
            unreferenced: (folder, file) => bounded(unreferenced, file.key, { ...file, folder }),
            directory: (folder, verification, traversed) => {
                directories[folder] = { verification, traversed };
            },
        },
    );

    // Balances are read first and last, so an upload or deletion in between shows.
    const accountsRead = await phase("accounts", async () => {
        for await (const rows of scan(accounts))
            for (const { id, status, recorded } of rows)
                bounded(users, id, {
                    id,
                    status,
                    recorded: recorded === null ? null : BigInt(recorded),
                    changed: false,
                });
    });
    const primariesRead = await phase("primaryReferences", async () => {
        for await (const rows of scan(primaries)) await disk.page(rows);
    });
    const attachmentsRead = await phase("attachmentReferences", async () => {
        for await (const rows of scan(attachments)) await disk.page(rows);
    });
    const storageRead = await phase("storage", () => disk.finish(primariesRead && attachmentsRead));

    const touched = new Set();
    async function compare(projection, prefix) {
        const seen = new Set();
        const revisit = async (row) => {
            const key = recordKey(row);
            seen.add(key);
            const record = records.get(key);
            if (!record) {
                // Created meanwhile. The account and any reference to its path are unsettled.
                late.records++;
                const user = users.get(row.userId);
                if (user) user.changed = true;
                return normalize(row.path).path;
            }
            const now = record.path === null ? {} : await disk.current(record.path);
            record.changed =
                record.fingerprint !== fingerprint(row) ||
                (record.path !== null &&
                    record.error !== "directoryUnavailable" &&
                    ((now.error ?? null) !== record.error ||
                        (!now.error &&
                            (now.size !== record.size ||
                                now.links !== record.links ||
                                now.identity !== record.identity))));
            return record.changed ? normalize(row.path).path : undefined;
        };
        for await (const rows of scan(projection))
            for (let i = 0; i < rows.length; i += options.concurrency) {
                signal.throwIfAborted();
                const chunk = rows.slice(i, i + options.concurrency);
                for (const path of await Promise.all(chunk.map(revisit))) if (path) touched.add(path);
            }
        for (const [key, record] of records)
            if (key.startsWith(prefix) && !seen.has(key)) record.changed = true;
    }
    // Skipped after a failed read: everything is already inconclusive then.
    const settled = accountsRead && primariesRead && attachmentsRead && storageRead;
    const revalidated =
        settled &&
        (await phase("revalidation", async () => {
            await compare(primaries, "P");
            await compare(attachments, "A");
            const seen = new Set();
            for await (const rows of scan(accounts))
                for (const { id, status, recorded } of rows) {
                    seen.add(id);
                    const user = users.get(id);
                    if (!user) late.accounts++;
                    else if (user.status !== status || String(user.recorded) !== String(recorded))
                        user.changed = true;
                }
            for (const user of users.values()) if (!seen.has(user.id)) user.changed = true;
        }));
    // One changed reference unsettles every other reference to the same path.
    for (const record of records.values()) if (record.changed && record.path) touched.add(record.path);
    for (const record of records.values()) if (touched.has(record.path)) record.changed = true;
    for (const path of touched) unreferenced.delete(digest(path));

    const tracking = checks.D08.metrics;
    capacityExceeded ||= tracking.capacityExceeded;
    if (capacityExceeded) incomplete.push("capacity");
    if (accountsRead && storageRead && !tracking.referenceCoverageComplete && !capacityExceeded)
        incomplete.push("unresolvedReferences");
    for (const [folder, { verification, traversed }] of Object.entries(directories)) {
        if (verification === "UNVERIFIED") incomplete.push("directory." + folder);
        else if (!traversed) incomplete.push("traversal." + folder);
    }
    return {
        users,
        records: [...records.values()],
        unreferenced: [...unreferenced.values()],
        late,
        account: disk.account,
        coverage: {
            accountsComplete: accountsRead,
            referencesComplete: tracking.referenceCoverageComplete && !capacityExceeded,
            physicalComplete: checks.D09.metrics.physicalBytesComplete === true,
            revalidationComplete: revalidated,
            capacity,
            capacityExceeded,
            directories,
            incomplete,
        },
        observedDistinctBytes: checks.D09.metrics.observedDistinctReferencedBytes ?? null,
    };
}
