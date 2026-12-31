import { FILE_DELETION_STATUS as State } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { assessInventory, distinctBytes } from "./inventoryAssessment.mjs";
import { digest } from "./storage.mjs";

const review = "REVIEWABLE_A2_PROPOSAL";
const blocked = "BLOCKED_MANUAL_REVIEW";
const sorted = (values) => [...new Set(values)].sort();
const order = (a, b) => a.kind === b.kind ? a.id - b.id : a.kind === "PRIMARY" ? -1 : 1;
const key = ({ kind, id }) => ({ kind, id });
const decimal = (_, value) => typeof value === "bigint" ? String(value) : value;

export function planDigest(plan) {
    const { generatedAt: _time, planDigest: _digest, ...body } = plan;
    return digest(JSON.stringify(body, (name, value) => {
        if (value && typeof value === "object" && !Array.isArray(value))
            return Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]]));
        return decimal(name, value);
    }));
}

function allocation(group) {
    const primary = group.records.find((r) => r.kind === "PRIMARY");
    const supported = group.referenceCount === 2 && group.primaryReferenceCount === 1 &&
        group.attachmentReferenceCount === 1 && group.distinctUploaderCount === 1 &&
        group.distinctProjectCount === 1 && primary.projectId !== null &&
        group.records.every((r) => r.state === State.ACTIVE && !r.unresolved && r.size > 0n);
    return {
        pathSha256: digest(group.path),
        members: group.records.map(key).sort(order),
        relations: group.relations.slice().sort(),
        originalPrimaryId: supported ? primary.id : null,
    };
}

function reference(r, groups, denied) {
    const pathSha256 = digest(r.path);
    const before = {
        userId: r.userId, projectId: r.projectId, projectOwnerId: r.projectOwnerId,
        parentFileId: r.parentId, state: r.state, metadataBytes: r.bytes, pathSha256,
    };
    const correct = r.reasons.has("LEGACY_ZERO_WITH_PHYSICAL_BYTES");
    const copy = r.kind === "ATTACHMENT" && groups.has(r.path);
    const action = denied ? blocked : correct ? "CORRECT_PRIMARY_METADATA" :
        copy ? "COPY_ATTACHMENT_TO_INDEPENDENT_PATH" : "NO_CHANGE";
    return {
        ...key(r), action, before, rowSha256: r.fingerprint, reservation: r.reservation,
        reasons: sorted(r.reasons),
        source: {
            deviceInode: r.identity, links: r.links, physicalBytes: r.size,
            mtimeNs: r.mtimeNs ?? null, ctimeNs: r.ctimeNs ?? null, contentSha256: r.contentSha256 ?? null,
        },
        after: denied ? null : {
            ...before, metadataBytes: correct ? r.size : r.bytes,
            pathSha256: copy ? null : pathSha256,
            ...(copy ? { copyId: "attachments/a2-" + r.id + "-" + pathSha256,
                sourcePrimaryId: groups.get(r.path).originalPrimaryId } : {}),
        },
    };
}

function accountPlan(a, records, groups) {
    const projection = a.policyA.sharedOutcomes?.A2_INDEPENDENT_COPIES ?? a.policyA;
    const reasons = new Set(projection.reasons);
    if (a.accountStatus !== "active") reasons.add("ACCOUNT_NOT_ACTIVE");
    if (a.recordedBytes === null) reasons.add("UNKNOWN_BALANCE");
    else if (a.recordedBytes < 0n || (a.recordedBytes !== a.logicalBytes &&
        a.historicalReservationEvidence.status !== "BALANCE_MATCHES_SUPPORTED_RECORDS_ONLY"))
        reasons.add("UNEXPLAINED_BALANCE");
    if (projection.overLimit) reasons.add("OVER_QUOTA");
    let additional = 0n;
    let copiesKnown = true;
    for (const r of records) {
        if (r.unresolved) reasons.add(r.classification);
        if (r.attachments > 100) reasons.add("ATTACHMENT_LIMIT");
        if (r.state === State.DELETING) reasons.add("PENDING_DELETION");
        if (r.state === State.ACTIVE && r.size === 0n) reasons.add("EMPTY_SOURCE");
        if (r.projectId !== null && r.projectOwnerId === null) reasons.add("MISSING_PROJECT");
        if (r.state === State.ACTIVE && (r.marker !== "none" || r.scheduled || r.attempts))
            reasons.add("UNEXPECTED_LIFECYCLE");
        const group = groups.get(r.path);
        if (group?.originalPrimaryId === null) {
            reasons.add("UNSUPPORTED_SHARING");
            copiesKnown = false;
        } else if (group && r.kind === "ATTACHMENT") additional += r.size;
    }
    const denied = reasons.size > 0 || projection.proposedUsageBytes === null;
    const changed = a.legacyRecordCount > 0 || additional > 0n || projection.deltaBytes !== 0n;
    return {
        userId: a.userId, accountStatus: a.accountStatus,
        status: denied ? "BLOCKED" : changed ? review : "NO_CHANGE",
        action: denied ? blocked : changed ? "RECALCULATE_ACCOUNT_QUOTA" : "NO_CHANGE",
        blockingReasons: sorted(reasons),
        historicalReservationEvidence: a.historicalReservationEvidence,
        quota: {
            quotaLimitBytes: a.quotaLimitBytes, recordedBytes: a.recordedBytes, logicalBytes: a.logicalBytes,
            distinctReferencedPhysicalBytes: records.some((r) => r.state !== State.DELETED && r.size === null)
                ? null : a.distinctReferencedPhysicalBytes,
            proposedLogicalBytes: projection.proposedUsageBytes, proposedRecordedBytes: projection.proposedUsageBytes,
            knownUsageSubtotalBytes: a.policyA.knownSubtotalBytes + a.components.sharedPerReferenceBytes,
            additionalCopyBytes: copiesKnown ? additional : null, knownCopySubtotalBytes: additional,
            deltaBytes: projection.deltaBytes, proposedRemainingBytes: projection.proposedRemainingBytes,
            proposedPercent: projection.proposedPercent, overLimit: projection.overLimit,
        },
        references: records.sort(order).map((r) => reference(r, groups, denied)),
    };
}

function totals(accounts, records, unattributed) {
    const result = {};
    for (const field of ["recordedBytes", "logicalBytes", "proposedRecordedBytes", "additionalCopyBytes", "deltaBytes"]) {
        let known = 0n;
        let unresolved = field === "recordedBytes" ? 0 : unattributed;
        for (const { quota } of accounts) {
            if (quota[field] === null) unresolved++;
            else known += quota[field];
        }
        result[field] = { total: unresolved ? null : known, knownAccountsSubtotal: known, unresolved };
    }
    const live = records.filter((r) => r.state !== State.DELETED);
    result.knownPhysicalSubtotalBytes = distinctBytes(live);
    result.distinctReferencedPhysicalBytes = live.some((r) => r.size === null || !Object.values(State).includes(r.state))
        ? null : result.knownPhysicalSubtotalBytes;
    return result;
}

export function buildPlan(evidence, { userId = null, output = "summary" } = {}) {
    const { coverage, records, accounts, groups, limit } = assessInventory(evidence);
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
    const header = {
        schemaVersion: 1, plannerVersion: "1.1.0", policy: "A2_INDEPENDENT_COPIES", policyStatus: "OBSOLETE_DO_NOT_EXECUTE",
        readOnly: true, mutationsPerformed: false, automaticRepairAllowed: false, businessApprovalRequired: true,
        coverage: { ...coverage, incomplete: sorted(coverage.incomplete) },
        globalAccounts: accounts.length, globalReferences: records.length, quotaLimitBytes: limit,
        orphanCandidates: null, recentUnreferencedCount: null,
    };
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
    if (failures.size) return { ...header, complete: false, status: "INCOMPLETE", exitCode: 2,
        blockingReasons: sorted(failures), planDigest: null };

    const selected = (r) => userId === null || r.userId === userId;
    const scoped = records.filter(selected);
    const grouped = new Map(groups.filter((g) => g.records.some(selected)).map((g) => [g.path, allocation(g)]));
    const byUser = Map.groupBy(scoped, (r) => r.userId);
    const plans = accounts.filter(selected).sort((a, b) => a.userId - b.userId)
        .map((a) => accountPlan(a, byUser.get(a.userId) ?? [], grouped));
    const globalUnattributed = records.filter((r) => !evidence.users.has(r.userId));
    const unattributed = globalUnattributed.filter(selected);
    const reasons = sorted([...plans.flatMap((a) => a.blockingReasons), ...unattributed.map((r) => r.classification)]);
    const proposals = plans.filter((a) => a.status === review).length;
    const status = reasons.length ? "BLOCKED" : proposals ? review : "NO_CHANGE";
    // Use the same observation-time classification as PR6, only after all global checks pass.
    const recentUnreferencedCount = evidence.unreferenced.filter((file) => file.recent).length;
    const orphanCandidates = evidence.unreferenced.length - recentUnreferencedCount;
    const summary = {
        ...header, complete: true, status, blockingReasons: reasons,
        orphanCandidates, recentUnreferencedCount,
        globalUnattributedCount: globalUnattributed.length,
        globalUnattributedReasons: sorted(globalUnattributed.map((r) => r.classification)),
        exitCode: status !== "NO_CHANGE" || orphanCandidates || globalUnattributed.length ? 1 : 0,
        selectedAccounts: plans.length, selectedReferences: scoped.length, proposals,
        blockedAccounts: plans.filter((a) => a.status === "BLOCKED").length,
        sharedGroups: grouped.size, totals: totals(plans, scoped, unattributed.length),
    };
    const plan = {
        ...summary, requestedUserId: userId, accounts: plans,
        unattributed: unattributed.sort(order).map((r) => reference(r, grouped, true)),
        groups: [...grouped.values()].sort((a, b) => a.pathSha256 < b.pathSha256 ? -1 : 1),
    };
    return { ...(output === "manifest" ? plan : summary), generatedAt: new Date().toISOString(), planDigest: planDigest(plan) };
}

export const renderPlan = (report) => JSON.stringify(report, decimal);
