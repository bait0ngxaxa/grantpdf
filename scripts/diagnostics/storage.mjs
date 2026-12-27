import { lstat, opendir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { createHash } from "node:crypto";

const folders = ["documents", "attachments", "reports"];
const digest = (path) => createHash("sha256").update(path).digest("hex");
export function normalize(raw) {
    if (typeof raw !== "string" || !raw || raw.includes("\0")) return { error: "invalidPath" };
    const relative = raw.replaceAll("\\", "/").replace(/^storage\//, "");
    if (/^(\/|[a-z]:)/i.test(relative) || relative.split("/").includes(".."))
        return { error: "outsideRoot" };
    const path = posix.normalize(relative);
    if (
        !folders.includes(path.split("/")[0]) ||
        !path.includes("/") ||
        path.endsWith("/") ||
        path.split("/").length > 32
    )
        return { error: "invalidPath" };
    return { path };
}
export async function metadata(root, path, stat = lstat) {
    let current = root;
    try {
        const parts = path.split("/");
        for (const [index, part] of parts.entries()) {
            current = join(current, part);
            const info = await stat(current, { bigint: true });
            if (info.isSymbolicLink()) return { error: "symbolicLink" };
            if (index === parts.length - 1)
                return info.isFile()
                    ? { size: info.size }
                    : { error: info.isDirectory() ? "directory" : "specialFile" };
            if (!info.isDirectory()) return { error: "invalidPath" };
        }
    } catch (e) {
        return {
            error:
                e.code === "ENOENT"
                    ? "missing"
                    : ["EACCES", "EPERM"].includes(e.code)
                      ? "permissionDenied"
                      : "filesystemError",
        };
    }
    return { error: "invalidPath" };
}

async function identity(root, folder) {
    const path = join(root, folder);
    const info = await lstat(path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) throw Error();
    await (await opendir(path)).close();
    return String(info.dev) + "-" + String(info.ino);
}

// The override is internal to tests. The CLI never accepts a capacity option.
export async function storageChecks(c, options, signal, capacity = 250000) {
    const { D06: files, D07: orphans, D08: meta, D09: quota } = c;
    const refs = new Set();
    const deep = options.mode === "deep";
    const tracking = meta.metrics;
    Object.assign(tracking, {
        maxTrackedPaths: capacity,
        trackedPaths: 0,
        capacityExceeded: false,
        duplicateDetectionComplete: false,
        referenceCoverageComplete: false,
    });
    quota.metrics.physicalBytesComplete = deep ? false : null;
    const directories = {};
    const identities = new Map();
    const examples = new Map();
    let root,
        observed = 0n,
        invalid = false;
    if (deep) {
        files.metrics.directories = directories;
        orphans.metrics.directories = {};
        try {
            root = await realpath(options.root);
        } catch {
            files.partial("storage root unavailable");
        }
        for (const folder of folders) {
            const evidence = {
                expected: 0,
                expectedActive: 0,
                matched: 0,
                matchedActive: 0,
                confirmedMissing: 0,
                unconfirmedMissing: 0,
                failures: 0,
                verification: "UNVERIFIED",
            };
            directories[folder] = evidence;
            examples.set(folder, []);
            orphans.metrics.directories[folder] = "UNVERIFIED";
            try {
                if (!root) throw Error();
                identities.set(folder, await identity(root, folder));
            } catch {
                evidence.failures++;
                files.partial(folder + " unavailable");
            }
        }
    }

    async function inspect(row) {
        const { path, error } = normalize(row.path);
        const sample = row.attachment
            ? { attachmentId: row.id, fileId: row.parent, userId: row.userId }
            : { fileId: row.id, userId: row.userId };
        if (error) {
            invalid = true;
            meta.issue(error, sample);
            if (deep && row.state === "active") {
                files.issue(error, sample);
                files.partial("invalid active reference");
            }
            return;
        }
        const key = digest(path);
        const duplicate = refs.has(key);
        if (duplicate) {
            meta.issue("sharedPath", sample, "LOW");
            quota.count("sharedReferences");
        } else if (refs.size < capacity) refs.add(key);
        else tracking.capacityExceeded = true;
        if (!deep) return;
        const folder = path.split("/")[0];
        const d = directories[folder];
        const active = row.state === "active";
        d.expected++;
        if (active) d.expectedActive++;
        if (!identities.has(folder)) return;
        const result = await metadata(root, path);
        if (result.error) {
            if (row.state === "deleting") quota.count("deletingUnobserved");
            if (result.error !== "missing") {
                d.failures++;
                if (active) files.issue(result.error, sample);
            } else if (active) {
                d.unconfirmedMissing++;
                const buffer = examples.get(folder);
                if (buffer.length < options.sampleLimit) buffer.push(sample);
            }
            return;
        }
        d.matched++;
        if (active) d.matchedActive++;
        if (row.state === "deleted") quota.count("retainedDeletedReferences");
        if (!duplicate && refs.has(key)) observed += result.size;
        if (active && result.size !== BigInt(row.bytes)) {
            meta.issue("sizeMismatch", {
                ...sample,
                observed: result.size,
                logical: String(row.bytes),
            });
            quota.count("physicalDiscrepancies");
        }
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    async function walk(relative, depth, pending) {
        signal.throwIfAborted();
        if (depth > 32) {
            throw Error("depth limit");
        }
        const dir = await opendir(join(root, relative));
        for await (const entry of dir) {
            signal.throwIfAborted();
            if (entry.name.includes("\\") || entry.name.includes("\uFFFD")) {
                throw Error("ambiguous filename");
            }
            const path = relative + "/" + entry.name;
            const info = await lstat(join(root, path));
            if (info.isSymbolicLink()) {
                throw Error("nested symbolic link");
            }
            if (info.isDirectory()) {
                await walk(path, depth + 1, pending);
                continue;
            }
            if (!info.isFile() || refs.has(digest(path))) continue;
            if (Math.max(info.birthtimeMs, info.ctimeMs, info.mtimeMs) >= cutoff) pending.recent++;
            else {
                pending.count++;
                if (pending.samples.length < options.sampleLimit)
                    pending.samples.push({ opaqueId: digest(path).slice(0, 24) });
            }
        }
    }

    function publish(check, reason, count, samples, level) {
        if (!count) return;
        check.issue(reason, samples[0], level);
        check.findingCount += count - 1;
        check.count(reason, count - 1);
        for (const sample of samples.slice(1)) check.sample({ reason, ...sample });
    }

    async function verify(folder) {
        signal.throwIfAborted();
        const d = directories[folder];
        const expected = identities.get(folder);
        const hasEvidence = !d.failures && (!d.expectedActive || d.matchedActive > 0);
        const unchanged = async () =>
            root === (await realpath(options.root)) && expected === (await identity(root, folder));
        const pending = { count: 0, recent: 0, samples: [] };
        let walked = false;
        let stable = false;
        try {
            stable = Boolean(expected) && (await unchanged());
            if (stable && hasEvidence && tracking.referenceCoverageComplete) {
                try {
                    await walk(folder, 1, pending);
                    walked = true;
                } catch {
                    orphans.partial(folder + " traversal incomplete");
                }
                stable = await unchanged();
            }
        } catch {
            stable = false;
        }
        if (!stable && expected) d.failures++;
        if (stable && hasEvidence) {
            d.verification = d.expectedActive ? "VERIFIED" : "NO_ACTIVE_REFERENCES";
            d.confirmedMissing = d.unconfirmedMissing;
            d.unconfirmedMissing = 0;
            publish(files, "missing", d.confirmedMissing, examples.get(folder), "HIGH");
        } else {
            files.partial(folder + " active storage unverified");
            files.count("unconfirmedMissing", d.unconfirmedMissing);
        }
        if (stable && walked) {
            orphans.metrics.directories[folder] = "COMPLETED";
            orphans.count("recent", pending.recent);
            publish(orphans, "candidate", pending.count, pending.samples, "LOW");
        } else orphans.partial(folder + " reference or storage coverage incomplete");
    }

    return {
        async page(rows) {
            for (let i = 0; i < rows.length; i += options.concurrency) {
                signal.throwIfAborted();
                await Promise.all(rows.slice(i, i + options.concurrency).map(inspect));
            }
        },
        async finish(readComplete = true) {
            tracking.trackedPaths = refs.size;
            tracking.referenceCoverageComplete =
                readComplete && !invalid && !tracking.capacityExceeded;
            tracking.duplicateDetectionComplete = tracking.referenceCoverageComplete;
            if (!tracking.referenceCoverageComplete)
                meta.partial(
                    tracking.capacityExceeded ? "path capacity exceeded" : "unresolved references",
                );
            if (!deep) return;
            files.metrics.referenceRowsComplete = readComplete;
            for (const folder of folders) await verify(folder);
            if (files.executionStatus === "COMPLETED")
                quota.metrics.missingActive = files.metrics.missing ?? 0;
            if (tracking.referenceCoverageComplete && files.executionStatus === "COMPLETED") {
                quota.metrics.physicalBytesComplete = true;
                quota.metrics.observedDistinctReferencedBytes = observed;
            } else {
                quota.partial("physical byte coverage incomplete");
                meta.partial("physical metadata incomplete");
            }
        },
    };
}
