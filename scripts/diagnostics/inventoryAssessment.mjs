import { FILE_DELETION_STATUS as State } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { assess, LEGACY_QUOTA_BYTES } from "./quotaAssessment.mjs";
import { digest } from "./storage.mjs";

/** Same identifier as the D07 samples of diagnostics:integrity. Grouping never uses it. */
export const opaqueId = (path) => digest(path).slice(0, 24);

const pathErrors = {
    invalidPath: ["INVALID_STORAGE_PATH", "INCOMPLETE_EVIDENCE"],
    outsideRoot: ["INVALID_STORAGE_PATH", "INCOMPLETE_EVIDENCE"],
    symbolicLink: ["UNSAFE_FILESYSTEM_OBJECT", "INCOMPLETE_EVIDENCE"],
    directory: ["UNSAFE_FILESYSTEM_OBJECT", "INCOMPLETE_EVIDENCE"],
    specialFile: ["UNSAFE_FILESYSTEM_OBJECT", "INCOMPLETE_EVIDENCE"],
    permissionDenied: ["UNREADABLE_FILE", "INCOMPLETE_EVIDENCE"],
    filesystemError: ["UNREADABLE_FILE", "INCOMPLETE_EVIDENCE"],
    directoryUnavailable: ["INCOMPLETE_EVIDENCE"],
};
const pendingReasons = {
    review: "MANUAL_REVIEW_REQUIRED",
    retry: "PENDING_RETRY",
    retention: "PENDING_RETENTION",
    admitted: "PENDING_ADMITTED",
};
// The first match names the record. All other reasons stay listed next to it.
const classifications = [
    "EVIDENCE_CHANGED",
    "INVALID_STORAGE_PATH",
    "UNSAFE_FILESYSTEM_OBJECT",
    "UNREADABLE_FILE",
    "MISSING_PARENT",
    "MISSING_OWNER",
    "UNKNOWN_STATE",
    "INVALID_METADATA_SIZE",
    "MISSING_ACTIVE_FILE",
    "MANUAL_REVIEW_REQUIRED",
    "UNVERIFIED_DELETION",
    "DELETING_FILE_SIZE_MISMATCH",
    "DELETING_FILE_MISSING",
    "NONZERO_SIZE_MISMATCH",
    "ATTACHMENT_ZERO_SIZE_MISMATCH",
    "HARD_LINK_AMBIGUITY",
    "INCOMPLETE_EVIDENCE",
    "SHARED_REFERENCE",
    "ZERO_SIZE_WITH_ATTACHMENTS",
    "LEGACY_ZERO_WITH_PHYSICAL_BYTES",
    "PENDING_DELETION",
    "VERIFIED_EMPTY_FILE",
    "HISTORICAL_DELETED_REFERENCE",
    "CONSISTENT_METADATA",
];
const harmless = new Set([
    "VERIFIED_EMPTY_FILE",
    "HISTORICAL_DELETED_REFERENCE",
    "DELETED_FILE_RETAINED",
    "CONSISTENT_METADATA",
]);
/** No quota component is computed from a record with one of these. */
const unresolvable = new Set([
    "EVIDENCE_CHANGED",
    "INCOMPLETE_EVIDENCE",
    "INVALID_STORAGE_PATH",
    "UNSAFE_FILESYSTEM_OBJECT",
    "UNREADABLE_FILE",
    "MISSING_PARENT",
    "MISSING_OWNER",
    "UNKNOWN_STATE",
    "INVALID_METADATA_SIZE",
    "MISSING_ACTIVE_FILE",
    "NONZERO_SIZE_MISMATCH",
    "ATTACHMENT_ZERO_SIZE_MISMATCH",
    "DELETING_FILE_SIZE_MISMATCH",
    "ZERO_SIZE_PENDING_DELETION",
    "HARD_LINK_AMBIGUITY",
]);
const missingEvidence = new Set([
    "EVIDENCE_CHANGED",
    "INCOMPLETE_EVIDENCE",
    "INVALID_STORAGE_PATH",
    "UNSAFE_FILESYSTEM_OBJECT",
    "UNREADABLE_FILE",
    "HARD_LINK_AMBIGUITY",
]);
const investigate = new Set([
    "MISSING_PARENT",
    "MISSING_OWNER",
    "UNKNOWN_STATE",
    "INVALID_METADATA_SIZE",
    "MISSING_ACTIVE_FILE",
    "NONZERO_SIZE_MISMATCH",
    "ATTACHMENT_ZERO_SIZE_MISMATCH",
    "DELETING_FILE_SIZE_MISMATCH",
    "ZERO_SIZE_PENDING_DELETION",
    "MANUAL_REVIEW_REQUIRED",
    "UNVERIFIED_DELETION",
]);
/** Strongest blocker first. Readiness never authorizes a change. */
const readinessOrder = [
    "STORAGE_EVIDENCE_INCOMPLETE",
    "MANUAL_INVESTIGATION_REQUIRED",
    "PENDING_DELETION_BLOCKED",
    "CROSS_OWNER_REVIEW_REQUIRED",
    "SHARED_PATH_REVIEW_REQUIRED",
    "HISTORICAL_RESERVATION_UNKNOWN",
    "QUOTA_POLICY_DECISION_REQUIRED",
    "METADATA_REVIEW_CANDIDATE",
    "NO_ACTION_REQUIRED",
];
const strongest = (values) =>
    readinessOrder.find((value) => values.includes(value)) ?? "NO_ACTION_REQUIRED";
const sum = (list, value) => list.reduce((total, item) => total + value(item), 0n);
const distinct = (list, value) => new Set(list.map(value)).size;
const isLive = (record) => record.state !== State.DELETED;
/** Files are counted once per path, whatever the number of references. */
export function distinctBytes(records) {
    const sizes = new Map();
    for (const { path, size } of records) if (path !== null && size !== null) sizes.set(path, size);
    let total = 0n;
    for (const size of sizes.values()) total += size;
    return total;
}

/** Computed once per path, as one group may hold a large part of the table. */
function groupFacts(records) {
    const live = records.filter(isLive);
    return {
        count: records.length,
        crossAccount: distinct(records, (record) => record.userId) > 1,
        crossProject: distinct(records, (record) => record.projectId) > 1,
        liveCount: live.length,
        liveCrossAccount: distinct(live, (record) => record.userId) > 1,
        deleting: live.some((record) => record.state === State.DELETING),
        // Set once every record has its reasons.
        unresolved: false,
    };
}

/**
 * Simulates the retired policy for historical comparisons only. A positive
 * size cannot establish that an actual reservation occurred, particularly
 * for records created after retirement.
 */
function reservationEvidence(record) {
    if (!isLive(record)) return "NOT_APPLICABLE";
    if (record.kind === "PRIMARY" && record.bytes === 0n && record.size === 0n) return "NOT_APPLICABLE";
    const charged = record.kind === "PRIMARY" || (record.parentBytes ?? 0n) > 0n;
    if (record.bytes <= 0n || !charged) return "UNKNOWN";
    return record.size !== null && record.size !== record.bytes ? "CONFLICTING" : "SUPPORTED_BY_METADATA";
}

function recordReasons(record, group, coverage) {
    const reasons = new Set();
    const add = (condition, ...values) => condition && values.forEach((value) => reasons.add(value));
    const { state, bytes, size, error } = record;
    const active = state === State.ACTIVE;
    const deleting = state === State.DELETING;
    const live = isLive(record);
    const verification = coverage.directories[record.path?.split("/")[0]]?.verification;

    add(record.changed, "EVIDENCE_CHANGED", "INCOMPLETE_EVIDENCE");
    add(!record.parentExists, "MISSING_PARENT");
    add(record.parentExists && !record.ownerExists, "MISSING_OWNER");
    add(!Object.values(State).includes(state), "UNKNOWN_STATE");
    add(bytes < 0n, "INVALID_METADATA_SIZE");
    add(live && !(coverage.referencesComplete && coverage.revalidationComplete), "INCOMPLETE_EVIDENCE");

    if (error === "missing") {
        const confirmed = verification === "VERIFIED" && !record.changed;
        add(!live, "HISTORICAL_DELETED_REFERENCE");
        add(live && !confirmed, "INCOMPLETE_EVIDENCE");
        add(active && confirmed, "MISSING_ACTIVE_FILE");
        // The file may be gone because only the final state change is left.
        add(deleting && confirmed, "DELETING_FILE_MISSING");
    } else if (error) add(true, ...(pathErrors[error] ?? ["INCOMPLETE_EVIDENCE"]));
    else {
        add(live && verification === "UNVERIFIED", "INCOMPLETE_EVIDENCE");
        add(record.links > 1, "HARD_LINK_AMBIGUITY");
        add(!live, "HISTORICAL_DELETED_REFERENCE", "DELETED_FILE_RETAINED");
        if (live && size === bytes) add(true, size === 0n ? "VERIFIED_EMPTY_FILE" : "CONSISTENT_METADATA");
        else if (deleting) add(true, "DELETING_FILE_SIZE_MISMATCH");
        else if (live && bytes === 0n)
            add(true, record.kind === "PRIMARY" ? "LEGACY_ZERO_WITH_PHYSICAL_BYTES" : "ATTACHMENT_ZERO_SIZE_MISMATCH");
        else add(live, "NONZERO_SIZE_MISMATCH");
    }
    add(live && record.kind === "PRIMARY" && bytes === 0n && record.attachments > 0, "ZERO_SIZE_WITH_ATTACHMENTS");
    if (deleting) {
        add(true, "PENDING_DELETION", pendingReasons[record.marker] ?? "UNVERIFIED_DELETION");
        add(bytes === 0n, "ZERO_SIZE_PENDING_DELETION");
    }
    if (group.count > 1) {
        add(true, "SHARED_REFERENCE");
        add(group.crossAccount, "CROSS_ACCOUNT_REFERENCE");
        add(group.crossProject, "CROSS_PROJECT_REFERENCE");
    }
    return reasons;
}

function recordReadiness(record, reasons, reservation) {
    const any = (set) => [...reasons].some((reason) => set.has(reason));
    const blocked = any(missingEvidence)
        ? "STORAGE_EVIDENCE_INCOMPLETE"
        : any(investigate)
          ? "MANUAL_INVESTIGATION_REQUIRED"
          : reasons.has("PENDING_DELETION")
            ? "PENDING_DELETION_BLOCKED"
            : null;
    const separation = reasons.has("CROSS_ACCOUNT_REFERENCE")
        ? "CROSS_OWNER_REVIEW_REQUIRED"
        : reasons.has("SHARED_REFERENCE")
          ? "SHARED_PATH_REVIEW_REQUIRED"
          : "NO_ACTION_REQUIRED";
    const history =
        reservation === "UNKNOWN" || reservation === "CONFLICTING"
            ? "HISTORICAL_RESERVATION_UNKNOWN"
            : "NO_ACTION_REQUIRED";
    const metadata =
        blocked ??
        (reasons.has("LEGACY_ZERO_WITH_PHYSICAL_BYTES") ? "METADATA_REVIEW_CANDIDATE" : "NO_ACTION_REQUIRED");
    const quota = strongest([
        blocked ?? "NO_ACTION_REQUIRED",
        separation,
        history === "NO_ACTION_REQUIRED" ? history : "QUOTA_POLICY_DECISION_REQUIRED",
    ]);
    return { metadata, quota, separation, reservation: history, overall: strongest([metadata, quota, separation, history]) };
}

function describeGroup(path, records, definitive) {
    const live = records.filter(isLive);
    const primaries = records.filter((record) => record.kind === "PRIMARY");
    const attached = records.filter((record) => record.kind === "ATTACHMENT");
    const states = new Set(records.map((record) => record.state));
    const uploaders = distinct(records, (record) => record.userId);
    const projects = distinct(records, (record) => record.projectId);
    const parents = new Set(attached.map((record) => record.parentId));
    const unsettled = records.some((record) => record.unresolved || record.changed);
    const pending = live.some((record) => record.state === State.DELETING);
    const size = records.some((record) => record.physicalUnknown) ? null : records[0].size;
    const relations = [
        [uploaders === 1 && projects === 1 && primaries.length > 0 && attached.length > 0, "PRIMARY_AND_ATTACHMENT_SAME_ACCOUNT_AND_PROJECT"],
        [uploaders === 1 && primaries.length > 1, "MULTIPLE_PRIMARIES_SAME_ACCOUNT"],
        [attached.length > 1, "MULTIPLE_ATTACHMENTS"],
        [projects > 1, "CROSS_PROJECT"],
        [uploaders > 1, "CROSS_ACCOUNT"],
        [states.has(State.ACTIVE) && states.has(State.DELETING), "ACTIVE_AND_DELETING"],
        [states.has(State.ACTIVE) && states.has(State.DELETED), "ACTIVE_AND_DELETED"],
    ].flatMap(([matches, relation]) => (matches ? [relation] : []));
    const complete = definitive && !unsettled;
    return {
        path,
        records,
        opaqueId: opaqueId(path),
        assessmentStatus: complete ? "COMPLETE" : "INCOMPLETE",
        relations,
        referenceCount: records.length,
        liveReferenceCount: live.length,
        distinctUploaderCount: uploaders,
        distinctProjectCount: projects,
        primaryReferenceCount: primaries.length,
        attachmentReferenceCount: attached.length,
        distinctAttachmentParentCount: parents.size,
        parentSharesPath: primaries.some((record) => parents.has(record.id)),
        observedPhysicalBytes: size,
        logicalMetadataBytes: sum(live, (record) => record.bytes),
        hasZeroMetadata: live.some((record) => record.bytes === 0n),
        hasPendingDeletion: pending,
        hasReview: live.some((record) => record.reasons.has("MANUAL_REVIEW_REQUIRED")),
        ownershipAmbiguous: uploaders > 1,
        independentCopiesMayBeRequired: live.length > 1,
        // Hypothetical. One live reference would keep the existing file.
        potentialAdditionalCopyBytes:
            complete && !pending && size !== null ? size * BigInt(Math.max(0, live.length - 1)) : null,
        blocksRepairAssessment: true,
    };
}

function hardLinks(records) {
    const inodes = new Map();
    for (const record of records) {
        if (!(record.links > 1)) continue;
        const paths = inodes.get(record.identity) ?? new Map();
        paths.set(record.path, record);
        inodes.set(record.identity, paths);
    }
    return [...inodes.values()].map((paths) => ({
        records: [...paths.values()],
        opaqueIds: [...paths.keys()].map(opaqueId).sort(),
        observedPhysicalBytes: [...paths.values()].some((record) => record.changed) ? null : [...paths.values()][0].size,
        linkCount: [...paths.values()][0].links,
        // Other names may be staging files, orphans or outside the storage root.
        linksWithoutReference: Math.max(0, [...paths.values()][0].links - paths.size),
    }));
}

/** Two decimals from integer arithmetic. Null when there is nothing to divide by. */
export function percent(bytes, limit) {
    if (bytes === null || limit <= 0n) return null;
    const scaled = (bytes * 10000n) / limit;
    return `${scaled / 100n}.${String(scaled % 100n).padStart(2, "0")}`;
}

function outcome(usage, recorded, limit, assumptions, reasons) {
    const known = usage !== null && recorded !== null;
    return {
        status: !known ? "UNRESOLVED" : assumptions.length ? "ASSUMPTION_DEPENDENT" : "COMPLETE",
        proposedUsageBytes: known ? usage : null,
        proposedRemainingBytes: known ? limit - usage : null,
        deltaBytes: known ? usage - recorded : null,
        proposedPercent: known ? percent(usage, limit) : null,
        overLimit: known ? usage > limit : null,
        assumptions,
        reasons,
    };
}

/**
 * Computes what the balance would be under each policy, never what to add to
 * the current one. An existing reservation is therefore not charged twice.
 */
function simulate(account, live, groups, coverage, limit) {
    const { recorded, logical } = account;
    const parts = {
        supportedReservationBytes: 0n,
        historicalPhysicalBytes: 0n,
        pendingDeletionBytes: 0n,
        sharedOnceBytes: 0n,
        sharedPerReferenceBytes: 0n,
        exemptReferenceBytes: 0n,
    };
    let trusted = 0n; // Charged by both policies for paths with one live reference, and by B for shared ones.
    let independent = 0n;
    let unresolved = 0;
    let unresolvedShared = 0;
    let crossAccount = 0;
    let unknown = 0;
    let pending = 0;
    let sharedLive = 0;
    const exempt = [];
    const once = new Set();
    for (const record of live) {
        const group = groups.get(record.path);
        // A record without a valid path has no group and is always unresolved.
        if (record.unresolved || !group || group.unresolved) {
            unresolved++;
            continue;
        }
        const shared = group.liveCount > 1;
        if (shared && group.deleting) {
            unresolvedShared++;
            continue;
        }
        if (record.state === State.DELETING) {
            // Still reserved until the deletion is finalized.
            pending++;
            parts.pendingDeletionBytes += record.bytes;
            independent += record.bytes;
            trusted += record.bytes;
            continue;
        }
        if (record.reservation === "UNKNOWN") {
            unknown++;
            exempt.push(record);
            parts.exemptReferenceBytes += record.size;
        } else {
            parts.supportedReservationBytes += record.bytes;
            trusted += record.bytes;
        }
        if (!shared) {
            independent += record.size;
            if (record.reservation === "UNKNOWN") parts.historicalPhysicalBytes += record.size;
            continue;
        }
        sharedLive++;
        parts.sharedPerReferenceBytes += record.size;
        if (group.liveCrossAccount) crossAccount++;
        else if (!once.has(record.path)) {
            once.add(record.path);
            parts.sharedOnceBytes += record.size;
        }
    }

    const definitive = coverage.definitive && !account.changed && recorded !== null;
    const reasons = [];
    const note = (condition, reason) => condition && reasons.push(reason);
    note(!coverage.definitive, "INSPECTION_INCOMPLETE");
    note(account.changed, "EVIDENCE_CHANGED");
    note(unresolved > 0, "UNRESOLVED_RECORDS");
    note(unresolvedShared > 0, "SHARED_WITH_PENDING_DELETION");
    const solid = definitive && !unresolved && !unresolvedShared;

    const common = [];
    if (solid && recorded !== logical) common.push("RECORDED_DIFFERENCE_IS_UNEXPLAINED");
    if (pending) common.push("PENDING_DELETION_REMAINS_CHARGED");

    const chargeAssumptions = [...common];
    if (unknown) chargeAssumptions.push("VERIFIED_PHYSICAL_SIZE_IS_CHARGED", "EARLIER_RESERVATION_IS_UNPROVEN");
    const sharedOnceUsage = solid && !crossAccount ? independent + parts.sharedOnceBytes : null;
    const perReferenceUsage = solid ? independent + parts.sharedPerReferenceBytes : null;
    const build = (usage, assumptions, extra = []) =>
        outcome(usage, recorded, limit, assumptions, [...reasons, ...extra]);
    const sharedOutcomes = sharedLive
        ? {
              A1_SHARED_ONCE: build(
                  sharedOnceUsage,
                  [...chargeAssumptions, "SHARED_BYTES_CHARGED_ONCE_TO_THE_ONLY_UPLOADER"],
                  crossAccount ? ["CROSS_ACCOUNT_ALLOCATION_UNDECIDED"] : [],
              ),
              A2_INDEPENDENT_COPIES: build(perReferenceUsage, [
                  ...chargeAssumptions,
                  "EVERY_LIVE_REFERENCE_GETS_ITS_OWN_COPY",
                  ...(crossAccount ? ["EVERY_ACCOUNT_KEEPS_ITS_REFERENCE"] : []),
              ]),
          }
        : null;
    const agreed = !sharedLive || (sharedOnceUsage !== null && sharedOnceUsage === perReferenceUsage);
    const policyA = {
        ...build(
            solid && agreed ? independent + parts.sharedOnceBytes : null,
            chargeAssumptions,
            agreed ? [] : ["SHARED_PATH_POLICY_DECISION_REQUIRED"],
        ),
        // Known part only. It is neither an upper nor a lower bound.
        knownSubtotalBytes: independent,
        sharedOutcomes,
    };

    // A balance that differs from the supported part may hold a real reservation
    // for a historical file. Exempting that file would then erase it.
    const contradicted = solid && unknown > 0 && recorded !== trusted;
    const policyB = {
        ...build(
            solid && !contradicted ? trusted : null,
            [
                ...(unknown ? common.filter((item) => item !== "RECORDED_DIFFERENCE_IS_UNEXPLAINED") : common),
                ...(unknown ? ["HISTORICAL_FILES_WERE_NEVER_RESERVED"] : []),
                ...(sharedLive ? ["SHARED_RESERVATIONS_ARE_KEPT_PER_REFERENCE"] : []),
            ],
            contradicted ? ["HISTORICAL_RESERVATION_CANNOT_BE_SEPARATED"] : [],
        ),
        knownSubtotalBytes: trusted,
        proposedChargeableBytes: solid && !contradicted ? trusted : null,
        proposedExemptBytes: solid && !contradicted ? distinctBytes(exempt) : null,
        knownExemptCandidateBytes: distinctBytes(exempt),
        // Historical exposure under the former size-based release rule.
        unreservedReleaseRiskBytes: solid ? parts.exemptReferenceBytes : null,
        requiresPerRecordReservation: unknown > 0,
    };

    const evidence = !solid
        ? "INCOMPLETE"
        : !unknown
          ? "NOT_REQUIRED"
          : recorded === trusted
            ? "BALANCE_MATCHES_SUPPORTED_RECORDS_ONLY"
            : recorded === logical
              ? "BALANCE_MATCHES_ALL_METADATA"
              : "BALANCE_UNEXPLAINED";
    const scenarios = [policyA, ...Object.values(sharedOutcomes ?? {}), policyB].map((item) => item.overLimit);
    return {
        policyA,
        policyB,
        components: { ...parts, unresolvedRecords: unresolved + unresolvedShared, crossAccountRecords: crossAccount },
        historicalReservationEvidence: {
            status: evidence,
            unknownRecordCount: unknown,
            // A matching total never proves a single reservation.
            individuallyProven: false,
        },
        policyComparison: {
            outcome:
                policyA.proposedUsageBytes === null || policyB.proposedUsageBytes === null
                    ? "UNDETERMINED"
                    : policyA.proposedUsageBytes === policyB.proposedUsageBytes
                      ? "IDENTICAL"
                      : "DIFFERENT",
            differenceBytes:
                policyA.proposedUsageBytes === null || policyB.proposedUsageBytes === null
                    ? null
                    : policyA.proposedUsageBytes - policyB.proposedUsageBytes,
        },
        // Unknown unless some scenario exceeds the limit or all of them are known.
        potentialOverLimit: scenarios.includes(true) ? true : scenarios.includes(null) ? null : false,
    };
}

/** The aggregates of the D09 query, so both reports share one classification. */
function quotaRow(user, records) {
    const live = records.filter(isLive);
    const parents = new Map(live.filter((r) => r.kind === "PRIMARY").map((r) => [r.id, r]));
    const charges = new Map([...parents].map(([id, record]) => [id, record.bytes]));
    const attached = live.filter((record) => record.kind === "ATTACHMENT");
    for (const record of attached)
        if (charges.has(record.parentId)) charges.set(record.parentId, charges.get(record.parentId) + record.bytes);
    const primaries = [...parents.values()];
    const inState = (state) => primaries.filter((record) => record.state === state);
    const active = inState(State.ACTIVE);
    const deleting = inState(State.DELETING);
    const charge = (record) => charges.get(record.id);
    const release = (record) => (charge(record) > 0n ? charge(record) : 0n);
    const marked = (...markers) => deleting.filter((record) => markers.includes(record.marker)).length;
    const zero = active.filter((record) => record.bytes === 0n);
    return {
        id: user.id,
        recorded: user.recorded,
        missingMetadata: false,
        activeBytes: sum(active, charge),
        deletingBytes: sum(deleting, charge),
        activePrimary: sum(active, (record) => record.bytes),
        activeAttachments: sum(attached.filter((r) => r.state === State.ACTIVE), (record) => record.bytes),
        largestRelease: deleting.map(release).reduce((max, value) => (value > max ? value : max), 0n),
        outstanding: sum(deleting, release),
        legacyZero: zero.length,
        legacyZeroAttached: zero.filter((record) => record.attachments > 0).length,
        pendingFiles: deleting.length,
        pendingReview: marked("review"),
        pendingRetry: marked("retry"),
        pendingRetention: marked("retention"),
        pendingUnverified: marked("none", "unknown", "legacy"),
        uncertain:
            primaries.some((record) => record.bytes === 0n) ||
            attached.some((record) => record.bytes <= 0n) ||
            primaries.length > active.length + deleting.length,
    };
}

function assessAccount(user, records, groups, coverage, evidence, limit) {
    const live = records.filter(isLive);
    const current = assess(quotaRow(user, records), evidence);
    const account = { recorded: current.recorded, logical: current.logical, changed: user.changed };
    const simulation = simulate(account, live, groups, coverage, limit);
    const zero = live.filter((record) => record.reasons.has("LEGACY_ZERO_WITH_PHYSICAL_BYTES"));
    const metadataKnown = coverage.definitive && !user.changed && live.every((r) => Object.values(State).includes(r.state));
    const reasons = new Set(user.changed ? [] : current.reasons);
    for (const record of records)
        for (const reason of record.reasons) if (!harmless.has(reason)) reasons.add(reason);
    if (user.changed) reasons.add("EVIDENCE_CHANGED");
    if (!coverage.definitive) reasons.add("INSPECTION_INCOMPLETE");

    const pick = (key) => strongest(records.map((record) => record.readiness[key]));
    const blocked = !coverage.definitive || user.changed ? ["STORAGE_EVIDENCE_INCOMPLETE"] : [];
    const quotaStates = [pick("quota"), ...blocked];
    if (simulation.historicalReservationEvidence.unknownRecordCount) quotaStates.push("QUOTA_POLICY_DECISION_REQUIRED");
    // A difference that historical attachments do not account for has no file to blame.
    if (
        metadataKnown && current.recorded !== current.logical &&
        simulation.historicalReservationEvidence.status !== "BALANCE_MATCHES_SUPPORTED_RECORDS_ONLY"
    )
        quotaStates.push("MANUAL_INVESTIGATION_REQUIRED");
    const readiness = {
        metadata: strongest([pick("metadata"), ...blocked]),
        quota: strongest(quotaStates),
        separation: strongest([pick("separation"), ...blocked]),
        reservation: strongest([pick("reservation"), ...blocked]),
    };
    readiness.overall = strongest([readiness.metadata, readiness.separation]);
    const verified = live.filter((record) => !record.physicalUnknown && record.size !== null && !record.unresolved);
    const physicalKnown = coverage.definitive && !user.membershipChanged &&
        live.every((record) => !record.physicalUnknown && Object.values(State).includes(record.state));
    const recorded = user.balanceChanged || !coverage.revalidationComplete ? null : current.recorded;
    const overLimit = recorded === null ? null : recorded > limit;
    return {
        userId: user.id,
        accountStatus: ["active", "deleted"].includes(user.status) ? user.status : "unknown",
        currentClassification: user.changed ? "EVIDENCE_CHANGED" : current.classification,
        quotaLimitBytes: limit,
        recordedBytes: recorded,
        logicalBytes: metadataKnown ? current.logical : null,
        recordedMinusLogicalBytes: metadataKnown ? current.difference : null,
        activePrimaryMetadataBytes: metadataKnown ? current.activePrimary : null,
        activeAttachmentMetadataBytes: metadataKnown ? current.activeAttachments : null,
        deletingMetadataBytes: metadataKnown ? current.deleting : null,
        outstandingReleaseBytes: metadataKnown ? current.outstandingRelease : null,
        currentRemainingBytes: recorded === null ? null : limit - recorded,
        currentPercent: percent(recorded, limit),
        currentOverLimit: overLimit,
        verifiedPrimaryPhysicalBytes: distinctBytes(verified.filter((record) => record.kind === "PRIMARY")),
        verifiedAttachmentPhysicalBytes: distinctBytes(verified.filter((record) => record.kind === "ATTACHMENT")),
        distinctReferencedPhysicalBytes: physicalKnown ? distinctBytes(live) : null,
        verifiedHistoricalPhysicalBytes: distinctBytes(verified.filter((r) => r.reservation === "UNKNOWN")),
        liveRecordCount: live.length,
        legacyRecordCount: zero.length,
        sharedReferenceCount: records.filter((record) => record.reasons.has("SHARED_REFERENCE")).length,
        ...simulation,
        readiness,
        manualDecisionRequired: readiness.overall !== "NO_ACTION_REQUIRED",
        reasons: [...reasons].sort(),
        finding: readiness.overall !== "NO_ACTION_REQUIRED" || records.some((record) => record.finding),
    };
}

/**
 * Turns the collected evidence into conclusions. It runs after every phase has
 * ended, so a late failure cannot leave an earlier verdict in place.
 *
 * @param {Awaited<ReturnType<typeof import("./inventoryEvidence.mjs").collectEvidence>>} evidence
 * @param {boolean} historical
 */
function assessReferences(evidence, historical) {
    const { accountsComplete, referencesComplete, revalidationComplete } = evidence.coverage;
    const coverage = {
        ...evidence.coverage,
        definitive: accountsComplete && referencesComplete && revalidationComplete,
    };
    const byPath = new Map();
    const byUser = new Map([...evidence.users.keys()].map((id) => [id, []]));
    const records = evidence.records.map((record) => ({ ...record }));
    const push = (map, key, record) => {
        const list = map.get(key);
        if (list) list.push(record);
        else map.set(key, [record]);
    };
    for (const record of records) {
        if (record.path !== null) push(byPath, record.path, record);
        if (byUser.has(record.userId)) byUser.get(record.userId).push(record);
    }
    const facts = new Map([...byPath].map(([path, list]) => [path, groupFacts(list)]));
    for (const record of records) {
        const group = facts.get(record.path) ?? groupFacts([record]);
        record.references = group.count;
        if (historical) record.reservation = reservationEvidence(record);
        record.reasons = recordReasons(record, group, coverage);
        record.unresolved = record.changed || (isLive(record) && [...record.reasons].some((reason) => unresolvable.has(reason)));
        if (record.unresolved && record.path !== null) group.unresolved = true;
        if (historical) record.readiness = recordReadiness(record, record.reasons, record.reservation);
        record.classification = classifications.find((reason) => record.reasons.has(reason)) ?? "INCOMPLETE_EVIDENCE";
        record.finding = [...record.reasons].some((reason) => !harmless.has(reason));
    }
    const groups = [];
    for (const [path, list] of byPath)
        if (list.length > 1) groups.push(describeGroup(path, list, coverage.definitive));
    return { coverage, records, groups, byUser, facts };
}

export function integrityReferences(evidence) {
    const { coverage, records, groups } = assessReferences(evidence, false);
    const accounts = [...evidence.users.values()].map(({ id, status }) => ({ userId: id, accountStatus: status }));
    return { coverage, records, groups, accounts };
}

export function assessInventory(evidence, limit = LEGACY_QUOTA_BYTES) {
    const { coverage, records, groups, byUser, facts } = assessReferences(evidence, true);
    return {
        coverage,
        limit,
        records,
        groups,
        hardLinkGroups: hardLinks(records),
        accounts: [...evidence.users.values()].map((user) =>
            assessAccount(user, byUser.get(user.id), facts, coverage, evidence.account(user.id), limit),
        ),
    };
}
