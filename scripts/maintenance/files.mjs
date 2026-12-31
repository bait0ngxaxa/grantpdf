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
    check(resolve(path) === path && await realpath(path) === path, "INVALID_PRIVATE_FILE");
    const file = await open(path, flags);
    try {
        const s = await file.stat();
        check(s.isFile() && s.nlink === 1 && s.uid === process.getuid() && !(s.mode & 63) &&
            s.size <= 32 * 1024 * 1024, "INVALID_PRIVATE_FILE");
        const raw = (await file.readFile("utf8")).trim();
        const data = JSON.parse(raw);
        // PR7 and the journal both emit compact JSON. Refuse duplicate object
        // keys, rounded numbers and alternative serializations at this boundary.
        check(JSON.stringify(data) === raw, "INVALID_PRIVATE_FILE");
        return data;
    } finally { await file.close(); }
}

export async function operations(root) {
    const result = [];
    for (const name of await readdir(journal(root))) {
        if (name.endsWith(".tmp") || name.endsWith(".stage")) continue;
        const id = name.slice(0, -5);
        check(uuid.test(id) && name === id + ".json", "INVALID_JOURNAL");
        const { data, seal } = await privateJson(join(journal(root), name));
        check(data.id === id && seal === hash(data) && data.version === 1 &&
            data.policy === "A2_INDEPENDENT_COPIES" && Array.isArray(data.copies) &&
            Array.isArray(data.sources) && Array.isArray(data.corrections) &&
            (data.phase !== "VERIFIED" || (data.committed && data.completed)), "INVALID_JOURNAL");
        result.push(data);
    }
    return result;
}

export async function save(root, data, phase, create = false) {
    data.phase = phase;
    data.updated = new Date().toISOString();
    const tmp = join(journal(root), randomUUID() + ".tmp");
    const path = join(journal(root), data.id + ".json");
    const file = await open(tmp, "wx", 0o600);
    try {
        await file.writeFile(json({ data, seal: hash(data) }), "utf8");
        await file.sync();
    } finally { await file.close(); }
    // The root flock serializes creators. Reserve an ID exclusively. A crash
    // leaving an empty reservation blocks all starts until investigated.
    if (create) await (await open(path, "wx", 0o600)).close();
    await rename(tmp, path);
    await sync(journal(root));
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
        check(prior.isFile() && identity(prior) === copy.identity && prior.nlink === (temp ? 2n : 1n),
            "DESTINATION_CONFLICT");
        if (temp) check(temp.isFile() && identity(temp) === copy.identity);
    } else {
        check(!copy.published, "DESTINATION_LOST");
        if (temp) check(temp.isFile() && identity(temp) === copy.identity && temp.nlink === 1n,
            "STAGE_CONFLICT");
        else check(!copy.identity, "STAGE_LOST");
        const { bavail, bsize } = await statfs(dirname(dest), { bigint: true });
        check(bavail * bsize >= BigInt(source.size) + 67108864n, "INSUFFICIENT_SPACE");
        const file = await open(stage, temp ? flags | constants.O_RDWR : "wx+", 0o600);
        try {
            const stat = await file.stat({ bigint: true });
            check(stat.nlink === 1n && (!temp || identity(stat) === copy.identity));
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
    await verifyFile(root, copy, true);
    copy.published = true;
    await save(root, op, "COPYING");
}
