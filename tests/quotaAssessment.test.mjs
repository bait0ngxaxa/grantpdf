// @vitest-environment node
import { expect, it } from "vitest";
import { assess, createAssessments } from "../scripts/diagnostics/quotaAssessment.mjs";

const evidence = {
    physicalEvidence: "COMPLETE",
    referencesComplete: true,
    sharedReferences: 0,
    missingFiles: 0,
    unconfirmedMissing: 0,
    unreadableFiles: 0,
    sizeMismatches: 0,
    deletingMissingFiles: 0,
    deletingUnreadableFiles: 0,
    deletingSizeMismatches: 0,
};
const row = (recorded, active, extra = {}) => ({
    id: 1, recorded: String(recorded), activeBytes: String(active), deletingBytes: "0", ...extra,
});

it.each([
    ["CONSISTENT", row(100, 100), {}, false],
    ["RECORDED_BELOW_LOGICAL", row(90, 100), {}, true],
    ["RECORDED_ABOVE_LOGICAL", row(110, 100), {}, true],
    ["LEGACY_OR_AMBIGUOUS", row(100, 100, { legacyZero: "1", uncertain: 1 }), {}, false],
    ["LEGACY_OR_AMBIGUOUS", row(90, 100, { uncertain: 1 }), {}, false],
    ["LEGACY_OR_AMBIGUOUS", row(90, 100), { sizeMismatches: 1 }, false],
    ["SHARED_REFERENCES", row(90, 100), { sharedReferences: 1 }, false],
    ["MISSING_PHYSICAL_EVIDENCE", row(100, 100), { missingFiles: 1 }, false],
    ["INCOMPLETE_INSPECTION", row(100, 100), { physicalEvidence: "INCOMPLETE" }, false],
    ["INCOMPLETE_INSPECTION", row(90, 100), { referencesComplete: false }, false],
    ["INCOMPLETE_INSPECTION", { id: 1, recorded: null, missingMetadata: 1 }, {}, false],
    ["UNSAFE_RELEASE", row(30, 0, { deletingBytes: "70", largestRelease: "70", outstanding: "70" }), {}, false],
    ["RECORDED_BELOW_LOGICAL", row(90, 100), { physicalEvidence: "NOT_INSPECTED" }, false],
])("classifies %s", (classification, account, override, reviewable) => {
    expect(assess(account, { ...evidence, ...override })).toMatchObject({
        classification,
        manualRepairReviewable: reviewable,
        needsInvestigation: classification !== "CONSISTENT",
    });
});

it("keeps exact differences beyond the safe integer range", () => {
    expect(assess(row("9007199254740993", "0"), evidence).difference).toBe(9007199254740993n);
});

it("reports missing metadata as unknown, never as zero", () => {
    expect(assess({ id: 1, recorded: null, missingMetadata: 1 }, evidence)).toMatchObject({
        recorded: null, logical: null, difference: null,
    });
});

it.each([0, 2])("counts every account and keeps the largest differences at limit %i", (limit) => {
    const assessments = createAssessments(limit);
    for (const [id, recorded] of [100, 95, 130, 80, 99].entries()) {
        assessments.add({ ...row(recorded, 100), id }, evidence);
    }
    const report = assessments.report(true);
    expect(report).toMatchObject({
        accountClassifications: { CONSISTENT: 1, RECORDED_BELOW_LOGICAL: 3, RECORDED_ABOVE_LOGICAL: 1 },
        accountsNeedingInvestigation: 4,
        accountAssessmentsOmitted: 4 - limit,
    });
    expect(report.accountAssessments.map((item) => item.userId)).toEqual([2, 3].slice(0, limit));
});

it.each([
    [{ missingFiles: 1 }, {}],
    [{ unconfirmedMissing: 1 }, {}],
    [{ unreadableFiles: 1 }, {}],
    [{ sizeMismatches: 1 }, {}],
    [{ sharedReferences: 1 }, {}],
    [{ deletingMissingFiles: 1 }, {}],
    [{ deletingUnreadableFiles: 1 }, {}],
    [{ deletingSizeMismatches: 1 }, {}],
    [{ referencesComplete: false }, {}],
    [{ physicalEvidence: "INCOMPLETE" }, {}],
    [{ physicalEvidence: "NOT_INSPECTED" }, {}],
    [{}, { pendingFiles: "1" }],
    [{}, { pendingReview: "1" }],
    [{}, { pendingRetry: "1" }],
    [{}, { pendingRetention: "1" }],
    [{}, { pendingUnverified: "1" }],
    [{}, { legacyZero: "1" }],
    [{}, { uncertain: 1 }],
    [{}, { missingMetadata: 1 }],
    [{}, { outstanding: "101" }],
])("does not offer a review with %j %j", (override, extra) => {
    expect(assess(row(100, 90), evidence).manualRepairReviewable).toBe(true);
    expect(assess(row(100, 90, extra), { ...evidence, ...override }).manualRepairReviewable).toBe(false);
});

it("withdraws verdicts from samples and totals after a partial account scan", () => {
    const assessments = createAssessments(5);
    for (const [id, recorded] of [100, 90].entries()) assessments.add({ ...row(recorded, 100), id }, evidence);
    assessments.add({ ...row(100, 100, { legacyZero: "1" }), id: 2 }, evidence);
    const report = assessments.report(false);
    expect(report).toMatchObject({
        accountClassifications: { INCOMPLETE_INSPECTION: 2, LEGACY_OR_AMBIGUOUS: 1 },
        accountsNeedingInvestigation: 3,
        accountAssessmentsOmitted: 1,
    });
    expect(report.accountAssessments[0]).toMatchObject({
        userId: 1,
        classification: "INCOMPLETE_INSPECTION",
        reasons: ["RECORDED_BELOW_LOGICAL", "ACCOUNT_SCAN_INCOMPLETE"],
        difference: -10n,
        manualRepairReviewable: false,
    });
});
