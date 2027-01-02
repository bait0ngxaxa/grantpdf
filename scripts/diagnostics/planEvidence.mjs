import { FILE_DELETION_STATUS as State } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { digest } from "./storage.mjs";

const decimal = (_, value) => typeof value === "bigint" ? String(value) : value;

export function planDigest(plan) {
    const { generatedAt: _time, planDigest: _digest, ...body } = plan;
    return digest(JSON.stringify(body, (name, value) => {
        if (value && typeof value === "object" && !Array.isArray(value))
            return Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]));
        return decimal(name, value);
    }));
}

export function evidenceFailures(evidence, coverage, records, userId) {
    const failures = new Set(coverage.incomplete);
    if (!coverage.definitive || !coverage.physicalComplete) failures.add("INCOMPLETE_EVIDENCE");
    if (userId !== null && !evidence.users.has(userId)) failures.add("ACCOUNT_NOT_FOUND");
    if (evidence.late.accounts.size || evidence.late.records.length ||
        [...evidence.users.values()].some((a) => a.changed)) failures.add("EVIDENCE_CHANGED");
    for (const r of records) {
        if (r.path?.includes(":")) failures.add("INVALID_STORAGE_PATH");
        if (r.changed) failures.add("EVIDENCE_CHANGED");
        if (r.checksumFailure) failures.add(r.checksumFailure);
        if (r.physicalUnknown || r.reasons.has("INCOMPLETE_EVIDENCE")) failures.add(r.classification);
        if (r.state === State.ACTIVE && r.kind === "PRIMARY" && !r.error &&
            (r.bytes === 0n || r.references > 1) && !r.contentSha256) failures.add("CHECKSUM_REQUIRED");
    }
    // A different spelling of one inode (e.g. case-insensitive storage) cannot be counted independently.
    const paths = new Map();
    const parents = new Map();
    const projectOwners = new Map();
    for (const r of records) {
        // Includes attachment/parent pairs and references outside the requested scope.
        // A missing owner is itself an observation, distinct from an unseen project.
        if (r.projectId !== null) {
            if (projectOwners.has(r.projectId) && projectOwners.get(r.projectId) !== r.projectOwnerId)
                failures.add("INCONSISTENT_PROJECT_OWNER");
            else projectOwners.set(r.projectId, r.projectOwnerId);
        }
        if (r.kind === "PRIMARY") parents.set(r.id, r);
        if (r.identity === null) continue;
        if (paths.has(r.identity) && paths.get(r.identity) !== r.path) failures.add("AMBIGUOUS_IDENTITY");
        paths.set(r.identity, r.path);
    }
    const attachments = new Map();
    for (const r of records) {
        if (r.kind !== "ATTACHMENT") continue;
        const parent = parents.get(r.parentId);
        attachments.set(r.parentId, (attachments.get(r.parentId) ?? 0) + 1);
        if (r.parentExists && (!parent || parent.userId !== r.userId || parent.projectId !== r.projectId ||
            parent.bytes !== r.parentBytes || parent.state !== r.state)) failures.add("INCONSISTENT_PARENT");
    }
    for (const parent of parents.values())
        if (parent.attachments !== (attachments.get(parent.id) ?? 0)) failures.add("INCONSISTENT_PARENT");
    return failures;
}
