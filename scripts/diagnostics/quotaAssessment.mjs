/**
 * Explains one uploader's quota without proposing a replacement value. The
 * first matching classification wins. Positive evidence of ambiguity precedes
 * incomplete coverage, and both precede a comparison that needs trusted sizes.
 */
const order = [
    ["UNSAFE_RELEASE", ["INDIVIDUAL_RELEASE_EXCEEDS_RECORDED", "OUTSTANDING_RELEASE_EXCEEDS_RECORDED"]],
    ["SHARED_REFERENCES", ["SHARED_PATH"]],
    ["LEGACY_OR_AMBIGUOUS", ["LEGACY_ZERO_SIZE", "INVALID_SIZE_OR_STATE", "PHYSICAL_SIZE_MISMATCH"]],
    ["MISSING_PHYSICAL_EVIDENCE", ["PHYSICAL_FILE_MISSING"]],
    [
        "INCOMPLETE_INSPECTION",
        ["MISSING_METADATA", "REFERENCE_COVERAGE_INCOMPLETE", "PHYSICAL_COVERAGE_INCOMPLETE"],
    ],
    ["RECORDED_BELOW_LOGICAL", ["RECORDED_BELOW_LOGICAL"]],
    ["RECORDED_ABOVE_LOGICAL", ["RECORDED_ABOVE_LOGICAL"]],
];

export function assess(row, evidence) {
    const metadataMissing = Boolean(row.missingMetadata) || row.recorded === null;
    const bytes = (value) => (metadataMissing ? null : BigInt(value ?? 0));
    const recorded = bytes(row.recorded);
    const active = bytes(row.activeBytes);
    const deleting = bytes(row.deletingBytes);
    const logical = metadataMissing ? null : active + deleting;
    const legacyZero = Number(row.legacyZero ?? 0);
    const reasons = [];
    const add = (condition, reason) => condition && reasons.push(reason);

    if (!metadataMissing) {
        add(BigInt(row.largestRelease ?? 0) > recorded, "INDIVIDUAL_RELEASE_EXCEEDS_RECORDED");
        add(BigInt(row.outstanding ?? 0) > recorded, "OUTSTANDING_RELEASE_EXCEEDS_RECORDED");
    }
    add(evidence.sharedReferences > 0, "SHARED_PATH");
    add(legacyZero > 0, "LEGACY_ZERO_SIZE");
    add(row.uncertain && legacyZero === 0, "INVALID_SIZE_OR_STATE");
    add(evidence.sizeMismatches > 0, "PHYSICAL_SIZE_MISMATCH");
    add(evidence.missingFiles > 0, "PHYSICAL_FILE_MISSING");
    add(metadataMissing, "MISSING_METADATA");
    add(!evidence.referencesComplete, "REFERENCE_COVERAGE_INCOMPLETE");
    add(evidence.physicalEvidence === "INCOMPLETE", "PHYSICAL_COVERAGE_INCOMPLETE");
    if (!metadataMissing) {
        add(recorded < logical, "RECORDED_BELOW_LOGICAL");
        add(recorded > logical, "RECORDED_ABOVE_LOGICAL");
    }

    const classification =
        order.find(([, matches]) => matches.some((reason) => reasons.includes(reason)))?.[0] ??
        "CONSISTENT";
    return {
        userId: row.id,
        classification,
        reasons,
        recorded,
        activePrimary: bytes(row.activePrimary),
        activeAttachments: bytes(row.activeAttachments),
        deleting,
        logical,
        // Negative when the account records less than its metadata. Not a repair amount.
        difference: metadataMissing ? null : recorded - logical,
        legacyZero,
        legacyZeroWithAttachments: Number(row.legacyZeroAttached ?? 0),
        ...evidence,
        // Only a plain mismatch with complete physical evidence can be reviewed
        // for a manual repair. It still needs backups and an approved plan.
        manualRepairReviewable:
            evidence.physicalEvidence === "COMPLETE" &&
            ["RECORDED_BELOW_LOGICAL", "RECORDED_ABOVE_LOGICAL"].includes(classification),
        needsInvestigation: classification !== "CONSISTENT",
    };
}

const magnitude = ({ difference }) =>
    difference === null ? -1n : difference < 0n ? -difference : difference;

/** Counts every account and keeps the largest differences within the sample limit. */
export function createAssessments(limit) {
    const accountClassifications = {};
    const accountAssessments = [];
    let needingInvestigation = 0;
    return {
        add(row, evidence) {
            const item = assess(row, evidence);
            accountClassifications[item.classification] =
                (accountClassifications[item.classification] ?? 0) + 1;
            if (!item.needsInvestigation) return;
            needingInvestigation++;
            const size = magnitude(item);
            let index = accountAssessments.length;
            while (index > 0 && magnitude(accountAssessments[index - 1]) < size) index--;
            if (index >= limit) return;
            accountAssessments.splice(index, 0, item);
            accountAssessments.length = Math.min(limit, accountAssessments.length);
        },
        report: () => ({
            accountClassifications,
            accountsNeedingInvestigation: needingInvestigation,
            accountAssessmentsOmitted: needingInvestigation - accountAssessments.length,
            accountAssessments,
        }),
    };
}
