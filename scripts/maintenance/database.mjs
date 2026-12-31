import { Prisma, PrismaClient } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import { basename } from "node:path";
import { connection, withReader } from "../diagnostics/reader.mjs";
import { normalize } from "../diagnostics/storage.mjs";
import { STORAGE_QUOTA } from "../../lib/shared/constants/storageQuota.ts";
import { check, hash, directories, verifyFile, verifyCopy } from "./files.mjs";

const { sql, empty } = Prisma;

const allowed = new Map([
    ["User", ["storage_used_bytes", "updated_at"]],
    ["UserFile", ["file_size", "updated_at"]],
    ["AttachmentFile", ["filePath", "updated_at"]],
    ["Project", []], ["ProjectCoOwner", []], ["ProjectReport", []], ["audit_logs", []],
]);

function checkGrants(grants, url) {
    const expected = new Set(allowed.keys());
    const schema = new URL(url).pathname.slice(1);
    for (const grant of grants) {
        const line = String(Object.values(grant)[0]).replaceAll("`", "");
        check(!/GRANT OPTION/i.test(line), "INVALID_WRITER");
        if (line.startsWith("GRANT USAGE ON *.* TO ")) continue;
        const match = /^GRANT (.+) ON ([\w-]+)\.(\w+) TO /.exec(line);
        check(match && match[2] === schema && expected.delete(match[3]), "INVALID_WRITER");
        const [, rights, , table] = match;
        const columns = allowed.get(table);
        if (columns.length) {
            const update = /^SELECT, UPDATE \(([^)]+)\)$/.exec(rights);
            check(update && isDeepStrictEqual(update[1].split(", ").sort(), [...columns].sort()), "INVALID_WRITER");
        } else check(rights === (table === "audit_logs" ? "SELECT, INSERT" : "SELECT"), "INVALID_WRITER");
    }
    check(!expected.size, "INVALID_WRITER");
}
export function credentials(env, write) {
    const reader = connection(env.DIAGNOSTICS_DATABASE_URL);
    if (!write) return { reader };
    const writer = connection(env.STORAGE_REPAIR_DATABASE_URL);
    const a = new URL(reader), b = new URL(writer);
    check(a.host === b.host && a.pathname === b.pathname && a.username !== b.username &&
        /^[a-zA-Z0-9_]+$/.test(b.username) && b.username.toLowerCase() !== "root", "INVALID_WRITER");
    return { reader, writer };
}

export async function target(read) {
    const [row] = await read(sql`SELECT @@server_uuid AS serverId, DATABASE() AS dbName,
        @@global.read_only AS replica, @@global.innodb_flush_log_at_trx_commit AS durable`);
    check(row.serverId && row.dbName && Number(row.replica) === 0 && Number(row.durable) === 1, "INVALID_TARGET");
    return hash([row.serverId, row.dbName]);
}

// This bounded maintenance job deliberately locks the complete small inventory.
// No consistent reads precede locking reads in the business transaction.
export async function snapshot(read, locked = false) {
    const share = locked ? sql`FOR SHARE` : empty;
    const users = await read(sql`SELECT id,status,deleted_at,purge_after,CAST(storage_used_bytes AS CHAR) AS quota
        FROM User FORCE INDEX (PRIMARY) ORDER BY id ${locked ? sql`FOR UPDATE` : empty}`);
    const projects = await read(sql`SELECT id,userId,deleted_at,allowCoOwners FROM Project
        FORCE INDEX (PRIMARY) ORDER BY id ${share}`);
    const members = await read(sql`SELECT id,projectId,coOwnerUserId FROM ProjectCoOwner ORDER BY id ${share}`);
    const files = await read(sql`SELECT id,userId,projectId,storagePath,originalFileName,fileExtension,
        CAST(file_size AS CHAR) AS bytes,deletion_status,deletion_attempts,deletion_last_error,deletion_next_attempt_at
        FROM UserFile FORCE INDEX (PRIMARY) ORDER BY id ${share}`);
    const attachments = await read(sql`SELECT id,userFileId,filePath,fileName,fileSize,mimeType
        FROM AttachmentFile FORCE INDEX (PRIMARY) ORDER BY id ${share}`);
    const reports = await read(sql`SELECT id,userId,projectId,fileId FROM ProjectReport ORDER BY id ${share}`);
    return { users, projects, members, files, attachments, reports };
}

export function relative(raw) {
    const { path } = normalize(raw);
    check(path && !raw.includes(":") && path.split("/").length === 2 && !/[. ]$/.test(path));
    return path;
}

export function usage(state, id) {
    const user = state.users.find(u => u.id === id);
    check(user?.status === "active" && !user.deleted_at && !user.purge_after);
    const projects = new Map(state.projects.map(p => [p.id, p]));
    const members = new Set(state.members.filter(m => m.coOwnerUserId === id).map(m => m.projectId));
    const live = new Set();
    let total = 0n;
    for (const f of state.files) {
        if (f.userId !== id || f.deletion_status === "deleted") continue;
        check(f.deletion_status === "active" && !f.deletion_attempts && f.deletion_last_error === null &&
            !f.deletion_next_attempt_at && BigInt(f.bytes) > 0n);
        if (f.projectId !== null) {
            const p = projects.get(f.projectId);
            check(p && !p.deleted_at, "PROJECT_UNAVAILABLE");
            check(p.userId === id || (p.allowCoOwners && members.has(p.id)), "PROJECT_MEMBERSHIP_REQUIRED");
        }
        live.add(f.id);
        total += BigInt(f.bytes);
    }
    for (const a of state.attachments) {
        if (!live.has(a.userFileId)) continue;
        check(a.fileSize > 0);
        total += BigInt(a.fileSize);
    }
    check(total <= STORAGE_QUOTA.MAX_BYTES, "OVER_QUOTA");
    return String(total);
}

const marker = op => ({ action: "STORAGE_REPAIR_A2", requestId: op.id, targetType: "User",
    targetId: String(op.userId), outcome: "success",
    details: { policy: op.policy, digest: op.digest, binding: op.binding, before: op.before, after: op.after,
        changes: hash([op.corrections, op.copies, op.post]) } });

async function committed(read, op, lock) {
    const rows = await read(sql`SELECT action,request_id AS requestId,target_type AS targetType,
        target_id AS targetId,outcome,details FROM audit_logs WHERE request_id=${op.id} ${lock}`);
    if (!rows.length) return false;
    check(rows.length === 1 && isDeepStrictEqual(rows[0], marker(op)), "MARKER_CONFLICT");
    return true;
}

export async function inspectMarker(url, op) {
    const controller = new AbortController();
    const found = await withReader(url, controller.signal, async read => {
        check(await target(read) === op.database, "WRONG_DATABASE");
        return committed(read, op, empty);
    }, () => controller.abort());
    controller.signal.throwIfAborted();
    return found ? "PRESENT" : "NOT_OBSERVED";
}

async function bindings(root, op) {
    check(await directories(root) === op.root);
    for (const ref of op.sources) await verifyFile(root, ref, false);
    for (const copy of op.copies) await verifyCopy(root, copy, op.appUid, false);
}

// publishFile reserves a UUID basename across both tables, including deleted
// rows and historical path spellings. Use MySQL's column collation here too.
async function destinations(read, copies) {
    if (!copies.length) return;
    const names = copies.map(copy => basename(copy.path));
    const files = Prisma.join(names.map(name => sql`LOCATE(${name},storagePath)>0`), " OR ");
    const attachments = Prisma.join(names.map(name => sql`LOCATE(${name},filePath)>0`), " OR ");
    check(!(await read(sql`SELECT id FROM UserFile WHERE ${files} LIMIT 1 FOR SHARE`)).length &&
        !(await read(sql`SELECT id FROM AttachmentFile WHERE ${attachments} LIMIT 1 FOR SHARE`)).length,
    "DESTINATION_CONFLICT");
}

async function change(tx, state, op) {
    const { userId, before, after } = op;
    for (const item of op.corrections) {
        const result = await tx.userFile.updateMany({
            where: { id: item.id, userId, fileSize: 0n, deletionStatus: "active", storagePath: item.original },
            data: { fileSize: BigInt(item.size) },
        });
        check(result.count === 1);
    }
    for (const copy of op.copies) {
        const result = await tx.attachmentFile.updateMany({
            where: { id: copy.id, userFileId: copy.parent, filePath: copy.original },
            data: { filePath: "storage/" + copy.path },
        });
        check(result.count === 1);
    }
    const current = await snapshot(q => tx.$queryRaw(q), true);
    check(usage(current, userId) === after && state.users.find(u => u.id === userId)?.quota === before);
    if (before !== after) {
        const result = await tx.user.updateMany({
            where: { id: userId, status: "active", deletedAt: null, storageUsedBytes: BigInt(before) },
            data: { storageUsedBytes: BigInt(after) },
        });
        check(result.count === 1);
    }
    check(hash(await snapshot(q => tx.$queryRaw(q), true)) === op.post);
    await tx.auditLog.create({ data: marker(op) });
}

// Each call owns a fresh pool. Reconciliation waits for the previous transaction's
// User locks before reading audit with FOR SHARE. A timeout is never proof of rollback.
export async function transaction(url, root, op, apply = false) {
    const client = new PrismaClient({ datasourceUrl: url, log: [], errorFormat: "minimal" });
    try {
        return await client.$transaction(async tx => {
            const read = q => tx.$queryRaw(q);
            check(await target(read) === op.database, "WRONG_DATABASE");
            checkGrants(await read(sql`SHOW GRANTS`), url);
            const state = await snapshot(read, true);
            const done = await committed(read, op, sql`FOR SHARE`);
            check(hash(state) === (done ? op.post : op.pre), done ? "COMMITTED_UNVERIFIED" : "STATE_CONFLICT");
            if (done) check(usage(state, op.userId) === op.after);
            else await destinations(read, op.copies);
            if (!apply || done) return done;
            await bindings(root, op);
            await change(tx, state, op);
            await bindings(root, op);
            return true;
        }, { isolationLevel: "RepeatableRead", timeout: 15000 });
    } finally { await client.$disconnect(); }
}
