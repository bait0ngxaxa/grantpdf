import { Prisma } from "@prisma/client";
import { marker, pages } from "./database.mjs";
import { createChecks } from "./report.mjs";
import { digest, folders, normalize, storageChecks } from "./storage.mjs";

const { sql } = Prisma;
const CAPACITY = 250000;

const historicalAccounts = sql`t.status,CAST(t.storage_used_bytes AS CHAR) AS recorded FROM User t`;
const primaryProjection = (integrity) => sql`${integrity ? sql`
t.fileExtension, (u.deleted_at IS NOT NULL OR u.purge_after IS NOT NULL) AS retiring,
(p.deleted_at IS NOT NULL OR (p.userId <> t.userId AND NOT (p.allowCoOwners AND EXISTS
    (SELECT 1 FROM ProjectCoOwner m WHERE m.projectId=p.id AND m.coOwnerUserId=t.userId)))) AS unauthorized,
` : Prisma.empty}t.userId,u.id AS owner,t.projectId,p.userId AS projectOwner,t.storagePath AS path,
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
                ...(row.fileExtension === undefined ? [] : [row.fileExtension, row.retiring, row.unauthorized]),
                row.marker, row.attempts, row.scheduled, row.attachments, row.parent, row.parentId, row.parentBytes,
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
        fileExtension: row.fileExtension,
        retiring: Boolean(row.retiring),
        unauthorized: Boolean(row.unauthorized),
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
        mtimeNs: found.mtimeNs,
        ctimeNs: found.ctimeNs,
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
 * @param {(records: Iterable<object>) => Promise<void>} [verifySources]
 */
export async function collectEvidence(read, options, signal, capacity = CAPACITY, verifySources) {
    const checks = createChecks({ mode: "deep", sampleLimit: 0 });
    const users = new Map();
    const records = new Map();
    const unreferenced = new Map();
    const directories = Object.fromEntries(
        folders.map((folder) => [folder, { verification: "UNVERIFIED", traversed: false }]),
    );
    const incomplete = [];
    const accounts = options.integrity ? sql`t.status FROM User t` : historicalAccounts;
    const primaries = primaryProjection(options.integrity);
    const late = { records: [], accounts: new Set() };
    let capacityExceeded = false;

    const checkCapacity = (size) => {
        if (size > capacity) {
            capacityExceeded = true;
            throw Error("capacity");
        }
    };
    const bounded = (map, key, value) => {
        if (!map.has(key)) checkCapacity(map.size + 1);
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
            record: (row, found) => {
                if (verifySources && !/^-?\d+$/.test(String(row.bytes))) throw Error();
                bounded(records, recordKey(row), toRecord(row, found));
            },
            unreferenced: (folder, file) => bounded(unreferenced, file.key, { ...file, folder }),
            directory: (folder, verification, traversed) => {
                directories[folder] = { verification, traversed };
            },
        },
    );

    // Accounts are read first and last, so an upload or deletion in between shows.
    const accountsRead = await phase("accounts", async () => {
        for await (const rows of scan(accounts))
            for (const { id, status, recorded } of rows)
                bounded(users, id, {
                    id,
                    status,
                    ...(options.integrity ? {} : { recorded: recorded === null ? null : BigInt(recorded) }),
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

    // Quota dependencies and physical path membership can change independently.
    const touched = new Map();
    function touch(path, physical) {
        if (!path) return;
        bounded(touched, path, physical || touched.get(path) === true);
        unreferenced.delete(digest(path));
    }
    function invalidate(id, membershipChanged) {
        const user = users.get(id);
        if (!user) return;
        user.changed = true;
        user.membershipChanged ||= membershipChanged;
    }
    let referencesSeen = 0;
    let invalidReference = false;
    let accessFailed = false;
    async function compare(projection, prefix) {
        const revisit = (row, now) => {
            const key = recordKey(row);
            const record = records.get(key);
            const { path = null, error } = normalize(row.path);
            if (error) invalidReference = true;
            const current = { userId: row.userId, projectId: row.projectId };
            if (!record) {
                late.records.push(current);
                invalidate(row.userId, true);
                touch(path, true);
                return;
            }
            record.revisited = true;
            const moved = path !== record.path;
            if (record.fingerprint !== fingerprint(row) || (record.ownerExists && !users.has(record.userId))) {
                record.current = current;
                const membership = moved || row.userId !== record.userId || row.state !== record.state;
                invalidate(row.userId, membership);
                invalidate(record.userId, membership);
                if (moved) touch(path, true);
            }
            if (now.error && now.error !== "missing") accessFailed = true;
            const physical = moved || (record.path !== null && record.error !== "directoryUnavailable" &&
                ((now.error ?? null) !== record.error || (!now.error &&
                    (now.size !== record.size || now.links !== record.links || now.identity !== record.identity ||
                        (verifySources && (now.mtimeNs !== record.mtimeNs || now.ctimeNs !== record.ctimeNs))))));
            record.changed = Boolean(record.current) || physical;
            if (record.changed) touch(record.path, physical);
        };
        for await (const rows of scan(projection)) {
            referencesSeen += rows.length;
            checkCapacity(referencesSeen);
            for (let i = 0; i < rows.length; i += options.concurrency) {
                signal.throwIfAborted();
                const chunk = rows.slice(i, i + options.concurrency);
                const observations = await Promise.all(chunk.map((row) => {
                    const path = records.get(recordKey(row))?.path;
                    return path ? disk.current(path) : {};
                }));
                chunk.forEach((row, index) => revisit(row, observations[index]));
            }
        }
        for (const [key, record] of records) {
            if (!key.startsWith(prefix) || record.revisited) continue;
            record.changed = true;
            invalidate(record.userId, true);
            touch(record.path, true);
        }
    }
    // Skipped after a failed read: everything is already inconclusive then.
    const settled = accountsRead && primariesRead && attachmentsRead && storageRead;
    if (settled && verifySources) await phase("checksum", () => verifySources(records.values()));
    const revalidated =
        settled &&
        (await phase("revalidation", async () => {
            await compare(primaries, "P");
            await compare(attachments, "A");
            let accountsSeen = 0;
            for await (const rows of scan(accounts))
                for (const { id, status, recorded } of rows) {
                    checkCapacity(++accountsSeen);
                    const user = users.get(id);
                    if (!user) late.accounts.add(id);
                    else {
                        user.revisited = true;
                        user.balanceChanged = !options.integrity && String(user.recorded) !== String(recorded);
                        user.changed ||= user.status !== status || user.balanceChanged;
                    }
                }
            for (const user of users.values()) if (!user.revisited) user.changed = user.balanceChanged = true;
        }));
    if (accessFailed) incomplete.push("physicalRevalidation");
    // One changed reference unsettles every other reference to the same path.
    for (const record of records.values()) {
        record.changed ||= touched.has(record.path);
        record.physicalUnknown = !revalidated || touched.get(record.path) === true ||
            record.path === null || directories[record.path.split("/")[0]].verification === "UNVERIFIED" ||
            (record.error !== null && record.error !== "missing") || record.links > 1;
        if (record.changed) invalidate(record.userId, false);
    }

    const tracking = checks.D08.metrics;
    capacityExceeded ||= tracking.capacityExceeded;
    if (capacityExceeded) incomplete.push("capacity");
    const referencesComplete = tracking.referenceCoverageComplete && !invalidReference && !capacityExceeded;
    if (accountsRead && storageRead && !referencesComplete && !capacityExceeded)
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
            referencesComplete,
            physicalComplete: referencesComplete && checks.D09.metrics.physicalBytesComplete === true && !accessFailed,
            revalidationComplete: revalidated,
            capacity,
            capacityExceeded,
            directories,
            incomplete,
        },
    };
}
