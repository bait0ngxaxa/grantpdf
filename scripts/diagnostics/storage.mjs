import { lstat, opendir, realpath } from "node:fs/promises";
import { join, posix } from "node:path";
import { createHash } from "node:crypto";

export const folders = ["documents", "attachments", "reports"];
export const digest = (path) => createHash("sha256").update(path).digest("hex");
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
                    ? {
                          size: info.size,
                          mtimeNs: info.mtimeNs,
                          ctimeNs: info.ctimeNs,
                          links: Number(info.nlink),
                          identity: String(info.dev) + "-" + String(info.ino),
                      }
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

/**
 * The capacity override is internal to tests. The CLI never accepts one.
 *
 * An observer receives the same evidence the checks use, so another report
 * never needs its own path, directory or orphan rules. Unreferenced files only
 * count once directory() confirms that their folder was traversed.
 *
 * @param {{
 *   record(row: object, found: { path?: string, error?: string, size?: bigint, links?: number, identity?: string }): void,
 *   unreferenced(folder: string, file: { key: string, size: number, links: number, changedAt: number, recent: boolean }): void,
 *   directory(folder: string, verification: string, traversed: boolean): void,
 * }} [observer]
 */
export async function storageChecks(c, options, signal, capacity = 250000, observer) {
    const { D06: files, D07: orphans, D08: meta, D09: quota } = c;
    // Digest to the first uploader seen, so both sides of a shared path are reported.
    const refs = new Map();
    const sharedKeys = new Set();
    const accounts = new Map();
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

    function note(userId, key, folder) {
        if (userId === null || userId === undefined) return;
        let entry = accounts.get(userId);
        if (!entry) {
            entry = {
                sharedReferences: 0,
                sizeMismatches: 0,
                unreadable: 0,
                missing: {},
                deletingMissing: 0,
                deletingUnreadable: 0,
                deletingSizeMismatches: 0,
            };
            accounts.set(userId, entry);
        }
        if (folder) entry.missing[folder] = (entry.missing[folder] ?? 0) + 1;
        else entry[key]++;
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
            return { error };
        }
        const key = digest(path);
        const duplicate = refs.has(key);
        if (duplicate) {
            meta.issue("sharedPath", sample, "LOW");
            quota.count("sharedReferences");
            if (!sharedKeys.has(key)) {
                sharedKeys.add(key);
                note(refs.get(key), "sharedReferences");
            }
            note(row.userId, "sharedReferences");
        } else if (refs.size < capacity) refs.set(key, row.userId);
        else tracking.capacityExceeded = true;
        if (!deep) return { path };
        const folder = path.split("/")[0];
        const d = directories[folder];
        const active = row.state === "active";
        d.expected++;
        if (active) d.expectedActive++;
        if (!identities.has(folder)) return { path, error: "directoryUnavailable" };
        const result = await metadata(root, path);
        if (result.error) {
            if (row.state === "deleting") {
                // Missing may mean that only finalization is left, so D06 stays silent.
                quota.count("deletingUnobserved");
                note(row.userId, result.error === "missing" ? "deletingMissing" : "deletingUnreadable");
            }
            if (result.error !== "missing") {
                d.failures++;
                if (active) {
                    files.issue(result.error, sample);
                    note(row.userId, "unreadable");
                }
            } else if (active) {
                d.unconfirmedMissing++;
                note(row.userId, "missing", folder);
                const buffer = examples.get(folder);
                if (buffer.length < options.sampleLimit) buffer.push(sample);
            }
            return { path, error: result.error };
        }
        d.matched++;
        if (active) d.matchedActive++;
        if (row.state === "deleted") quota.count("retainedDeletedReferences");
        if (!duplicate && refs.has(key)) observed += result.size;
        if (row.state === "deleting" && result.size !== BigInt(row.bytes)) {
            quota.count("deletingSizeMismatches");
            note(row.userId, "deletingSizeMismatches");
        }
        if (active && result.size !== BigInt(row.bytes)) {
            meta.issue("sizeMismatch", {
                ...sample,
                observed: result.size,
                logical: String(row.bytes),
            });
            quota.count("physicalDiscrepancies");
            note(row.userId, "sizeMismatches");
        }
        return { path, ...result };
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
            const changedAt = Math.max(info.birthtimeMs, info.ctimeMs, info.mtimeMs);
            observer?.unreferenced(path.split("/")[0], {
                key: digest(path),
                size: info.size,
                links: info.nlink,
                changedAt,
                recent: changedAt >= cutoff,
            });
            if (changedAt >= cutoff) pending.recent++;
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
        observer?.directory(folder, d.verification, stable && walked);
    }

    return {
        // Call after finish(): a missing file only counts as confirmed once its
        // folder was verified. Quick mode has no physical evidence at all.
        account(userId) {
            const entry = accounts.get(userId);
            const evidence = {
                physicalEvidence: !deep
                    ? "NOT_INSPECTED"
                    : quota.metrics.physicalBytesComplete
                      ? "COMPLETE"
                      : "INCOMPLETE",
                referencesComplete: tracking.referenceCoverageComplete,
                sharedReferences: entry?.sharedReferences ?? 0,
                missingFiles: null,
                unconfirmedMissing: null,
                unreadableFiles: null,
                sizeMismatches: null,
                deletingMissingFiles: null,
                deletingUnreadableFiles: null,
                deletingSizeMismatches: null,
            };
            if (!deep) return evidence;
            evidence.missingFiles = 0;
            evidence.unconfirmedMissing = 0;
            evidence.unreadableFiles = entry?.unreadable ?? 0;
            evidence.sizeMismatches = entry?.sizeMismatches ?? 0;
            evidence.deletingMissingFiles = entry?.deletingMissing ?? 0;
            evidence.deletingUnreadableFiles = entry?.deletingUnreadable ?? 0;
            evidence.deletingSizeMismatches = entry?.deletingSizeMismatches ?? 0;
            for (const [folder, n] of Object.entries(entry?.missing ?? {})) {
                if (directories[folder].verification === "VERIFIED") evidence.missingFiles += n;
                else evidence.unconfirmedMissing += n;
            }
            return evidence;
        },
        async page(rows) {
            for (let i = 0; i < rows.length; i += options.concurrency) {
                signal.throwIfAborted();
                const chunk = rows.slice(i, i + options.concurrency);
                const found = await Promise.all(chunk.map(inspect));
                if (observer) chunk.forEach((row, n) => observer.record(row, found[n]));
            }
        },
        /** Reads the current metadata of a normalized path without recording it. */
        async current(path) {
            return root ? metadata(root, path) : { error: "directoryUnavailable" };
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
