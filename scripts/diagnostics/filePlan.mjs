import { FILE_DELETION_STATUS as State } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { integrityReferences } from "./inventoryAssessment.mjs";
import { FILE_UPLOAD } from "../../lib/shared/constants/upload.ts";
import { digest } from "./storage.mjs";

import { planDigest, evidenceFailures } from "./planEvidence.mjs";
export { planDigest };

const review = "REVIEWABLE_FILE_INTEGRITY_PROPOSAL";
const blocked = "BLOCKED_MANUAL_REVIEW";
const sorted = (values) => [...new Set(values)].sort();
const order = (a, b) => a.kind === b.kind ? a.id - b.id : a.kind === "PRIMARY" ? -1 : 1;
const key = ({ kind, id }) => ({ kind, id });
const decimal = (_, value) => typeof value === "bigint" ? String(value) : value;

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
        copy ? "CREATE_INDEPENDENT_COPY" : "NO_CHANGE";
    return {
        ...key(r), action, before, rowSha256: r.fingerprint,
        reasons: sorted(r.reasons),
        source: {
            deviceInode: r.identity, links: r.links, physicalBytes: r.size,
            mtimeNs: r.mtimeNs ?? null, ctimeNs: r.ctimeNs ?? null, contentSha256: r.contentSha256 ?? null,
        },
        after: denied ? null : {
            ...before, metadataBytes: correct ? r.size : r.bytes,
            pathSha256: copy ? null : pathSha256,
            ...(copy ? { copyId: "attachments/integrity-" + r.id + "-" + pathSha256,
                sourcePrimaryId: groups.get(r.path).originalPrimaryId } : {}),
        },
    };
}

function accountPlan(a, records, groups) {
    const reasons = new Set();
    if (records.length && a.accountStatus !== "active") reasons.add("ACCOUNT_NOT_ACTIVE");
    let additional = 0n;
    for (const r of records) {
        if (r.state === State.ACTIVE && r.kind === "PRIMARY") {
            if (!FILE_UPLOAD.ALLOWED_EXTENSIONS.includes("." + r.fileExtension?.toLowerCase()))
                reasons.add("UNSUPPORTED_TYPE");
            if (r.retiring) reasons.add("UNEXPECTED_LIFECYCLE");
            if (r.unauthorized) reasons.add("PROJECT_UNAVAILABLE");
        }
        if (r.size > 18446744073709551615n) reasons.add("SIZE_OUT_OF_RANGE");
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
        } else if (group && r.kind === "ATTACHMENT") additional += r.size;
    }
    const denied = reasons.size > 0;
    const changed = additional > 0n || records.some(r => r.reasons.has("LEGACY_ZERO_WITH_PHYSICAL_BYTES"));
    return {
        userId: a.userId, accountStatus: a.accountStatus,
        status: denied ? "BLOCKED" : changed ? review : "NO_CHANGE",
        blockingReasons: sorted(reasons),
        additionalCopyBytes: denied ? 0n : additional,
        references: records.sort(order).map((r) => reference(r, groups, denied)),
    };
}

export function buildPlan(evidence, { userId = null, output = "summary" } = {}) {
    const { coverage, records, accounts, groups } = integrityReferences(evidence);
    const failures = evidenceFailures(evidence, coverage, records, userId);
    if (coverage.capacityExceeded) failures.add("INCOMPLETE_EVIDENCE");
    const header = {
        schemaVersion: 3, plannerVersion: "3.0.0", policy: "FILE_INTEGRITY_V1",
        readOnly: true, mutationsPerformed: false, automaticRepairAllowed: false, businessApprovalRequired: true,
        coverage: { ...coverage, incomplete: sorted(coverage.incomplete) },
        globalAccounts: accounts.length, globalReferences: records.length,
        orphanCandidates: null, recentUnreferencedCount: null,
    };
    if (failures.size) return { ...header, generatedAt: new Date().toISOString(), affectedAccounts: null,
        metadataCorrections: null, independentCopies: null, additionalCopyBytes: null, blockedAccounts: null,
        complete: false, status: "INCOMPLETE", exitCode: 2,
        globalBlockingReasons: sorted(failures), blockingReasons: sorted(failures), planDigest: null };

    const selected = (r) => userId === null || r.userId === userId;
    const scoped = records.filter(selected);
    const grouped = new Map(groups.filter((g) => g.records.some(selected)).map((g) => [g.path, allocation(g)]));
    const byUser = Map.groupBy(scoped, (r) => r.userId);
    const plans = accounts.filter(selected).sort((a, b) => a.userId - b.userId)
        .map((a) => accountPlan(a, byUser.get(a.userId) ?? [], grouped));
    const globalUnattributed = records.filter((r) => !evidence.users.has(r.userId));
    const unattributed = globalUnattributed.filter(selected);
    // Isolation requires the entire inventory, even in an investigative filtered report.
    const global = new Set();
    if (globalUnattributed.length) global.add("UNATTRIBUTED_REFERENCE");
    if (groups.some(g => g.distinctUploaderCount > 1)) global.add("CROSS_ACCOUNT_REFERENCE");
    for (const r of records) {
        if (!r.parentExists || !r.ownerExists || (r.projectId !== null && !evidence.users.has(r.projectOwnerId)))
            global.add("AMBIGUOUS_OWNERSHIP");
        if (r.links > 1 || (!r.error && (!r.identity || r.links !== 1))) global.add("AMBIGUOUS_IDENTITY");
    }
    const reasons = sorted([...global, ...plans.flatMap((a) => a.blockingReasons), ...unattributed.map((r) => r.classification)]);
    const proposals = plans.filter((a) => a.status === review).length;
    const status = global.size ? "BLOCKED" : proposals ? review : reasons.length ? "BLOCKED" : "NO_CHANGE";
    // Use the same observation-time classification as PR6, only after all global checks pass.
    const recentUnreferencedCount = evidence.unreferenced.filter((file) => file.recent).length;
    const orphanCandidates = evidence.unreferenced.length - recentUnreferencedCount;
    const summary = {
        ...header, complete: true, status, globalBlockingReasons: sorted(global), blockingReasons: reasons,
        orphanCandidates, recentUnreferencedCount,
        globalUnattributedCount: globalUnattributed.length,
        globalUnattributedReasons: sorted(globalUnattributed.map((r) => r.classification)),
        exitCode: status !== "NO_CHANGE" || orphanCandidates || globalUnattributed.length ? 1 : 0,
        selectedAccounts: plans.length, selectedReferences: scoped.length, proposals,
        blockedAccounts: plans.filter((a) => a.status === "BLOCKED").length,
        sharedGroups: grouped.size, affectedAccounts: proposals,
        metadataCorrections: plans.reduce((n, a) => n + a.references.filter(r => r.action === "CORRECT_PRIMARY_METADATA").length, 0),
        independentCopies: plans.reduce((n, a) => n + a.references.filter(r => r.action === "CREATE_INDEPENDENT_COPY").length, 0),
        additionalCopyBytes: plans.reduce((n, a) => n + a.additionalCopyBytes, 0n),
    };
    const plan = {
        ...summary, requestedUserId: userId, accounts: plans,
        unattributed: unattributed.sort(order).map((r) => reference(r, grouped, true)),
        groups: [...grouped.values()].sort((a, b) => a.pathSha256 < b.pathSha256 ? -1 : 1),
    };
    return { ...(output === "manifest" ? plan : summary), generatedAt: new Date().toISOString(), planDigest: planDigest(plan) };
}

export const renderPlan = (report) => JSON.stringify(report, decimal);
