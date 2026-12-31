// Historical simulations only. Runtime storage has no account limit.
export const LEGACY_QUOTA_BYTES = 1073741824n;

/**
 * Explains one uploader's quota without proposing a replacement value. The
 * first matching classification wins. Positive evidence of ambiguity precedes
 * incomplete coverage and unfinished deletions, and all of them precede a
 * comparison that needs trusted sizes.
 */
const order = [
    ["UNSAFE_RELEASE", ["INDIVIDUAL_RELEASE_EXCEEDS_RECORDED", "OUTSTANDING_RELEASE_EXCEEDS_RECORDED"]],
    ["SHARED_REFERENCES", ["SHARED_PATH"]],
    ["LEGACY_OR_AMBIGUOUS", ["LEGACY_ZERO_SIZE", "INVALID_SIZE_OR_STATE", "PHYSICAL_SIZE_MISMATCH"]],
    ["MISSING_PHYSICAL_EVIDENCE", ["PHYSICAL_FILE_MISSING"]],
    [
        "INCOMPLETE_INSPECTION",
        [
            "MISSING_METADATA",
            "REFERENCE_COVERAGE_INCOMPLETE",
            "PHYSICAL_COVERAGE_INCOMPLETE",
            "PHYSICAL_FILE_UNCONFIRMED",
            "PHYSICAL_FILE_UNREADABLE",
            "ACCOUNT_SCAN_INCOMPLETE",
        ],
    ],
    [
        "PENDING_DELETION",
        [
            "PENDING_DELETION",
            "PENDING_REVIEW",
            "PENDING_RETRY",
            "PENDING_RETENTION",
            "PENDING_UNVERIFIED_ADMISSION",
            "DELETING_FILE_MISSING",
            "DELETING_FILE_UNREADABLE",
            "DELETING_FILE_SIZE_MISMATCH",
        ],
    ],
    ["RECORDED_BELOW_LOGICAL", ["RECORDED_BELOW_LOGICAL"]],
    ["RECORDED_ABOVE_LOGICAL", ["RECORDED_ABOVE_LOGICAL"]],
];
const comparisons = new Set(["RECORDED_BELOW_LOGICAL", "RECORDED_ABOVE_LOGICAL"]);

/** Everything derived from the reasons, so late evidence cannot leave a stale verdict. */
function conclude(item) {
    const classification =
        order.find(([, matches]) => matches.some((reason) => item.reasons.includes(reason)))?.[0] ??
        "CONSISTENT";
    return {
        ...item,
        classification,
        // An allowlist: only a plain mismatch with complete physical evidence can
        // start a human review. It never authorizes a change by itself.
        manualRepairReviewable:
            item.physicalEvidence === "COMPLETE" &&
            item.reasons.length > 0 &&
            item.reasons.every((reason) => comparisons.has(reason)),
        needsInvestigation: classification !== "CONSISTENT",
    };
}

export function assess(row, evidence) {
    const metadataMissing = Boolean(row.missingMetadata) || row.recorded === null;
    const bytes = (value) => (metadataMissing ? null : BigInt(value ?? 0));
    const recorded = bytes(row.recorded);
    const active = bytes(row.activeBytes);
    const deleting = bytes(row.deletingBytes);
    const outstandingRelease = bytes(row.outstanding);
    const largestRelease = bytes(row.largestRelease);
    const logical = metadataMissing ? null : active + deleting;
    const count = (value) => Number(value ?? 0);
    const legacyZero = count(row.legacyZero);
    const pending = {
        pendingDeletions: count(row.pendingFiles),
        pendingReview: count(row.pendingReview),
        pendingRetry: count(row.pendingRetry),
        pendingRetention: count(row.pendingRetention),
        pendingUnverified: count(row.pendingUnverified),
    };
    const reasons = [];
    const add = (condition, reason) => condition && reasons.push(reason);

    if (!metadataMissing) {
        add(largestRelease > recorded, "INDIVIDUAL_RELEASE_EXCEEDS_RECORDED");
        add(outstandingRelease > recorded, "OUTSTANDING_RELEASE_EXCEEDS_RECORDED");
    }
    add(evidence.sharedReferences > 0, "SHARED_PATH");
    add(legacyZero > 0, "LEGACY_ZERO_SIZE");
    add(row.uncertain && legacyZero === 0, "INVALID_SIZE_OR_STATE");
    add(evidence.sizeMismatches > 0, "PHYSICAL_SIZE_MISMATCH");
    add(evidence.missingFiles > 0, "PHYSICAL_FILE_MISSING");
    add(metadataMissing, "MISSING_METADATA");
    add(!evidence.referencesComplete, "REFERENCE_COVERAGE_INCOMPLETE");
    add(evidence.physicalEvidence === "INCOMPLETE", "PHYSICAL_COVERAGE_INCOMPLETE");
    add(evidence.unconfirmedMissing > 0, "PHYSICAL_FILE_UNCONFIRMED");
    add(evidence.unreadableFiles > 0, "PHYSICAL_FILE_UNREADABLE");
    // Counted by row, as a deletion of zero bytes is unfinished work too.
    add(pending.pendingDeletions > 0 || deleting > 0n, "PENDING_DELETION");
    add(pending.pendingReview > 0, "PENDING_REVIEW");
    add(pending.pendingRetry > 0, "PENDING_RETRY");
    add(pending.pendingRetention > 0, "PENDING_RETENTION");
    add(pending.pendingUnverified > 0, "PENDING_UNVERIFIED_ADMISSION");
    add(evidence.deletingMissingFiles > 0, "DELETING_FILE_MISSING");
    add(evidence.deletingUnreadableFiles > 0, "DELETING_FILE_UNREADABLE");
    add(evidence.deletingSizeMismatches > 0, "DELETING_FILE_SIZE_MISMATCH");
    if (!metadataMissing) {
        add(recorded < logical, "RECORDED_BELOW_LOGICAL");
        add(recorded > logical, "RECORDED_ABOVE_LOGICAL");
    }

    return conclude({
        userId: row.id,
        classification: null,
        reasons,
        recorded,
        activePrimary: bytes(row.activePrimary),
        activeAttachments: bytes(row.activeAttachments),
        deleting,
        logical,
        // Negative when the account records less than its metadata. Not a repair amount.
        difference: metadataMissing ? null : recorded - logical,
        outstandingRelease,
        largestRelease,
        legacyZero,
        legacyZeroWithAttachments: count(row.legacyZeroAttached),
        ...pending,
        ...evidence,
    });
}

const magnitude = ({ difference }) =>
    difference === null ? -1n : difference < 0n ? -difference : difference;

/** Counts every account and keeps the largest differences within the sample limit. */
export function createAssessments(limit) {
    const counts = new Map();
    const kept = [];
    const tally = (classification, n) =>
        counts.set(classification, (counts.get(classification) ?? 0) + n);
    return {
        add(row, evidence) {
            const item = assess(row, evidence);
            tally(item.classification, 1);
            if (!item.needsInvestigation) return;
            const size = magnitude(item);
            let index = kept.length;
            while (index > 0 && magnitude(kept[index - 1]) < size) index--;
            if (index >= limit) return;
            kept.splice(index, 0, item);
            kept.length = Math.min(limit, kept.length);
        },
        /**
         * After a partial account scan no verdict that relied on complete
         * coverage stands, neither in the samples nor in the totals.
         */
        report(scanComplete) {
            let accountAssessments = kept;
            if (!scanComplete) {
                accountAssessments = kept.map((item) =>
                    conclude({ ...item, reasons: [...item.reasons, "ACCOUNT_SCAN_INCOMPLETE"] }),
                );
                for (const weaker of ["PENDING_DELETION", ...comparisons, "CONSISTENT"]) {
                    const n = counts.get(weaker);
                    if (!n) continue;
                    counts.delete(weaker);
                    tally("INCOMPLETE_INSPECTION", n);
                }
            }
            let total = 0;
            for (const n of counts.values()) total += n;
            const investigating = total - (counts.get("CONSISTENT") ?? 0);
            return {
                accountClassifications: Object.fromEntries(counts),
                accountsNeedingInvestigation: investigating,
                accountAssessmentsOmitted: investigating - accountAssessments.length,
                accountAssessments,
            };
        },
    };
}
