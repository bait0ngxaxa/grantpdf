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

async function validate(root) {
    const identities = [];
    for (const folder of folders) {
        const path = join(root, folder);
        const info = await lstat(path, { bigint: true });
        if (!info.isDirectory() || info.isSymbolicLink()) throw Error();
        identities.push(String(info.dev) + "-" + String(info.ino));
        await (await opendir(path)).close();
    }
    return identities.join(",");
}

/** Only fixed-length digests survive a page. Stop candidate classification on overflow. */
export async function storageChecks(c, options, signal) {
    const { D06: files, D07: orphans, D08: meta, D09: quota } = c;
    const refs = new Set();
    const deep = options.mode === "deep";
    let root,
        identity,
        activeMatched = 0,
        matched = 0,
        missing = 0,
        observed = 0n;
    const examples = [];
    function unavailable(reason) {
        for (const check of [files, orphans, meta, quota]) check.partial(reason);
    }
    if (deep) {
        try {
            const resolved = await realpath(options.root);
            identity = await validate(resolved);
            root = resolved;
        } catch {
            unavailable("storage root or required directories unavailable");
        }
    }

    async function inspect(row) {
        const { path, error } = normalize(row.path);
        const sample = row.attachment
            ? { attachmentId: row.id, fileId: row.parent, userId: row.userId }
            : { fileId: row.id, userId: row.userId };
        if (error) {
            meta.issue(error, sample);
            if (deep) orphans.partial("unresolved references");
            if (root && row.state === "active") {
                files.issue(error, sample);
                quota.partial("invalid reference");
            }
            return;
        }
        const key = digest(path);
        const duplicate = refs.has(key);
        if (duplicate) {
            meta.issue("sharedPath", sample, "LOW");
            quota.count("sharedReferences");
        } else if (refs.size < 250000) refs.add(key);
        else {
            meta.partial("path capacity exceeded");
            quota.partial("path capacity exceeded");
            if (deep) orphans.partial("path capacity exceeded");
        }
        if (!root) return;
        const result = await metadata(root, path);
        if (result.error) {
            if (row.state === "deleting") quota.count("deletingUnobserved");
            if (row.state !== "active" && result.error !== "missing")
                quota.partial("historical size unavailable");
            if (row.state === "active") {
                if (result.error === "missing") {
                    missing++;
                    if (examples.length < options.sampleLimit) examples.push(sample);
                } else {
                    files.issue(result.error, sample);
                    unavailable("file metadata inaccessible");
                }
            }
            return;
        }
        matched++;
        if (row.state === "active") activeMatched++;
        if (row.state === "deleted") quota.count("retainedDeletedReferences");
        if (!duplicate && refs.has(key)) observed += result.size;
        if (row.state === "active" && result.size !== BigInt(row.bytes)) {
            meta.issue("sizeMismatch", {
                ...sample,
                observed: result.size,
                logical: String(row.bytes),
            });
            quota.count("physicalDiscrepancies");
        }
    }
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    async function walk(relative, depth) {
        signal.throwIfAborted();
        if (depth > 32) {
            orphans.partial("depth limit");
            return;
        }
        const dir = await opendir(join(root, relative));
        for await (const entry of dir) {
            signal.throwIfAborted();
            if (entry.name.includes("\\") || entry.name.includes("\uFFFD")) {
                orphans.partial("ambiguous filename");
                continue;
            }
            const path = relative + "/" + entry.name;
            const info = await lstat(join(root, path));
            if (info.isSymbolicLink()) {
                orphans.partial("nested symbolic link");
                continue;
            }
            if (info.isDirectory()) {
                await walk(path, depth + 1);
                continue;
            }
            if (!info.isFile() || refs.has(digest(path))) continue;
            if (Math.max(info.birthtimeMs, info.ctimeMs, info.mtimeMs) >= cutoff)
                orphans.count("recent");
            else orphans.issue("candidate", { opaqueId: digest(path).slice(0, 24) }, "LOW");
        }
    }
    return {
        async page(rows) {
            for (let i = 0; i < rows.length; i += options.concurrency) {
                signal.throwIfAborted();
                await Promise.all(rows.slice(i, i + options.concurrency).map(inspect));
            }
        },
        async finish() {
            if (!root) return;
            try {
                if (
                    identity !== (await validate(root)) ||
                    (!matched && refs.size) ||
                    (missing && !activeMatched)
                ) {
                    unavailable("mount changed or no reference confirmed");
                    return;
                }
                quota.metrics.observedDistinctReferencedBytes = observed;
                quota.metrics.missingActive = missing;
                if (missing) {
                    files.issue("missing", examples.shift(), "HIGH");
                    files.findingCount += missing - 1;
                    files.count("missing", missing - 1);
                    for (const example of examples) files.sample({ reason: "missing", ...example });
                }
                if (orphans.executionStatus === "COMPLETED")
                    for (const folder of folders) await walk(folder, 1);
                if (identity !== (await validate(root))) unavailable("mount changed");
            } catch {
                unavailable("directory traversal or mount verification incomplete");
            }
        },
    };
}
