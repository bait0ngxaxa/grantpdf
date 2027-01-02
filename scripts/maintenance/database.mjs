import { Prisma, PrismaClient } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import { basename } from "node:path";
import { connection, withReader } from "../diagnostics/reader.mjs";
import { normalize } from "../diagnostics/storage.mjs";
import { FILE_UPLOAD } from "../../lib/shared/constants/upload.ts";
import { check, hash, directories, verifyFile, verifyCopy } from "./files.mjs";

const { sql, empty } = Prisma;

const allowed = new Map([
    ["User", []],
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
    const [row] = await read(sql`SELECT VERSION() AS version, @@server_uuid AS serverId, DATABASE() AS dbName,
        @@global.read_only AS replica, @@global.innodb_flush_log_at_trx_commit AS durable`);
    check(row.serverId && row.dbName && Number(row.replica) === 0 && Number(row.durable) === 1, "INVALID_TARGET");
    const version = /^8\.(\d+)\.(\d+)/.exec(row.version);
    check(version && (+version[1] > 0 || +version[2] >= 22), "UNSUPPORTED_MYSQL");
    const tables = await read(sql`SELECT TABLE_NAME AS name FROM information_schema.TABLES
        WHERE TABLE_SCHEMA=DATABASE() AND ENGINE='InnoDB'`);
    const engines = new Set(tables.map(t => t.name));
    check([...allowed.keys()].every(name => engines.has(name)), "NON_TRANSACTIONAL_TABLE");
    return hash([row.serverId, row.dbName]);
}

// This bounded maintenance job deliberately locks the complete small inventory.
// No consistent reads precede locking reads in the business transaction.
export async function snapshot(read, locked = false) {
    const share = locked ? sql`FOR SHARE` : empty;
    const write = locked ? sql`FOR UPDATE` : empty;
    const users = await read(sql`SELECT id,status,deleted_at,purge_after
        FROM User FORCE INDEX (PRIMARY) ORDER BY id ${share}`);
    const projects = await read(sql`SELECT id,userId,deleted_at,allowCoOwners FROM Project
        FORCE INDEX (PRIMARY) ORDER BY id ${share}`);
    const members = await read(sql`SELECT id,projectId,coOwnerUserId FROM ProjectCoOwner ORDER BY id ${share}`);
    const files = await read(sql`SELECT id,userId,projectId,storagePath,originalFileName,fileExtension,
        CAST(file_size AS CHAR) AS bytes,deletion_status,deletion_attempts,deletion_last_error,deletion_next_attempt_at
        FROM UserFile FORCE INDEX (PRIMARY) ORDER BY id ${write}`);
    const attachments = await read(sql`SELECT id,userFileId,filePath,fileName,fileSize,mimeType
        FROM AttachmentFile FORCE INDEX (PRIMARY) ORDER BY id ${write}`);
    const reports = await read(sql`SELECT id,userId,projectId,fileId FROM ProjectReport ORDER BY id ${share}`);
    return { users, projects, members, files, attachments, reports };
}

export function relative(raw) {
    const { path } = normalize(raw);
    check(path && !raw.includes(":") && path.split("/").length === 2 && !/[. ]$/.test(path));
    return path;
}

export function validateRelations(state, id) {
    const user = state.users.find(u => u.id === id);
    check(user?.status === "active" && !user.deleted_at && !user.purge_after);
    const projects = new Map(state.projects.map(p => [p.id, p]));
    const members = new Set(state.members.filter(m => m.coOwnerUserId === id).map(m => m.projectId));
    const live = new Set();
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
        check(FILE_UPLOAD.ALLOWED_EXTENSIONS.includes("." + f.fileExtension.toLowerCase()), "UNSUPPORTED_TYPE");
    }
    for (const a of state.attachments) {
        if (!live.has(a.userFileId)) continue;
        check(a.fileSize > 0);
    }
}

// Bind only repaired rows, source primaries, existing parents and their relationships.
// snapshot() supplies stable primary-key ordering and omits download timestamps.
export function operationPost(state, { userId, corrections, copies }) {
    const primaryIds = new Set(corrections.map(c => c.id));
    const attachmentIds = new Set();
    for (const copy of copies) {
        primaryIds.add(copy.sourceId);
        primaryIds.add(copy.parent);
        attachmentIds.add(copy.id);
    }
    const files = state.files.filter(f => primaryIds.has(f.id));
    const attachments = state.attachments.filter(a => attachmentIds.has(a.id));
    check(primaryIds.size && files.length === primaryIds.size && attachments.length === copies.length);
    const projectIds = new Set(files.map(f => f.projectId));
    const projects = state.projects.filter(p => projectIds.has(p.id));
    const reports = state.reports.filter(r => primaryIds.has(r.fileId));
    validateRelations({ ...state, files, attachments, projects }, userId);
    // A new reference, even under a historical spelling or deleted row, breaks exclusivity.
    const paths = new Set([...corrections.map(c => relative(c.original)), ...copies.flatMap(c => [c.source, c.path])]);
    const seen = new Set();
    for (const row of [...state.files, ...state.attachments]) {
        const { path } = normalize(row.storagePath ?? row.filePath);
        check(path);
        if (!paths.has(path)) continue;
        check(!seen.has(path));
        seen.add(path);
    }
    check(seen.size === paths.size);
    return hash([files, attachments, reports, projects.map(p => [p.id, p.userId])]);
}

const marker = op => ({ action: "FILE_INTEGRITY_V1", requestId: op.id, targetType: "User",
    targetId: String(op.userId), outcome: "success",
    details: { policy: op.policy, digest: op.digest, binding: op.binding,
        changes: hash([op.database, op.root, op.appUid, op.corrections, op.copies, op.sources, op.post, op.operationPost]) } });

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

async function change(tx, op) {
    const { userId } = op;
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
    check(hash(await snapshot(q => tx.$queryRaw(q), true)) === op.post);
    await tx.auditLog.create({ data: marker(op) });
}

// Each call owns a fresh pool. Reconciliation waits for the previous transaction's
// UserFile and AttachmentFile exclusive range locks before reading audit with FOR SHARE. A timeout is never proof of rollback.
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
            if (done) validateRelations(state, op.userId);
            else await destinations(read, op.copies);
            if (!apply || done) return done;
            await bindings(root, op);
            await change(tx, op);
            await bindings(root, op);
            return true;
        }, { isolationLevel: "RepeatableRead", timeout: 15000 });
    } finally { await client.$disconnect(); }
}
