import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { FILE_DELETION_STATUS as State } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { metadata, normalize } from "./storage.mjs";
import { collectEvidence } from "./inventoryEvidence.mjs";

async function rootIdentity(root) {
    if (root.split(/[\\/]/).includes("..")) throw Error();
    let identity;
    for (let path = resolve(root); ; path = dirname(path)) {
        const info = await lstat(path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink()) throw Error();
        identity ??= `${info.dev}-${info.ino}`;
        if (dirname(path) === path) return identity;
    }
}

export async function checksum(root, expected, signal, openFile = open) {
    const { path, identity, size, mtimeNs, ctimeNs } = expected;
    if (!path || normalize(path).path !== path || path.includes(":") || expected.links !== 1) throw Error();
    function verify(info) {
        if (info.identity !== identity || info.size !== size || info.links !== 1 ||
            info.mtimeNs !== mtimeNs || info.ctimeNs !== ctimeNs) throw Error();
    }
    signal.throwIfAborted();
    const initial = await rootIdentity(root);
    verify(await metadata(root, path));
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await openFile(join(root, path), flags);
    try {
        async function checkHandle() {
            const info = await file.stat({ bigint: true });
            if (!info.isFile() || info.nlink !== 1n) throw Error();
            verify({ ...info, links: 1, identity: `${info.dev}-${info.ino}` });
        }
        await checkHandle();
        const buffer = Buffer.alloc(65536);
        async function streamDigest() {
            const hash = createHash("sha256");
            let count = 0n;
            while (true) {
                signal.throwIfAborted();
                const { bytesRead } = await file.read(buffer, 0, buffer.length, count);
                if (!bytesRead) break;
                count += BigInt(bytesRead);
                if (count > size) throw Error();
                hash.update(buffer.subarray(0, bytesRead));
            }
            if (count !== size) throw Error();
            return hash.digest("hex");
        }
        const sha = await streamDigest();
        // Windows can defer timestamp updates while a handle remains open.
        if (process.platform === "win32" && sha !== await streamDigest()) throw Error();
        if (initial !== await rootIdentity(root)) throw Error();
        await checkHandle();
        verify(await metadata(root, path));
        signal.throwIfAborted();
        return sha;
    } finally {
        await file.close();
    }
}

export async function collectPlanEvidence(read, options, signal, capacity) {
    const { root, concurrency } = options;
    const initial = await rootIdentity(root);
    const evidence = await collectEvidence(read, options, signal, capacity, async (records) => {
        const paths = Map.groupBy(records, (record) => record.path);
        const pending = paths.values();
        async function worker() {
            for (const group of pending) {
                if (signal.aborted) return;
                const source = group.find((r) => r.kind === "PRIMARY" && r.state === State.ACTIVE);
                if (!source || source.error || (source.bytes !== 0n && group.length === 1)) continue;
                try {
                    const sha = await checksum(root, source, signal);
                    for (const record of group) record.contentSha256 = sha;
                } catch (error) {
                    for (const record of group)
                        record.checksumFailure = ["EACCES", "EPERM"].includes(error.code) ? "UNREADABLE_FILE" :
                            error.code === "ENOENT" ? "SOURCE_DISAPPEARED" : "CHECKSUM_FAILED";
                }
            }
        }
        await Promise.all(Array.from({ length: concurrency }, worker));
    });
    if (initial !== await rootIdentity(root)) evidence.coverage.incomplete.push("rootChanged");
    signal.throwIfAborted();
    return evidence;
}
