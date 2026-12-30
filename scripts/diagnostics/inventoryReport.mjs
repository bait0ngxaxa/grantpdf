import { FILE_DELETION_STATUS } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { distinctBytes, opaqueId } from "./inventoryAssessment.mjs";
import { folders } from "./storage.mjs";

/** One group may span the whole table, so its members are bounded separately. */
const GROUP_REFERENCES = 50;
const DAY = 24 * 60 * 60 * 1000;
const ages = [
    [7, "1_TO_7_DAYS"],
    [30, "7_TO_30_DAYS"],
    [90, "30_TO_90_DAYS"],
    [365, "90_TO_365_DAYS"],
];
const questions = {
    COMPLETE_INSPECTION_FIRST: "Resolve the coverage problems and run the inventory again before using any conclusion.",
    RERUN_AFTER_CHANGES: "Data changed during the inspection. Run again before reading the affected accounts.",
    HISTORICAL_BILLING_POLICY: "Should verified historical files be charged (Policy A) or stay exempt (Policy B)?",
    HISTORICAL_RESERVATION_EVIDENCE: "Which historical files were charged when they were stored? The metadata cannot prove it.",
    RESERVATION_MODEL: "Policy B needs a durable reserved size per record before any metadata is corrected.",
    SHARED_PATH_HANDLING: "Should shared files stay shared (A1) or become independent copies (A2)?",
    CROSS_ACCOUNT_OWNERSHIP: "Which account owns a file that several accounts reference?",
    PENDING_DELETION_RESOLUTION: "Let pending deletions finish or review them before judging their accounts.",
    RECORD_INVESTIGATION: "Compare missing, mismatched or inconsistent records with backups and audit history.",
    BALANCE_INVESTIGATION: "Explain balances that historical attachments do not account for.",
    OVER_LIMIT_HANDLING: "What happens to accounts that exceed the quota now or under a policy?",
    ORPHAN_INVESTIGATION: "Compare unreferenced files with backups and history. They are not proven unused.",
};

const count = (list, test) => list.filter(test).length;
const total = (list, value) => list.reduce((sum, item) => sum + value(item), 0n);
const tally = (list, values) => {
    const counts = {};
    for (const item of list) for (const value of values(item)) counts[value] = (counts[value] ?? 0) + 1;
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
};
const byOpaqueId = (a, b) => (a.opaqueId < b.opaqueId ? -1 : a.opaqueId > b.opaqueId ? 1 : 0);
const category = (path) => path?.split("/")[0] ?? null;
const knownState = (state) => (Object.values(FILE_DELETION_STATUS).includes(state) ? state : "unknown");

function reference(record) {
    return {
        recordKind: record.kind,
        referenceId: record.id,
        parentFileId: record.parentId,
        uploaderId: record.userId,
        projectId: record.projectId,
        state: knownState(record.state),
        metadataBytes: record.bytes,
    };
}

function describeRecord(record, coverage) {
    const shared = record.references > 1;
    const live = record.state !== FILE_DELETION_STATUS.DELETED;
    return {
        ...reference(record),
        uploaderIsProjectOwner:
            record.projectOwnerId === null || record.projectOwnerId === undefined
                ? null
                : record.projectOwnerId === record.userId,
        storageCategory: category(record.path),
        pathId: record.path === null ? null : opaqueId(record.path),
        pathValid: record.path !== null,
        observedBytes: record.physicalUnknown ? null : record.size,
        observedMinusMetadataBytes: record.physicalUnknown || record.size === null ? null : record.size - record.bytes,
        fileExists:
            record.physicalUnknown ? null : record.size !== null
                ? true
                : record.error === "missing" && coverage.directories[category(record.path)].verification === "VERIFIED"
                  ? false
                  : null,
        metadataReadable: !record.physicalUnknown && record.size !== null,
        hardLinkCount: record.links,
        pathShared: shared ? true : record.path !== null && coverage.referencesComplete ? false : null,
        pathReferenceCount: record.path === null ? null : record.references,
        deletion:
            record.state === FILE_DELETION_STATUS.DELETING
                ? { evidence: record.marker, attempts: record.attempts, scheduled: record.scheduled }
                : null,
        reservationEvidence: record.reservation,
        classification: record.classification,
        reasons: [...record.reasons].sort(),
        metadataReviewCandidate: record.readiness.metadata === "METADATA_REVIEW_CANDIDATE",
        quotaImpactDeterminable: !record.unresolved && (!live || (!shared && record.reservation !== "UNKNOWN")),
        manualInvestigationRequired: record.finding,
        readiness: record.readiness,
    };
}

function describeGroup(group, inScope) {
    const { path, records, ...rest } = group;
    return {
        ...rest,
        storageCategory: category(path),
        referencesOutsideFilter: count(records, (record) => !inScope(record)),
        references: records.slice(0, GROUP_REFERENCES).map(reference),
        referencesOmitted: Math.max(0, records.length - GROUP_REFERENCES),
    };
}

/** A total is only final when every account was read and has a result. */
function policyTotals(accounts, definitive, pick) {
    const results = accounts.map((account) => ({ account, result: pick(account) }));
    const known = results.filter(({ result }) => result.proposedUsageBytes !== null);
    const subtotal = total(known, ({ result }) => result.proposedUsageBytes);
    const unresolved = results.filter(({ result }) => result.proposedUsageBytes === null);
    const complete = definitive && unresolved.length === 0;
    return {
        complete,
        totalProposedUsageBytes: complete ? subtotal : null,
        knownAccountsSubtotalBytes: subtotal,
        accountsComplete: count(results, ({ result }) => result.status === "COMPLETE"),
        accountsAssumptionDependent: count(results, ({ result }) => result.status === "ASSUMPTION_DEPENDENT"),
        accountsUnresolved: unresolved.length,
        unresolvedAccountsRecordedBytes: unresolved.some(({ account }) => account.recordedBytes === null)
            ? null : total(unresolved, ({ account }) => account.recordedBytes),
        accountsOverLimit: count(results, ({ result }) => result.overLimit === true),
        accountsOverLimitUnknown: count(results, ({ result }) => result.overLimit === null),
    };
}

function describeOrphans(evidence, limit, now) {
    const { directories: inspected, referencesComplete, revalidationComplete } = evidence.coverage;
    // Without the second read a reference created meanwhile would go unnoticed.
    const isUsable = (folder) =>
        referencesComplete &&
        revalidationComplete &&
        inspected[folder].traversed &&
        inspected[folder].verification !== "UNVERIFIED";
    const files = evidence.unreferenced.filter(({ folder }) => isUsable(folder));
    const directories = Object.fromEntries(
        folders.map((folder) => {
            const usable = isUsable(folder);
            const own = files.filter((file) => file.folder === folder && !file.recent);
            return [
                folder,
                {
                    status: usable ? "INSPECTED" : "NOT_VERIFIED",
                    candidates: usable ? own.length : null,
                    candidateBytes: usable ? total(own, ({ size }) => BigInt(size)) : null,
                },
            ];
        }),
    );
    const candidates = files
        .filter((file) => !file.recent)
        .map((file) => {
            const days = (now - file.changedAt) / DAY;
            return {
                // The same 24 characters as opaqueId(), which starts from the path.
                opaqueId: file.key.slice(0, 24),
                storageCategory: file.folder,
                observedBytes: BigInt(file.size),
                ageBucket: ages.find(([max]) => days < max)?.[1] ?? "OVER_365_DAYS",
                regularFile: true,
                directoryVerified: true,
                referenceCoverageComplete: true,
                possiblyInFlight: false,
                // Another name of the same file may still be referenced.
                multipleHardLinks: file.links > 1,
                investigationRequired: true,
            };
        })
        .sort(byOpaqueId);
    const complete = folders.every(isUsable);
    return {
        investigation: {
            status: complete ? "COMPLETE" : "INCOMPLETE",
            directories,
            candidateCount: complete ? candidates.length : null,
            candidateBytes: complete ? total(candidates, (file) => file.observedBytes) : null,
            // Younger than 24 hours. An upload may still be saving its record.
            recentUnreferencedCount: complete ? count(files, (file) => file.recent) : null,
            provenUnused: false,
        },
        candidates: candidates.slice(0, limit),
        omitted: Math.max(0, candidates.length - limit),
        found: candidates.length,
    };
}

/**
 * Filters and limits only what is printed. Totals always cover every account
 * and record in scope, and shared paths are judged from all references.
 */
export function buildInventoryReport({ evidence, inventory, options, startedAt, problems }) {
    const { coverage, limit } = inventory;
    const { userId, projectId, sampleLimit } = options;
    const filtered = userId !== null || projectId !== null;
    const inScope = (record) =>
        (userId === null || record.userId === userId) && (projectId === null || record.projectId === projectId);
    const finishedAt = new Date();

    const records = inventory.records.filter(inScope);
    const uploaders = new Set(records.map((record) => record.userId));
    let unattributed = records.some((record) =>
        (record.changed || record.state !== FILE_DELETION_STATUS.DELETED) &&
        (!record.parentExists || !record.ownerExists || !evidence.users.has(record.userId)));
    // Keep first-pass samples intact. Current matches select accounts, never synthetic records.
    function includeCurrentUploader(id) {
        uploaders.add(id);
        if (!evidence.users.has(id)) unattributed = true;
    }
    let incoming = 0;
    for (const row of evidence.late.records) {
        if (!inScope(row)) continue;
        includeCurrentUploader(row.userId);
        incoming++;
    }
    const changedMembership = new Set();
    for (const record of inventory.records) {
        if (!record.current) continue;
        if (inScope(record.current)) {
            includeCurrentUploader(record.current.userId);
            if (!inScope(record)) {
                changedMembership.add(record.path);
                incoming++;
            }
        } else if (inScope(record)) changedMembership.add(record.path);
    }
    const createdAccounts = count([...evidence.late.accounts], (id) =>
        (userId === null || id === userId) && (projectId === null || uploaders.has(id)));
    const accounts = inventory.accounts.filter(
        (account) => (userId === null || account.userId === userId) && (projectId === null || uploaders.has(account.userId)),
    );
    const groups = inventory.groups.filter((group) => group.records.some(inScope)).sort(byOpaqueId);
    const links = inventory.hardLinkGroups
        .filter((group) => group.records.some(inScope))
        .sort((a, b) => (a.opaqueIds[0] < b.opaqueIds[0] ? -1 : 1));
    const orphans = filtered
        ? null
        : describeOrphans(evidence, sampleLimit, Date.now());

    const listedAccounts = accounts.filter((account) => options.includeConsistent || account.finding);
    const listedRecords = records.filter((record) => options.includeConsistent || record.finding);
    const legacy = records.filter((record) => record.reasons.has("LEGACY_ZERO_WITH_PHYSICAL_BYTES"));
    const copyBytes = groups.map((group) => group.potentialAdditionalCopyBytes);
    const has = (...reasons) => (record) => reasons.some((reason) => record.reasons.has(reason));
    const stablePaths = records.filter((record) => !record.physicalUnknown && !changedMembership.has(record.path));
    const observed = distinctBytes(stablePaths);
    const isChanged = (item) => item.changed;
    const unsettled =
        count(records, isChanged) +
        count(accounts, (account) => account.reasons.includes("EVIDENCE_CHANGED")) +
        incoming + createdAccounts;

    const incompleteReasons = [
        ...problems,
        ...coverage.incomplete,
        ...(filtered && !accounts.length && !records.length && !incoming && !createdAccounts
            ? ["filterMatchedNothing"] : []),
    ];
    const complete = !incompleteReasons.length && coverage.physicalComplete && coverage.definitive;

    const accountTotal = (key) => total(accounts, (account) => account[key] ?? 0n);
    const accounted = complete && !unattributed && !unsettled;
    const logicalKnown = accounted && accounts.every((account) => account.logicalBytes !== null);
    const physicalKnown = complete && !incoming && stablePaths.length === records.length;
    const policyA = policyTotals(accounts, accounted, (account) => account.policyA);
    const policyB = policyTotals(accounts, accounted, (account) => account.policyB);
    const scenario = (key) =>
        policyTotals(accounts, accounted, ({ policyA: a }) => a.sharedOutcomes?.[key] ?? a);

    const unknownReservations = (account) => account.historicalReservationEvidence.unknownRecordCount > 0;
    const decisions = {
        COMPLETE_INSPECTION_FIRST: incompleteReasons.length,
        RERUN_AFTER_CHANGES: unsettled,
        HISTORICAL_BILLING_POLICY: count(accounts, unknownReservations),
        HISTORICAL_RESERVATION_EVIDENCE: count(records, (record) => record.reservation === "UNKNOWN"),
        RESERVATION_MODEL: count(accounts, (account) => account.policyB.requiresPerRecordReservation),
        SHARED_PATH_HANDLING: count(groups, (group) => group.liveReferenceCount > 1),
        CROSS_ACCOUNT_OWNERSHIP: count(groups, (group) => group.ownershipAmbiguous),
        PENDING_DELETION_RESOLUTION: count(records, has("PENDING_DELETION")),
        RECORD_INVESTIGATION: count(records, (record) => record.readiness.overall === "MANUAL_INVESTIGATION_REQUIRED"),
        BALANCE_INVESTIGATION: count(
            accounts,
            ({ recordedBytes, logicalBytes, historicalReservationEvidence: { status } }) =>
                recordedBytes !== null && logicalBytes !== null && recordedBytes !== logicalBytes &&
                status !== "BALANCE_MATCHES_SUPPORTED_RECORDS_ONLY",
        ),
        OVER_LIMIT_HANDLING: count(accounts, (account) => account.currentOverLimit || account.potentialOverLimit),
        ORPHAN_INVESTIGATION: orphans?.found ?? 0,
    };
    const manualDecisions = Object.entries(decisions)
        .filter(([, affected]) => affected > 0)
        .map(([code, affected]) => ({ code, affected, question: questions[code] }));
    const findings =
        manualDecisions.length > 0 ||
        accounts.some((account) => account.finding) ||
        records.some((record) => record.finding) ||
        groups.length > 0;

    return {
        schemaVersion: 1,
        readOnly: true,
        mutationsPerformed: 0,
        repairImplemented: false,
        automaticRepairAllowed: false,
        startedAt,
        finishedAt: finishedAt.toISOString(),
        filter: { userId, projectId, appliesTo: "OUTPUT_ONLY" },
        coverage: {
            status: complete ? "COMPLETE" : "INCOMPLETE",
            incompleteReasons,
            accountsComplete: coverage.accountsComplete,
            referencesComplete: coverage.referencesComplete,
            physicalComplete: coverage.physicalComplete,
            revalidationComplete: coverage.revalidationComplete,
            directories: coverage.directories,
            capacity: coverage.capacity,
            capacityExceeded: coverage.capacityExceeded,
            globalAccounts: inventory.accounts.length,
            globalRecords: inventory.records.length,
            // Unstable observations in the whole database, not corruption.
            changedRecords: count(inventory.records, isChanged),
            changedAccounts: count([...evidence.users.values()], isChanged),
            createdRecords: evidence.late.records.length,
            createdAccounts: evidence.late.accounts.size,
        },
        summary: {
            scope: filtered ? "FILTERED" : "ALL",
            accountsInspected: accounts.length,
            accountsUnaffected: count(accounts, (account) => !account.finding),
            accountsWithLegacyMetadata: count(accounts, (account) => account.legacyRecordCount > 0),
            accountsWithSharedReferences: count(accounts, (account) => account.sharedReferenceCount > 0),
            accountsRequiringManualInvestigation: count(accounts, (account) => account.manualDecisionRequired),
            accountsFullyDeterminable: count(
                accounts,
                ({ policyA: a, policyB: b }) => a.status === "COMPLETE" && b.status === "COMPLETE",
            ),
            accountsAssumptionDependent: count(
                accounts,
                ({ policyA: a, policyB: b }) =>
                    ![a.status, b.status].includes("UNRESOLVED") && [a.status, b.status].includes("ASSUMPTION_DEPENDENT"),
            ),
            accountsWithUnknownQuotaImpact: count(accounts, ({ policyA: a, policyB: b }) =>
                [a.status, b.status].includes("UNRESOLVED"),
            ),
            accountsCurrentlyOverLimit: count(accounts, (account) => account.currentOverLimit === true),
            accountsPotentiallyOverLimit: count(accounts, (account) => account.potentialOverLimit === true),
            recordedBytes: complete && !createdAccounts && !unattributed && accounts.every((a) => a.recordedBytes !== null)
                ? accountTotal("recordedBytes") : null,
            knownRecordedBytes: accountTotal("recordedBytes"),
            logicalBytes: logicalKnown ? accountTotal("logicalBytes") : null,
            knownLogicalBytes: accountTotal("logicalBytes"),
            deletingMetadataBytes: logicalKnown ? accountTotal("deletingMetadataBytes") : null,
            knownDeletingMetadataBytes: accountTotal("deletingMetadataBytes"),
            // By distinct path in every state. Hard links may share the same blocks.
            distinctReferencedPhysicalBytes: physicalKnown ? observed : null,
            knownDistinctReferencedPhysicalBytes: observed,
            verifiedLegacyPhysicalBytes: distinctBytes(legacy.filter((record) => !record.unresolved)),
            sharedReferenceGroups: groups.length,
            unresolvedSharedReferenceGroups: count(groups, (group) => group.potentialAdditionalCopyBytes === null),
            potentialAdditionalCopyBytes: !physicalKnown || copyBytes.includes(null) ? null : total(copyBytes, (bytes) => bytes),
            knownPotentialAdditionalCopyBytes: total(
                copyBytes.filter((bytes) => bytes !== null),
                (bytes) => bytes,
            ),
            omitted: {
                accounts: Math.max(0, listedAccounts.length - sampleLimit),
                records: Math.max(0, listedRecords.length - (options.includeRecords ? sampleLimit : 0)),
                sharedReferenceGroups: Math.max(0, groups.length - sampleLimit),
                hardLinkGroups: Math.max(0, links.length - sampleLimit),
                orphanCandidates: orphans?.omitted ?? 0,
            },
        },
        storageInventory: {
            records: records.length,
            primaryRecords: count(records, (record) => record.kind === "PRIMARY"),
            attachmentRecords: count(records, (record) => record.kind === "ATTACHMENT"),
            byState: tally(records, (record) => [knownState(record.state)]),
            byClassification: tally(records, (record) => [record.classification]),
            byReason: tally(records, (record) => record.reasons),
            byReservationEvidence: tally(records, (record) => [record.reservation]),
            byReadiness: tally(records, (record) => [record.readiness.overall]),
            metadataReviewCandidates: count(
                records,
                (record) => record.readiness.metadata === "METADATA_REVIEW_CANDIDATE",
            ),
        },
        policyComparison: {
            quotaLimitBytes: limit,
            hypothetical: true,
            policyA: {
                name: "INCLUDE_HISTORICAL_STORAGE",
                ...policyA,
                // Accounts without shared files keep their Policy A result here.
                sharedOutcomes: {
                    A1_SHARED_ONCE: scenario("A1_SHARED_ONCE"),
                    A2_INDEPENDENT_COPIES: scenario("A2_INDEPENDENT_COPIES"),
                },
                supportedByCurrentDataModel: { A1_SHARED_ONCE: false, A2_INDEPENDENT_COPIES: true },
            },
            policyB: {
                name: "EXEMPT_HISTORICAL_STORAGE",
                ...policyB,
                proposedExemptBytes: policyB.complete
                    ? total(accounts, (account) => account.policyB.proposedExemptBytes)
                    : null,
                unreservedReleaseRiskBytes: accounted && accounts.every((a) => a.policyB.unreservedReleaseRiskBytes !== null)
                    ? total(accounts, (account) => account.policyB.unreservedReleaseRiskBytes) : null,
                supportedByCurrentDataModel: accounts.some((account) => account.policyB.requiresPerRecordReservation)
                    ? false : policyB.complete ? true : null,
            },
        },
        manualDecisions,
        accountAssessments: listedAccounts.slice(0, sampleLimit).map(({ finding: _finding, ...account }) => account),
        sharedReferenceGroups: groups.slice(0, sampleLimit).map((group) => describeGroup(group, inScope)),
        hardLinkGroups: links.slice(0, sampleLimit).map(({ records: members, ...group }) => ({
            ...group,
            references: members.slice(0, GROUP_REFERENCES).map(reference),
        })),
        orphanInvestigation: orphans?.investigation ?? { status: "NOT_REPORTED_WITH_FILTER" },
        orphanCandidates: orphans?.candidates ?? [],
        recordAssessments: options.includeRecords
            ? listedRecords.slice(0, sampleLimit).map((record) => describeRecord(record, coverage))
            : [],
        limitations: [
            "MySQL and the filesystem are not one snapshot. Changes that revert between both reads stay unnoticed.",
            "Policy results are hypothetical and never approve a balance, a file size or a deletion.",
            "Reservation evidence comes from metadata and repository history. No per-record ledger exists.",
            "File contents are not read. Sizes come from filesystem metadata.",
        ],
        exitCode: complete ? (findings ? 1 : 0) : 2,
    };
}

export function renderInventory(report, format) {
    const json = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? String(v) : v));
    if (format === "json") return json(report);
    const lines = (title, list) => [`${title} (${list.length})`, ...list.map((item) => "  " + json(item))];
    return [
        `storage inventory ${report.startedAt} – ${report.finishedAt} read-only exit ${report.exitCode}`,
        `coverage ${json(report.coverage)}`,
        `summary ${json(report.summary)}`,
        `inventory ${json(report.storageInventory)}`,
        `policy A ${json(report.policyComparison.policyA)}`,
        `policy B ${json(report.policyComparison.policyB)}`,
        ...lines("decisions", report.manualDecisions),
        ...lines("accounts", report.accountAssessments),
        ...lines("shared paths", report.sharedReferenceGroups),
        ...lines("hard links", report.hardLinkGroups),
        `orphans ${json(report.orphanInvestigation)}`,
        ...lines("orphan candidates", report.orphanCandidates),
        ...lines("records", report.recordAssessments),
        ...report.limitations,
    ].join("\n");
}
