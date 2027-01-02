import { constants } from "node:fs";
import { open, lstat, realpath, link, unlink, rename, statfs, readdir } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { checksum } from "../diagnostics/repairSources.mjs";
import { metadata, digest, folders, normalize } from "../diagnostics/storage.mjs";

export class Stop extends Error {}
export function check(ok, code = "STALE_PLAN") {
    if (!ok) throw new Stop(code);
}
export const json = value => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
export const hash = value => digest(json(value));
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identity = stat => stat.dev + "-" + stat.ino;
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const info = path => lstat(path, { bigint: true });
export const journal = root => join(root, ".a2");

export function runtimeUid(raw) {
    check(raw !== undefined && raw !== "", "APP_UID_REQUIRED");
    check(typeof raw === "string" && /^[1-9]\d{0,9}$/.test(raw) && Number(raw) < 4294967295, "INVALID_APP_UID");
    check(process.platform === "linux", "UNSAFE_ROOT");
    const real = process.getuid(), effective = process.geteuid();
    check(real !== 0 && effective !== 0, "ROOT_REPAIR_FORBIDDEN");
    check(real === Number(raw) && effective === real, "RUNTIME_UID_MISMATCH");
    return real;
}

export async function directories(root) {
    check(process.platform === "linux" && root && resolve(root) === root && root !== "/" &&
        await realpath(root) === root, "UNSAFE_ROOT");
    const ids = [digest(root)];
    for (const path of [root, ...folders.map(f => join(root, f)), journal(root)]) {
        const s = await info(path);
        check(s.isDirectory() && !(s.mode & 2n), "UNSAFE_ROOT");
        if (path === journal(root)) {
            check(s.uid === BigInt(process.getuid()) && !(s.mode & 63n) &&
                s.dev === (await info(join(root, "attachments"))).dev, "UNSAFE_JOURNAL");
        }
        ids.push(identity(s));
    }
    return hash(ids);
}

export async function exclusive(root, task) {
    const dir = await open(root, constants.O_DIRECTORY | flags);
    try {
        // flock(2) belongs to the shared open file description retained by this process.
        check(spawnSync("/usr/bin/flock", ["-n", "3"], {
            stdio: ["ignore", "ignore", "ignore", dir.fd],
        }).status === 0, "BUSY");
        return await task();
    } finally {
        await dir.close();
    }
}

async function sync(path) {
    const file = await open(path, flags);
    try { await file.sync(); } finally { await file.close(); }
}

export async function privateJson(path) {
    return readJson(path);
}

async function readJson(path, prepared) {
    check(resolve(path) === path && await realpath(path) === path, "INVALID_PRIVATE_FILE");
    const file = await open(path, flags);
    try {
        const s = await file.stat({ bigint: true });
        check(s.isFile() && s.uid === BigInt(process.getuid()) && !(s.mode & 63n) &&
            s.size <= 32n * 1024n * 1024n, "INVALID_PRIVATE_FILE");
        if (prepared) check((s.mode & 0o7777n) === 0o600n, "INVALID_JOURNAL");
        const paired = prepared && s.nlink === 2n;
        if (paired) await checkPair(path, prepared, identity(s));
        else check(s.nlink === 1n, "INVALID_PRIVATE_FILE");
        const raw = (await file.readFile("utf8")).trim();
        const data = JSON.parse(raw);
        // The planner and the journal both emit compact JSON. Refuse duplicate object
        // keys, rounded numbers and alternative serializations at this boundary.
        check(JSON.stringify(data) === raw, "INVALID_PRIVATE_FILE");
        return prepared ? { ...data, paired, inode: identity(s) } : data;
    } finally { await file.close(); }
}

const preparedName = path => path + ".prepared.tmp";

async function checkPair(path, tmp, inode) {
    for (const name of [path, tmp]) {
        const s = await info(name);
        check(s.isFile() && identity(s) === inode && s.nlink === 2n &&
            s.uid === BigInt(process.getuid()) && (s.mode & 0o7777n) === 0o600n, "INVALID_JOURNAL");
    }
}

export const journalVersion = 4;
const phases = new Set(["PREPARED", "COPYING", "FILES_PUBLISHED", "DB_COMMITTING",
    "DB_COMMITTED", "VERIFIED", "NEEDS_REVIEW"]);

async function readOperation(path, id) {
    try {
        const { data, seal, paired, inode } = await readJson(path, preparedName(path));
        check(data.id === id && seal === hash(data) && phases.has(data.phase) &&
            (!paired || data.phase === "PREPARED") &&
            data.policy === "FILE_INTEGRITY_V1" && Array.isArray(data.copies) &&
            Array.isArray(data.sources) && Array.isArray(data.corrections) &&
            (data.phase !== "VERIFIED" || (data.committed && data.completed)), "INVALID_JOURNAL");
        check(data.version === journalVersion, "UNSUPPORTED_JOURNAL_VERSION");
        check(/^[a-f0-9]{64}$/.test(data.operationPost), "INVALID_JOURNAL");
        check(data.appUid === process.getuid(), "RUNTIME_UID_MISMATCH");
        return { data, paired, inode };
    } catch (error) {
        if (error instanceof Stop && error.message !== "INVALID_PRIVATE_FILE") throw error;
        throw new Stop("INVALID_JOURNAL");
    }
}

export async function operations(root) {
    const result = [];
    for (const name of await readdir(journal(root))) {
        if (name.endsWith(".tmp") || name.endsWith(".stage")) continue;
        const id = name.slice(0, -5);
        check(uuid.test(id) && name === id + ".json", "INVALID_JOURNAL");
        const { data } = await readOperation(join(journal(root), name), id);
        result.push(data);
    }
    return result;
}

// Called only under the root flock, after the operator has authorized this
// operation. Readers can inspect a sealed two-name PREPARED without unlinking.
export async function settleJournal(root, op) {
    check(uuid.test(op.id), "INVALID_JOURNAL");
    const dir = journal(root), path = join(dir, op.id + ".json");
    const { data, paired, inode } = await readOperation(path, op.id);
    check(hash(data) === hash(op), "INVALID_JOURNAL");
    try {
        await sync(dir);
        if (paired) {
            const tmp = preparedName(path);
            await checkPair(path, tmp, inode);
            await unlink(tmp);
            await sync(dir);
        }
    } catch (error) {
        if (error instanceof Stop) throw error;
        throw new Stop("JOURNAL_SAVE_FAILED");
    }
}

export async function save(root, data, phase, create = false) {
    check(uuid.test(data.id) && phases.has(phase) && (!create || phase === "PREPARED"), "INVALID_JOURNAL");
    const dir = journal(root), path = join(dir, data.id + ".json");
    const tmp = create ? preparedName(path) : join(dir, randomUUID() + ".tmp");
    const next = { ...data, phase, updated: new Date().toISOString() };
    try {
        const file = await open(tmp, "wx", 0o600);
        let inode;
        try {
            await file.writeFile(json({ data: next, seal: hash(next) }), "utf8");
            await file.sync();
            inode = identity(await file.stat({ bigint: true }));
        } finally { await file.close(); }
        const staged = await readOperation(tmp, data.id);
        check(!staged.paired && staged.inode === inode && hash(staged.data) === hash(next), "INVALID_JOURNAL");
        if (create) {
            await link(tmp, path);
            await settleJournal(root, next);
        } else {
            const current = await readOperation(path, data.id);
            check(!current.paired && current.data.binding === data.binding, "INVALID_JOURNAL");
            await rename(tmp, path);
            await sync(dir);
        }
        Object.assign(data, { phase, updated: next.updated });
    } catch (error) {
        if (error instanceof Stop) throw error;
        throw new Stop(error?.code === "EEXIST" ? "JOURNAL_COLLISION" : "JOURNAL_SAVE_FAILED");
    }
}

export async function verifyFile(root, ref, deep) {
    check(normalize(ref.path).path === ref.path);
    const current = await metadata(root, ref.path);
    check(current.links === 1 && current.identity === ref.identity && String(current.size) === ref.size &&
        String(current.ctimeNs) === ref.ctime && String(current.mtimeNs) === ref.mtime);
    if (deep) check(await checksum(root, { ...current, path: ref.path }, new AbortController().signal) === ref.sha);
}

async function existing(path) {
    try { return await info(path); } catch (e) {
        if (e.code !== "ENOENT") throw e;
        return null;
    }
}

function privateCopy(s, appUid) {
    check(s.isFile(), "UNSAFE_PUBLISHED_FILE_TYPE");
    check(s.uid === BigInt(appUid), "UNSAFE_PUBLISHED_FILE_OWNER");
    check((s.mode & 0o7777n) === 0o600n, "UNSAFE_PUBLISHED_FILE_MODE");
}

export async function verifyCopy(root, copy, appUid, deep) {
    check(normalize(copy.path).path === copy.path && copy.path.startsWith("attachments/"));
    const path = join(root, copy.path);
    check(await realpath(path) === path, "UNSAFE_PUBLISHED_FILE_TYPE");
    privateCopy(await info(path), appUid);
    // Opening by the application's path tests directory traversal and read
    // access under the validated UID, including inside the short transaction.
    const file = await open(path, flags | constants.O_RDONLY);
    try {
        const s = await file.stat({ bigint: true });
        privateCopy(s, appUid);
        check(identity(s) === copy.identity && s.nlink === 1n);
    } finally { await file.close(); }
    await verifyFile(root, copy, deep);
}

export async function capacity(directory, bytes) {
    const reserve = process.env.STORAGE_MIN_FREE_BYTES ?? "1073741824";
    check(/^[1-9][0-9]{0,15}$/.test(reserve) && Number.isSafeInteger(Number(reserve)), "INVALID_RESERVE");
    const { bavail, bsize } = await statfs(directory, { bigint: true });
    check(typeof bavail === "bigint" && typeof bsize === "bigint" && bsize > 0n &&
        bavail * bsize >= bytes + BigInt(reserve), "INSUFFICIENT_SPACE");
}

export async function publish(root, op, copy) {
    check(await directories(root) === op.root, "WRONG_TARGET");
    const source = op.sources.find(s => s.path === copy.source);
    const dest = join(root, copy.path);
    const stage = join(journal(root), copy.token + ".stage");
    check(uuid.test(copy.token) && /^attachments\/repair_[a-f0-9-]+(\.[a-z0-9]+)?$/.test(copy.path));
    await verifyFile(root, source, true);
    const prior = await existing(dest);
    const temp = await existing(stage);
    if (prior) {
        privateCopy(prior, op.appUid);
        check(prior.isFile() && identity(prior) === copy.identity && prior.nlink === (temp ? 2n : 1n),
            "DESTINATION_CONFLICT");
        if (temp) check(temp.isFile() && identity(temp) === copy.identity);
    } else {
        check(!copy.published, "DESTINATION_LOST");
        if (temp) check(temp.isFile() && identity(temp) === copy.identity && temp.nlink === 1n &&
            temp.size <= BigInt(source.size),
            "STAGE_CONFLICT");
        else check(!copy.identity, "STAGE_LOST");
        // Rewriting from offset zero may allocate new blocks even for a full-size stage.
        const remaining = op.copies.filter(c => !c.published).reduce((sum, c) => sum + BigInt(c.size), 0n);
        check(await directories(root) === op.root, "WRONG_TARGET");
        await capacity(journal(root), remaining);
        const file = await open(stage, temp ? flags | constants.O_RDWR : "wx+", 0o600);
        try {
            const stat = await file.stat({ bigint: true });
            privateCopy(stat, op.appUid);
            check(stat.nlink === 1n && stat.size <= BigInt(source.size) && (!temp || identity(stat) === copy.identity));
            copy.identity = identity(stat);
            await sync(journal(root));
            await save(root, op, "COPYING");
            // A partial, owned stage is rewritten from offset zero. Never truncate a path.
            const input = await open(join(root, source.path), flags);
            try {
                check(identity(await input.stat({ bigint: true })) === source.identity);
                const buffer = Buffer.alloc(65536);
                for (;;) {
                    const { bytesRead } = await input.read(buffer);
                    if (!bytesRead) break;
                    await file.writeFile(buffer.subarray(0, bytesRead));
                }
            } finally { await input.close(); }
            await file.sync();
            const ready = await file.stat({ bigint: true });
            privateCopy(ready, op.appUid);
            check(String(ready.size) === source.size && ready.nlink === 1n);
            const sha = createHash("sha256");
            for await (const chunk of file.createReadStream({ start: 0, autoClose: false })) sha.update(chunk);
            check(sha.digest("hex") === source.sha, "COPY_MISMATCH");
        } finally { await file.close(); }
        await verifyFile(root, source, true);
        check(await directories(root) === op.root && identity(await info(stage)) === copy.identity);
        await link(stage, dest);
    }
    await sync(dirname(dest));
    if (!prior || temp) {
        const s = await info(stage);
        check(s.nlink === 2n && identity(s) === copy.identity && identity(await info(dest)) === copy.identity);
        await unlink(stage);
    }
    await sync(journal(root));
    await sync(dest);
    const current = await metadata(root, copy.path);
    check(copy.identity !== source.identity);
    if (!copy.published) Object.assign(copy, { ctime: String(current.ctimeNs), mtime: String(current.mtimeNs) });
    await verifyCopy(root, copy, op.appUid, true);
    copy.published = true;
    await save(root, op, "COPYING");
}
