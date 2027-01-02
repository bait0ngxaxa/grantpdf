// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { parsePlan } from "../scripts/diagnostics/storage-repair-plan.mjs";
import { checksum, collectPlanEvidence } from "../scripts/diagnostics/repairSources.mjs";
import { admit } from "../scripts/maintenance/review.mjs";
import { buildPlan as integrityPlan } from "../scripts/diagnostics/filePlan.mjs";
import { buildPlan, planDigest, renderPlan } from "../scripts/diagnostics/repairPlan.mjs";
import { connection } from "../scripts/diagnostics/reader.mjs";
import { parseInventory } from "../scripts/diagnostics/storage-inventory.mjs";
import { collectEvidence } from "../scripts/diagnostics/inventoryEvidence.mjs";
import { assessInventory, opaqueId, percent } from "../scripts/diagnostics/inventoryAssessment.mjs";
import { buildInventoryReport, renderInventory } from "../scripts/diagnostics/inventoryReport.mjs";
import { LEGACY_QUOTA_BYTES as LIMIT } from "../scripts/diagnostics/quotaAssessment.mjs";

vi.mock("node:fs/promises", async (original) => {
    const actual = await original();
    const lstat = async (path, options) => {
        if (String(path).includes("denied")) throw Object.assign(Error(), { code: "EACCES" });
        return actual.lstat(path, options);
    };
    return { ...actual, default: { ...actual, lstat }, lstat };
});

let root;
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "inventory-"));
    for (const folder of ["documents", "attachments", "reports"]) await mkdir(join(root, folder));
});
afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
});

/** Tables in memory behind the same keyset queries the tool sends to MySQL. */
function database({ users, files = [], attachments = [], owners = {} }) {
    const tables = { users, files, attachments };
    const known = (id) => (tables.users.some((user) => user.id === id) ? id : null);
    const relation = (file) => ({
        userId: file?.userId ?? null,
        owner: known(file?.userId),
        projectId: file?.projectId ?? null,
        projectOwner: owners[file?.projectId] ?? null,
        state: file ? (file.state ?? "active") : null,
        marker: file?.marker ?? "none",
        attempts: 0,
        scheduled: 0,
    });
    const statements = [];
    const read = async (query) => {
        statements.push(query.sql);
        const page = (rows) => {
            const paged = query.sql.includes("WHERE t.id>?");
            const size = query.values.at(-1);
            const after = paged ? query.values.at(-2) : 0;
            return rows.filter((row) => row.id > after).sort((a, b) => a.id - b.id).slice(0, size);
        };
        if (query.sql.includes("FROM User t"))
            return page(tables.users.map(({ id, recorded, status = "active" }) => ({ id, status, recorded: String(recorded) })));
        if (query.sql.includes("FROM UserFile t"))
            return page(
                tables.files.map((file) => ({
                    id: file.id,
                    path: file.path,
                    ...(query.sql.includes("t.fileExtension") ? { fileExtension: "pdf" } : {}),
                    bytes: String(file.bytes),
                    attachments: BigInt(tables.attachments.filter(({ parent }) => parent === file.id).length),
                    ...relation(file),
                })),
            );
        if (!query.sql.includes("FROM AttachmentFile t")) throw Error("unexpected statement");
        return page(
            tables.attachments.map((item) => {
                const parent = tables.files.find(({ id }) => id === item.parent);
                return {
                    id: item.id,
                    parent: item.parent,
                    parentId: parent?.id ?? null,
                    parentBytes: parent ? String(parent.bytes) : null,
                    path: item.path,
                    bytes: String(item.bytes),
                    attachment: 1,
                    ...relation(parent),
                };
            }),
        );
    };
    return { tables, read, statements };
}
async function store(sizes) {
    for (const [path, size] of Object.entries(sizes)) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), Buffer.alloc(size));
    }
}
async function inspect(data, { flags = [], capacity, wrap, signal = new AbortController().signal } = {}) {
    const options = { ...parseInventory(["--include-records", "--include-consistent", ...flags]), root };
    const source = database(data);
    const read = wrap ? wrap(source) : source.read;
    const evidence = await collectEvidence(read, options, signal, capacity);
    const inventory = assessInventory(evidence);
    const report = JSON.parse(
        renderInventory(
            buildInventoryReport({ evidence, inventory, options, startedAt: "2026-01-01T00:00:00.000Z", problems: [] }),
            "json",
        ),
    );
    return {
        report,
        statements: source.statements,
        account: (id) => report.accountAssessments.find((item) => item.userId === id),
        file: (id) => report.recordAssessments.find((r) => r.recordKind === "PRIMARY" && r.referenceId === id),
        attachment: (id) => report.recordAssessments.find((r) => r.recordKind === "ATTACHMENT" && r.referenceId === id),
    };
}
const user = (recorded, id = 1) => ({ id, recorded });
const file = (id, path, bytes, extra = {}) => ({ id, path, bytes, userId: 1, projectId: 1, ...extra });

describe("command line", () => {
    it("uses bounded defaults and accepts the full historical set explicitly", () => {
        expect(parseInventory([])).toMatchObject({
            format: "text", batchSize: 100, concurrency: 2, sampleLimit: 100,
            userId: null, projectId: null, includeRecords: false, includeConsistent: false,
        });
        expect(
            parseInventory(["--format=json", "--sample-limit=1000", "--user-id=7", "--project-id=9", "--include-records"]),
        ).toMatchObject({ format: "json", sampleLimit: 1000, userId: 7, projectId: 9, includeRecords: true });
    });
    it.each([
        "--apply", "--execute", "--repair", "--fix", "--delete=1", "--cleanup", "--backfill", "--unknown", "--unknown=1",
        "text", "--format=html", "--format", "--storage-root=storage", "--batch-size=0", "--batch-size=1001",
        "--batch-size=1.5", "--batch-size=1e2", "--concurrency=9", "--concurrency= 2", "--sample-limit=-1",
        "--sample-limit=1001", "--sample-limit=0x10", "--user-id=0", "--user-id=01", "--user-id=2147483648",
        "--user-id=9007199254740993", "--project-id=1,2", "--include-records=true", "--help",
    ])("rejects %s", (arg) => expect(() => parseInventory([arg])).toThrow());
    it("rejects repeated options", () => {
        expect(() => parseInventory(["--user-id=1", "--user-id=2"])).toThrow();
    });
    it("never falls back to DATABASE_URL or echoes input", () => {
        const run = (args, url = "") =>
            spawnSync(process.execPath, ["scripts/diagnostics/storage-inventory.mjs", ...args], {
                encoding: "utf8",
                env: { DATABASE_URL: "mysql://secret:secret@127.0.0.1:1/test", DIAGNOSTICS_DATABASE_URL: url },
            });
        expect(run(["--help"]).status).toBe(0);
        expect(run([]).stderr).toContain("DIAGNOSTICS_DATABASE_URL");
        expect(run(["--apply"]).stderr).toContain("no mutation mode");
        const unreachable = "mysql://secret:secret@127.0.0.1:1/secret";
        for (const result of [run([]), run(["--secret"]), run([], "mysql://secret"), run([], unreachable)]) {
            expect(result.status).toBe(2);
            expect(result.stdout).toBe("");
            expect(result.stderr).not.toContain("secret");
        }
        expect(() => connection(undefined)).toThrow();
    });
});

describe("file metadata", () => {
    it("separates matching, zero, empty, mismatched and missing files", async () => {
        await store({ "documents/ok": 5, "documents/old": 7, "documents/empty": 0, "documents/parent": 9, "documents/diff": 4, "attachments/a": 3 });
        const { file: get, attachment, report } = await inspect({
            users: [user(5)],
            files: [
                file(1, "documents/ok", 5), file(2, "documents/old", 0), file(3, "documents/empty", 0),
                file(4, "documents/parent", 0), file(5, "documents/diff", 6), file(6, "documents/gone", 1),
                file(7, "documents/history", 1, { state: "deleted" }),
            ],
            attachments: [{ id: 1, parent: 4, path: "attachments/a", bytes: 3 }],
        });
        expect(get(1)).toMatchObject({
            classification: "CONSISTENT_METADATA", reservationEvidence: "SUPPORTED_BY_METADATA",
            pathShared: false, readiness: { overall: "NO_ACTION_REQUIRED" },
        });
        expect(get(2)).toMatchObject({
            classification: "LEGACY_ZERO_WITH_PHYSICAL_BYTES", observedMinusMetadataBytes: "7",
            metadataReviewCandidate: true, quotaImpactDeterminable: false, reservationEvidence: "UNKNOWN",
            readiness: { metadata: "METADATA_REVIEW_CANDIDATE", quota: "QUOTA_POLICY_DECISION_REQUIRED" },
        });
        expect(get(3)).toMatchObject({ classification: "VERIFIED_EMPTY_FILE", observedBytes: "0", metadataReviewCandidate: false });
        expect(get(4).reasons).toEqual(["LEGACY_ZERO_WITH_PHYSICAL_BYTES", "ZERO_SIZE_WITH_ATTACHMENTS"]);
        expect(attachment(1)).toMatchObject({ classification: "CONSISTENT_METADATA", reservationEvidence: "UNKNOWN" });
        expect(get(5)).toMatchObject({
            classification: "NONZERO_SIZE_MISMATCH", observedMinusMetadataBytes: "-2", reservationEvidence: "CONFLICTING",
            readiness: { overall: "MANUAL_INVESTIGATION_REQUIRED" },
        });
        expect(get(6)).toMatchObject({ classification: "MISSING_ACTIVE_FILE", fileExists: false, observedBytes: null });
        expect(get(7)).toMatchObject({ classification: "HISTORICAL_DELETED_REFERENCE", manualInvestigationRequired: false });
        expect(report.exitCode).toBe(1);
        expect(report.coverage.status).toBe("COMPLETE");
    });
    it("keeps every deletion state apart from corruption", async () => {
        await store({ "documents/ok": 1, "documents/diff": 4, "documents/zero": 2, "documents/review": 1 });
        const deleting = (marker) => ({ state: "deleting", marker });
        const { file: get, account } = await inspect({
            users: [user(9)],
            files: [
                file(1, "documents/ok", 1), file(2, "documents/gone", 2, deleting("retry")),
                file(3, "documents/diff", 3, deleting("retention")), file(4, "documents/zero", 0, deleting("admitted")),
                file(5, "documents/review", 1, deleting("review")), file(6, "documents/gone2", 2, deleting("legacy")),
            ],
        });
        expect(get(2).reasons).toEqual(["DELETING_FILE_MISSING", "PENDING_DELETION", "PENDING_RETRY"]);
        expect(get(3).reasons).toEqual(["DELETING_FILE_SIZE_MISMATCH", "PENDING_DELETION", "PENDING_RETENTION"]);
        expect(get(4).reasons).toContain("ZERO_SIZE_PENDING_DELETION");
        expect(get(5)).toMatchObject({ classification: "MANUAL_REVIEW_REQUIRED", deletion: { evidence: "review" } });
        expect(get(6)).toMatchObject({ classification: "UNVERIFIED_DELETION" });
        expect(get(2).readiness.overall).toBe("PENDING_DELETION_BLOCKED");
        for (const id of [2, 3, 4, 5, 6]) expect(get(id).metadataReviewCandidate).toBe(false);
        expect(account(1)).toMatchObject({
            outstandingReleaseBytes: "8",
            policyA: { status: "UNRESOLVED", proposedUsageBytes: null, overLimit: null },
            policyB: { status: "UNRESOLVED", proposedUsageBytes: null },
        });
    });
    it("reports broken relationships without inventing an uploader", async () => {
        await store({ "documents/a": 1, "attachments/b": 1 });
        const { report, file: get, attachment } = await inspect({
            users: [user(0)],
            files: [file(1, "documents/a", 1, { userId: 99 })],
            attachments: [{ id: 1, parent: 77, path: "attachments/b", bytes: 1 }],
        });
        expect(get(1).classification).toBe("MISSING_OWNER");
        expect(attachment(1)).toMatchObject({ classification: "MISSING_PARENT", uploaderId: null });
        expect(report.exitCode).not.toBe(0);
    });
    it.each([
        ["../private", "INVALID_STORAGE_PATH"],
        ["/etc/private", "INVALID_STORAGE_PATH"],
        ["tmp/private", "INVALID_STORAGE_PATH"],
        ["documents/link/private", "UNSAFE_FILESYSTEM_OBJECT"],
        ["documents/folder", "UNSAFE_FILESYSTEM_OBJECT"],
        ["documents/denied", "UNREADABLE_FILE"],
    ])("never trusts or prints %s", async (path, reason) => {
        await store({ "documents/ok": 2, "documents/denied": 3, "reports/private": 1 });
        await mkdir(join(root, "documents/folder"));
        await symlink(join(root, "reports"), join(root, "documents/link"), "junction");
        const { report, file: get } = await inspect({
            users: [user(2)],
            files: [file(1, "documents/ok", 2), file(2, path, 0)],
        });
        expect(get(2).reasons).toEqual(expect.arrayContaining([reason, "INCOMPLETE_EVIDENCE"]));
        // Unreadable is unknown, never an empty file.
        expect(get(2)).toMatchObject({ observedBytes: null, fileExists: null, metadataReadable: false });
        expect(report.exitCode).toBe(2);
        expect(report.accountAssessments[0].policyA.proposedUsageBytes).toBeNull();
        expect(JSON.stringify(report)).not.toMatch(/private|denied|folder|link\/|documents\//);
    });
    it("does not settle the size of files that share an inode", async () => {
        await store({ "documents/one": 6 });
        await link(join(root, "documents/one"), join(root, "documents/two"));
        const { report, file: get, account } = await inspect({
            users: [user(12)],
            files: [file(1, "documents/one", 6), file(2, "documents/two", 6)],
        });
        expect(get(1).reasons).toContain("HARD_LINK_AMBIGUITY");
        expect(report.sharedReferenceGroups).toEqual([]);
        expect(report.hardLinkGroups).toEqual([
            expect.objectContaining({
                opaqueIds: [opaqueId("documents/one"), opaqueId("documents/two")].sort(),
                linkCount: 2, linksWithoutReference: 0, observedPhysicalBytes: "6",
            }),
        ]);
        expect(account(1).policyA.status).toBe("UNRESOLVED");
    });
    it("does not report an unavailable or empty mount as lost files", async () => {
        const data = { users: [user(3)], files: [file(1, "documents/a", 1), file(2, "documents/b", 2)] };
        for (const prepare of [async () => {}, () => rm(root, { recursive: true })]) {
            await prepare();
            const { report, file: get } = await inspect(data);
            expect(get(1)).toMatchObject({ classification: "INCOMPLETE_EVIDENCE", fileExists: null });
            expect(report.storageInventory.byReason.MISSING_ACTIVE_FILE).toBeUndefined();
            expect(report.coverage.incompleteReasons).toContain("directory.documents");
            expect(report.summary.distinctReferencedPhysicalBytes).toBeNull();
            expect(report.exitCode).toBe(2);
        }
    });
});

describe("shared references", () => {
    it("groups every relation across pages and keeps outside references under a filter", async () => {
        await store({ "attachments/s1": 10, "documents/s2": 20, "attachments/s3": 30, "documents/s4": 40, "documents/s5": 50, "documents/s6": 60 });
        const data = {
            users: [user(0), user(0, 2)],
            files: [
                file(1, "storage/attachments/s1", 0), file(2, "documents/s2", 20), file(3, "documents\\s2", 20),
                file(4, "documents/s4", 40), file(5, "documents/s4", 40, { userId: 2, projectId: 2 }),
                file(6, "documents/s5", 50), file(7, "documents/s5", 50, { state: "deleting", marker: "retry" }),
                file(8, "documents/s6", 60), file(9, "documents/s6", 60, { state: "deleted", projectId: 3 }),
            ],
            attachments: [
                { id: 1, parent: 2, path: "attachments/s1", bytes: 10 },
                { id: 2, parent: 2, path: "attachments/s3", bytes: 30 },
                { id: 3, parent: 3, path: "attachments/s3", bytes: 30 },
            ],
        };
        const { report } = await inspect(data, { flags: ["--batch-size=1"] });
        const group = (path) => report.sharedReferenceGroups.find((item) => item.opaqueId === opaqueId(path));
        expect(report.sharedReferenceGroups).toHaveLength(6);
        expect(group("attachments/s1").relations).toEqual(["PRIMARY_AND_ATTACHMENT_SAME_ACCOUNT_AND_PROJECT"]);
        expect(group("documents/s2").relations).toEqual(["MULTIPLE_PRIMARIES_SAME_ACCOUNT"]);
        expect(group("attachments/s3")).toMatchObject({
            relations: ["MULTIPLE_ATTACHMENTS"], distinctAttachmentParentCount: 2, potentialAdditionalCopyBytes: "30",
        });
        expect(group("documents/s4")).toMatchObject({
            relations: ["CROSS_PROJECT", "CROSS_ACCOUNT"], ownershipAmbiguous: true, distinctUploaderCount: 2,
        });
        expect(group("documents/s5")).toMatchObject({
            relations: ["MULTIPLE_PRIMARIES_SAME_ACCOUNT", "ACTIVE_AND_DELETING"],
            hasPendingDeletion: true, potentialAdditionalCopyBytes: null,
        });
        expect(group("documents/s6")).toMatchObject({
            relations: ["MULTIPLE_PRIMARIES_SAME_ACCOUNT", "CROSS_PROJECT", "ACTIVE_AND_DELETED"],
            liveReferenceCount: 1, potentialAdditionalCopyBytes: "0",
        });
        // Each path once, although twelve references would add up to more.
        expect(report.summary.distinctReferencedPhysicalBytes).toBe("210");
        expect(report.summary).toMatchObject({ potentialAdditionalCopyBytes: null, unresolvedSharedReferenceGroups: 1 });

        for (const flag of ["--user-id=2", "--project-id=2"]) {
            const { report: filtered, file: get } = await inspect(data, { flags: [flag] });
            expect(filtered.recordAssessments).toHaveLength(1);
            expect(get(5)).toMatchObject({ pathShared: true, pathReferenceCount: 2, readiness: { separation: "CROSS_OWNER_REVIEW_REQUIRED" } });
            expect(filtered.sharedReferenceGroups).toEqual([
                expect.objectContaining({ opaqueId: opaqueId("documents/s4"), referenceCount: 2, referencesOutsideFilter: 1 }),
            ]);
            expect(filtered.accountAssessments.map((item) => item.userId)).toEqual([2]);
            expect(filtered.accountAssessments[0].policyA.sharedOutcomes).toMatchObject({
                A1_SHARED_ONCE: { proposedUsageBytes: null, reasons: ["CROSS_ACCOUNT_ALLOCATION_UNDECIDED"] },
                A2_INDEPENDENT_COPIES: { proposedUsageBytes: "40", status: "ASSUMPTION_DEPENDENT" },
            });
            expect(filtered.orphanInvestigation).toEqual({ status: "NOT_REPORTED_WITH_FILTER" });
        }
    });
    it("reports an unknown filter as insufficient instead of clean", async () => {
        const { report } = await inspect({ users: [user(0)] }, { flags: ["--user-id=5"] });
        expect(report.exitCode).toBe(2);
        expect(report.coverage.incompleteReasons).toEqual(["filterMatchedNothing"]);
    });
});

/** Synthetic copy of the shape behind the known -190290 difference. */
async function historicalAccount() {
    await store({ "attachments/first": 20681, "attachments/second": 169609, "documents/parent": 5000, "documents/new": 30810 });
    return {
        users: [user(30810)],
        files: [
            file(1, "attachments/first", 0), file(2, "attachments/second", 0),
            file(3, "documents/parent", 0), file(4, "documents/new", 30810),
        ],
        attachments: [
            { id: 1, parent: 3, path: "attachments/first", bytes: 20681 },
            { id: 2, parent: 3, path: "attachments/second", bytes: 169609 },
        ],
    };
}
describe("quota simulation", () => {
    it("explains the known historical difference without approving it", async () => {
        const { report, account } = await inspect(await historicalAccount());
        const item = account(1);
        expect(item).toMatchObject({
            recordedBytes: "30810", logicalBytes: "221100", recordedMinusLogicalBytes: "-190290",
            activePrimaryMetadataBytes: "30810", activeAttachmentMetadataBytes: "190290",
            legacyRecordCount: 3, sharedReferenceCount: 4, currentClassification: "SHARED_REFERENCES",
            distinctReferencedPhysicalBytes: "226100", manualDecisionRequired: true,
            historicalReservationEvidence: {
                status: "BALANCE_MATCHES_SUPPORTED_RECORDS_ONLY", unknownRecordCount: 5, individuallyProven: false,
            },
            readiness: { quota: "SHARED_PATH_REVIEW_REQUIRED", reservation: "HISTORICAL_RESERVATION_UNKNOWN" },
        });
        expect(item.policyA).toMatchObject({ status: "UNRESOLVED", proposedUsageBytes: null, overLimit: null });
        expect(item.policyA.reasons).toEqual(["SHARED_PATH_POLICY_DECISION_REQUIRED"]);
        expect(item.policyA.sharedOutcomes.A1_SHARED_ONCE).toMatchObject({ proposedUsageBytes: "226100", deltaBytes: "195290" });
        expect(item.policyA.sharedOutcomes.A2_INDEPENDENT_COPIES).toMatchObject({ proposedUsageBytes: "416390", deltaBytes: "385580" });
        expect(item.policyB).toMatchObject({
            status: "ASSUMPTION_DEPENDENT", proposedUsageBytes: "30810", deltaBytes: "0",
            proposedExemptBytes: "195290", unreservedReleaseRiskBytes: "385580", requiresPerRecordReservation: true,
            assumptions: expect.arrayContaining(["HISTORICAL_FILES_WERE_NEVER_RESERVED"]),
        });
        expect(report.sharedReferenceGroups).toHaveLength(2);
        expect(report.sharedReferenceGroups.flatMap((group) => group.references)).toHaveLength(4);
        expect(report.summary).toMatchObject({
            distinctReferencedPhysicalBytes: "226100", potentialAdditionalCopyBytes: "190290", verifiedLegacyPhysicalBytes: "195290",
        });
        expect(report.policyComparison.policyA).toMatchObject({ complete: false, totalProposedUsageBytes: null });
        expect(report.policyComparison.policyB).toMatchObject({ supportedByCurrentDataModel: false });
        expect(report).toMatchObject({
            readOnly: true, mutationsPerformed: 0, repairImplemented: false, automaticRepairAllowed: false,
        });
        expect(report.manualDecisions.map(({ code }) => code)).toEqual([
            "SHARED_PATH_HANDLING",
        ]);
    });
    it("charges or exempts independent legacy files next to trusted reservations", async () => {
        await store({ "documents/old": 70, "documents/new": 30 });
        const files = [file(1, "documents/old", 0), file(2, "documents/new", 30)];
        const { account } = await inspect({ users: [user(30)], files });
        expect(account(1)).toMatchObject({
            // Equal balances do not hide the ambiguity.
            recordedMinusLogicalBytes: "0", manualDecisionRequired: true,
            components: { supportedReservationBytes: "30", historicalPhysicalBytes: "70" },
            policyA: { status: "ASSUMPTION_DEPENDENT", proposedUsageBytes: "100", deltaBytes: "70", sharedOutcomes: null },
            policyB: { status: "ASSUMPTION_DEPENDENT", proposedUsageBytes: "30", proposedExemptBytes: "70" },
            policyComparison: { outcome: "DIFFERENT", differenceBytes: "70" },
        });
        // The 50 extra bytes may be a real reservation of the old file.
        const ambiguous = (await inspect({ users: [user(80)], files })).account(1);
        expect(ambiguous.historicalReservationEvidence.status).toBe("BALANCE_UNEXPLAINED");
        expect(ambiguous.policyA).toMatchObject({ proposedUsageBytes: "100", deltaBytes: "20" });
        expect(ambiguous.policyB).toMatchObject({
            status: "UNRESOLVED", proposedUsageBytes: null, overLimit: null, knownSubtotalBytes: "30",
            reasons: ["HISTORICAL_RESERVATION_CANNOT_BE_SEPARATED"],
        });
    });
    it("does not exempt attachments that the balance appears to include", async () => {
        await store({ "documents/parent": 5, "attachments/a": 8 });
        const { account } = await inspect({
            users: [user(8)],
            files: [file(1, "documents/parent", 0)],
            attachments: [{ id: 1, parent: 1, path: "attachments/a", bytes: 8 }],
        });
        expect(account(1).historicalReservationEvidence.status).toBe("BALANCE_MATCHES_ALL_METADATA");
        expect(account(1).policyB.proposedUsageBytes).toBeNull();
        expect(account(1).policyA.proposedUsageBytes).toBe("13");
    });
    it("keeps a verified pending deletion charged but blocked", async () => {
        await store({ "documents/a": 4, "documents/b": 6 });
        const { account } = await inspect({
            users: [user(10)],
            files: [file(1, "documents/a", 4), file(2, "documents/b", 6, { state: "deleting", marker: "retention" })],
        });
        expect(account(1)).toMatchObject({
            deletingMetadataBytes: "6",
            policyA: { status: "ASSUMPTION_DEPENDENT", proposedUsageBytes: "10", assumptions: ["PENDING_DELETION_REMAINS_CHARGED"] },
            readiness: { overall: "PENDING_DELETION_BLOCKED" },
        });
    });

    // Sizes above a few bytes are injected, so no large file is written.
    const simulated = (recorded, records, coverage = {}) =>
        assessInventory({
            users: new Map([[1, { id: 1, status: "active", recorded, changed: false }]]),
            records: records.map(([bytes, size, extra], id) => ({
                kind: "PRIMARY", id, parentId: null, parentExists: true, userId: 1, ownerExists: true, projectId: 1,
                state: "active", bytes, parentBytes: null, attachments: 0, marker: "none", path: "documents/" + id,
                error: null, size, links: 1, identity: String(id), changed: false, ...extra,
            })),
            account: () => ({
                physicalEvidence: "COMPLETE", referencesComplete: true, sharedReferences: 0, missingFiles: 0,
                unconfirmedMissing: 0, unreadableFiles: 0, sizeMismatches: 0, deletingMissingFiles: 0,
                deletingUnreadableFiles: 0, deletingSizeMismatches: 0,
            }),
            coverage: {
                accountsComplete: true, referencesComplete: true, revalidationComplete: true,
                directories: { documents: { verification: "VERIFIED" } }, ...coverage,
            },
        }).accounts[0];
    it("treats the limit as usable and never clamps what exceeds it", () => {
        expect(simulated(0n, [[0n, LIMIT]]).policyA).toMatchObject({
            proposedRemainingBytes: 0n, overLimit: false, proposedPercent: "100.00",
        });
        const over = simulated(0n, [[0n, LIMIT + 1n]]);
        expect(over.policyA).toMatchObject({ proposedRemainingBytes: -1n, overLimit: true });
        expect(over).toMatchObject({ potentialOverLimit: true, currentOverLimit: false, policyB: { overLimit: false } });
        expect(simulated(LIMIT + 5n, [[LIMIT + 5n, LIMIT + 5n]])).toMatchObject({ currentOverLimit: true, currentRemainingBytes: -5n });
    });
    it("stays exact beyond safe integers and safe without a limit", () => {
        const huge = 9007199254740993n;
        expect(simulated(huge, [[huge, huge]]).policyA).toMatchObject({ status: "COMPLETE", proposedUsageBytes: huge, deltaBytes: 0n });
        expect(percent(huge, huge)).toBe("100.00");
        expect(percent(1n, 0n)).toBeNull();
        expect(percent(null, 5n)).toBeNull();
        expect(percent(1n, 3n)).toBe("33.33");
    });
    it("never keeps a definitive result when coverage is incomplete", () => {
        for (const missing of ["accountsComplete", "referencesComplete", "revalidationComplete"]) {
            const account = simulated(5n, [[5n, 5n]], { [missing]: false });
            expect(account).toMatchObject({
                policyA: { status: "UNRESOLVED", proposedUsageBytes: null, overLimit: null },
                policyB: { status: "UNRESOLVED" }, potentialOverLimit: null,
                readiness: { overall: "STORAGE_EVIDENCE_INCOMPLETE" },
            });
        }
    });
});

describe("orphan investigation", () => {
    const data = {
        users: [user(2)],
        files: [file(1, "documents/a", 2), file(2, "documents/history", 3, { state: "deleted" })],
        attachments: [{ id: 1, parent: 1, path: "attachments/a", bytes: 1 }],
    };
    const prepare = () =>
        store({ "documents/a": 2, "documents/history": 3, "attachments/a": 1, "documents/extra": 11, "tmp/upload": 9 });
    const later = () => {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 10 * 86400000);
    };
    it("separates old candidates from recent, referenced and temporary files", async () => {
        await prepare();
        const recent = (await inspect(data)).report;
        expect(recent.orphanInvestigation).toMatchObject({ status: "COMPLETE", candidateCount: 0, recentUnreferencedCount: 1 });
        later();
        const { report } = await inspect(data);
        expect(report.orphanCandidates).toEqual([
            {
                opaqueId: opaqueId("documents/extra"), storageCategory: "documents", observedBytes: "11", ageBucket: "7_TO_30_DAYS",
                regularFile: true, directoryVerified: true, referenceCoverageComplete: true, possiblyInFlight: false,
                multipleHardLinks: false, investigationRequired: true,
            },
        ]);
        expect(report.orphanInvestigation).toMatchObject({ candidateBytes: "11", provenUnused: false });
    });
    it("offers no candidate without complete references or a verified directory", async () => {
        await prepare();
        later();
        const invalid = await inspect({ ...data, files: [...data.files, file(3, "../outside", 1)] });
        const failed = await inspect(data, {
            wrap: ({ read }) => async (query) => {
                if (query.sql.includes("FROM AttachmentFile t")) throw Error("private");
                return read(query);
            },
        });
        const unverified = await inspect({ ...data, files: [...data.files, file(3, "documents/denied", 1)] });
        for (const { report } of [invalid, failed, unverified]) {
            expect(report.orphanCandidates).toEqual([]);
            expect(report.orphanInvestigation).toMatchObject({ status: "INCOMPLETE", candidateCount: null });
            expect(report.exitCode).toBe(2);
        }
        expect(failed.report.coverage.incompleteReasons).toContain("attachmentReferences");
        expect(failed.report.summary.recordedBytes).toBeNull();
        expect(failed.report.policyComparison.policyA.complete).toBe(false);
    });
});

describe("live production", () => {
    /** Runs a change right before the second read of the files. */
    const during = (change) => (source) => {
        let reads = 0;
        return async (query) => {
            if (query.sql.includes("FROM UserFile t") && !query.sql.includes("WHERE t.id>?") && ++reads === 2)
                await change(source.tables);
            return source.read(query);
        };
    };
    const base = async () => {
        await store({ "documents/a": 2, "documents/b": 3 });
        return { users: [user(2), user(3, 2)], files: [file(1, "documents/a", 2), file(2, "documents/b", 3, { userId: 2 })] };
    };
    it.each([
        ["a balance", async (t) => { t.users[0].recorded = 9; }],
        ["a deletion", async (t) => { t.files[0].state = "deleting"; }],
        ["a purge", async (t) => { t.files.shift(); }],
        ["a new record", async (t) => { t.files.push(file(9, "documents/new", 7)); }],
        ["a new reference to the same file", async (t) => { t.files.push(file(9, "documents/a", 2, { userId: 2 })); }],
        ["a rewritten file", async () => { await writeFile(join(root, "documents/a"), "rewritten"); }],
        ["a removed file", async () => { await rm(join(root, "documents/a")); }],
    ])("treats %s as unstable, not as corruption", async (_name, change) => {
        const { report, account } = await inspect(await base(), { wrap: during(change) });
        expect(account(1)).toMatchObject({
            policyA: { status: "UNRESOLVED", proposedUsageBytes: null },
            readiness: { overall: "STORAGE_EVIDENCE_INCOMPLETE" },
        });
        expect(account(1).reasons).toContain("EVIDENCE_CHANGED");
        expect(report.storageInventory.byReason.MISSING_ACTIVE_FILE).toBeUndefined();
        expect(report.manualDecisions.map(({ code }) => code)).toContain("RERUN_AFTER_CHANGES");
        expect(report.policyComparison.policyA.totalProposedUsageBytes).toBeNull();
        expect(report.exitCode).toBe(1);
    });
    const unresolved = {
        status: "UNRESOLVED", proposedUsageBytes: null, proposedRemainingBytes: null,
        proposedPercent: null, deltaBytes: null, overLimit: null,
    };
    function unstable(account) {
        expect(account).toMatchObject({
            reasons: expect.arrayContaining(["EVIDENCE_CHANGED"]),
            readiness: { overall: "STORAGE_EVIDENCE_INCOMPLETE" },
            policyA: unresolved, policyB: { ...unresolved, proposedExemptBytes: null },
            policyComparison: { outcome: "UNDETERMINED", differenceBytes: null }, potentialOverLimit: null,
        });
        for (const result of Object.values(account.policyA.sharedOutcomes ?? {}))
            expect(result).toMatchObject(unresolved);
    }
    function incompleteTotals(report, subtotal) {
        const { policyA, policyB } = report.policyComparison;
        for (const policy of [policyA, ...Object.values(policyA.sharedOutcomes), policyB])
            expect(policy).toMatchObject({ complete: false, totalProposedUsageBytes: null, knownAccountsSubtotalBytes: subtotal });
        expect(policyB.proposedExemptBytes).toBeNull();
    }
    it.each([
        [[], [1, 2]], [["--user-id=1"], [1]], [["--user-id=2"], [2]],
        [["--project-id=1"], [1, 2]], [["--project-id=7"], [2]], [["--project-id=7", "--user-id=2"], [2]],
    ])("tracks both sides of a transfer under %j", async (flags, ids) => {
        const data = await base();
        data.users.push(user(0, 3));
        data.owners = { 7: 3 };
        const { account, report } = await inspect(data, {
            flags: [...flags, "--batch-size=1"],
            wrap: during(({ files }) => Object.assign(files[0], { userId: 2, projectId: 7 })),
        });
        expect(report.exitCode).toBe(1);
        expect(report.manualDecisions.map((d) => d.code)).toContain("RERUN_AFTER_CHANGES");
        for (const id of ids) unstable(account(id));
        if (!flags.length) {
            expect(account(3).policyA.proposedUsageBytes).toBe("0");
            expect(report.summary.distinctReferencedPhysicalBytes).toBe("5");
        } else expect(report.summary.distinctReferencedPhysicalBytes).toBeNull();
        incompleteTotals(report, "0");
    });
    it("includes a new uploader within the same project and follows inherited attachment ownership", async () => {
        const data = await base();
        data.files[1].projectId = 2;
        data.attachments = [{ id: 1, parent: 1, path: "documents/a", bytes: 2 }];
        const { report, account, attachment } = await inspect(data, {
            flags: ["--project-id=1"], wrap: during(({ files }) => { files[0].userId = 2; }),
        });
        unstable(account(1));
        unstable(account(2));
        expect(attachment(1).classification).toBe("EVIDENCE_CHANGED");
        expect(report.summary.distinctReferencedPhysicalBytes).toBe("2");
    });
    it.each([[1, 99], [99, 2], [1, 3]])("tracks missing or new uploader %i → %i", async (from, to) => {
        const data = await base();
        data.files[0].userId = from;
        const { report, account } = await inspect(data, { wrap: during(({ users, files }) => {
            if (to === 3) users.push(user(2, 3));
            files[0].userId = to;
        }) });
        unstable(account(from === 1 ? 1 : 2));
        expect(report.accountAssessments).toHaveLength(2);
        incompleteTotals(report, from === 1 ? "3" : "0");
    });
    it("follows attachment parent changes and shared paths across accounts", async () => {
        const data = await base();
        data.users.push(user(2, 3));
        data.files.push(file(3, "documents/a", 2, { userId: 3 }));
        data.attachments = [{ id: 1, parent: 1, path: "documents/a", bytes: 2 }];
        const { report, account, attachment } = await inspect(data, {
            wrap: during(({ attachments }) => { attachments[0].parent = 2; }),
        });
        expect(attachment(1).classification).toBe("EVIDENCE_CHANGED");
        for (const id of [1, 2, 3]) unstable(account(id));
        expect(report.summary.potentialAdditionalCopyBytes).toBeNull();
    });
    it.each([
        ["deleted", "active"], ["deleted", "deleting"], ["active", "deleted"], ["deleting", "deleted"],
        ["active", "deleting"], ["deleting", "active"], ["active", "unexpected"], ["unexpected", "active"],
    ])("withdraws parent and attachment conclusions on %s → %s", async (from, to) => {
        const data = await base();
        data.users[0].recorded = 0;
        data.files[0].state = from;
        data.attachments = [{ id: 1, parent: 1, path: "documents/a", bytes: 2 }];
        const { account, attachment, report } = await inspect(data, {
            wrap: during(({ files }) => { files[0].state = to; }),
        });
        unstable(account(1));
        expect(account(1).recordedBytes).toBe("0");
        expect(attachment(1).quotaImpactDeterminable).toBe(false);
        incompleteTotals(report, "3");
    });
    it("keeps a stable deleted reference outside quota", async () => {
        const data = await base();
        data.users[0].recorded = 0;
        data.files[0].state = "deleted";
        expect((await inspect(data)).account(1).policyA.proposedUsageBytes).toBe("0");
    });
    it.each(["active", "deleting", "unknown", "parent"])("does not omit unattributed %s evidence", async (state) => {
        const data = await base();
        data.users.shift();
        if (state === "parent") {
            data.files.shift();
            data.attachments = [{ id: 1, parent: 99, path: "documents/a", bytes: 2 }];
        } else data.files[0].state = state;
        incompleteTotals((await inspect(data, { flags: ["--sample-limit=0"] })).report, "3");
        expect((await inspect(data, { flags: ["--user-id=2"] })).report.exitCode).toBe(0);
        data.users = [];
        incompleteTotals((await inspect(data)).report, "0");
    });
    it.each(["account", "both", "removed"])("tracks account changes (%s)", async (mode) => {
        const { report, account } = await inspect(await base(), { wrap: during(({ users, files }) => {
            if (mode === "removed") users.shift();
            else users.push(user(10, 3));
            if (mode === "both") files.push(file(3, "documents/c", 10, { userId: 3 }));
        }) });
        incompleteTotals(report, mode === "removed" ? "3" : "5");
        expect(account(2).policyA.proposedUsageBytes).toBe("3");
        expect(report.exitCode).toBe(1);
    });
    it.each(["size", "gone", "appeared", "identity", "links", "path", "purged"])("excludes unstable physical paths (%s)", async (mode) => {
        const data = await base();
        const path = join(root, "documents/a");
        data.files.push(file(3, "storage/documents/b", 3, { userId: 2 }));
        if (mode === "appeared") await rm(path);
        const { report, account } = await inspect(data, { wrap: during(async ({ files }) => {
            if (mode === "size") await store({ "documents/a": 6 });
            if (mode === "gone") await rm(path);
            if (mode === "identity") await rename(path, join(root, "old"));
            if (mode === "identity" || mode === "appeared") await store({ "documents/a": 2 });
            if (mode === "links") await link(path, join(root, "other"));
            if (mode === "path") files[0].path = "documents/c";
            if (mode === "purged") files.shift();
        }) });
        expect(report.summary).toMatchObject({ distinctReferencedPhysicalBytes: null, knownDistinctReferencedPhysicalBytes: "3" });
        expect(account(1).distinctReferencedPhysicalBytes).toBeNull();
        expect(account(1).verifiedPrimaryPhysicalBytes).toBe("0");
        expect(report.recordAssessments[0]).toMatchObject({ observedBytes: null, fileExists: null });
        expect(report.exitCode).toBe(1);
    });
    it("withdraws shared physical estimates for every reference", async () => {
        const data = await base();
        data.files.push(file(3, "documents/a", 2, { userId: 2 }));
        const { account, report } = await inspect(data, { wrap: during(() => store({ "documents/a": 6 })) });
        unstable(account(1));
        unstable(account(2));
        expect(report.sharedReferenceGroups[0]).toMatchObject({ observedPhysicalBytes: null, potentialAdditionalCopyBytes: null });
        expect(report.summary.knownDistinctReferencedPhysicalBytes).toBe("3");
    });
    it("reports new matches without inventing accounts or records, even with no samples", async () => {
        const { report } = await inspect(await base(), {
            flags: ["--user-id=3", "--project-id=9", "--sample-limit=0"],
            wrap: during(({ files, users }) => {
                users.push(user(2, 3));
                files.push(file(3, "documents/c", 2, { userId: 3, projectId: 9 }));
            }),
        });
        expect(report).toMatchObject({ exitCode: 1, summary: { accountsInspected: 0, distinctReferencedPhysicalBytes: null } });
        expect(report.manualDecisions.map((d) => d.code)).toContain("RERUN_AFTER_CHANGES");
        incompleteTotals(report, "0");
    });
    it("keeps a stable filtered account independent of an unrelated transfer", async () => {
        const { report } = await inspect(await base(), {
            flags: ["--user-id=2"], wrap: during(({ files }) => { files[0].userId = 99; }),
        });
        expect(report).toMatchObject({ exitCode: 0, summary: { distinctReferencedPhysicalBytes: "3" } });
    });
    it("distinguishes late access failure from a successful observation of change", async () => {
        const { account, report } = await inspect(await base(), {
            wrap: during(async () => {
                await rename(join(root, "documents/a"), join(root, "old"));
                await mkdir(join(root, "documents/a"));
            }),
        });
        expect(report.coverage.incompleteReasons).toContain("physicalRevalidation");
        expect(report.exitCode).toBe(2);
        expect(report.summary.knownDistinctReferencedPhysicalBytes).toBe("3");
        unstable(account(1));
        incompleteTotals(report, "3");
    });
    it.each(["users", "files"])("bounds second-pass %s", async (table) => {
        const { report } = await inspect(await base(), { capacity: 2, wrap: during(({ users, files }) => {
            if (table === "users") users.push(user(0, 3));
            else files.push(file(3, "documents/c", 1));
        }) });
        expect(report).toMatchObject({ exitCode: 2, coverage: { capacityExceeded: true }, summary: { distinctReferencedPhysicalBytes: null } });
        incompleteTotals(report, "0");
    });
    it.each(["created", "moved", "attachment"])("withdraws orphan evidence for an invalid second-pass path (%s)", async (mode) => {
        const data = await base();
        await store({ "documents/sub/file": 3, "documents/extra": 11 });
        data.files.push(file(3, "documents/sub/file", 3));
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 86400000);
        const path = "documents/sub/../extra";
        const { report } = await inspect(data, {
            flags: ["--batch-size=1"],
            wrap: during(({ files, attachments }) => {
                if (mode === "created") files.push(file(4, path, 11));
                if (mode === "moved") files[0].path = path;
                if (mode === "attachment") attachments.push({ id: 1, parent: 1, path, bytes: 11 });
            }),
        });
        expect(report).toMatchObject({
            exitCode: 2,
            coverage: { status: "INCOMPLETE", referencesComplete: false, incompleteReasons: ["unresolvedReferences"] },
            orphanInvestigation: {
                status: "INCOMPLETE", candidateCount: null, candidateBytes: null, recentUnreferencedCount: null,
                directories: { documents: { status: "NOT_VERIFIED", candidates: null, candidateBytes: null } },
            },
            orphanCandidates: [],
        });
        expect(JSON.stringify(report)).not.toContain(path);
        incompleteTotals(report, "0");
    });
    it.each(["transfer", "created"])("keeps missing incoming balances unknown (%s)", async (mode) => {
        const change = ({ files }) => {
            if (mode === "transfer") files[0].userId = 99;
            else files.push(file(3, "documents/c", 1, { userId: 99 }));
        };
        const { report } = await inspect(await base(), { flags: ["--user-id=99"], wrap: during(change) });
        expect(report).toMatchObject({
            exitCode: 1, accountAssessments: [],
            summary: { accountsInspected: 0, recordedBytes: null, knownRecordedBytes: "0" },
        });
        incompleteTotals(report, "0");
        const project = await inspect(await base(), { flags: ["--project-id=1"], wrap: during(change) });
        expect(project.report.summary).toMatchObject({ recordedBytes: null, knownRecordedBytes: "5" });
        expect(project.account(2).recordedBytes).toBe("3");
    });
    it("preserves a verified zero balance for an incoming uploader", async () => {
        const data = await base();
        data.users.push(user(0, 99));
        const { report } = await inspect(data, {
            flags: ["--user-id=99"], wrap: during(({ files }) => { files[0].userId = 99; }),
        });
        expect(report.summary).toMatchObject({ accountsInspected: 1, recordedBytes: "0", knownRecordedBytes: "0" });
    });
    it("drops an orphan candidate that gained a reference", async () => {
        const data = await base();
        await store({ "documents/extra": 4 });
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 2 * 86400000);
        const { report } = await inspect(data, {
            wrap: during(async (t) => { t.files.push(file(9, "documents/extra", 4)); }),
        });
        expect(report.orphanInvestigation.candidateCount).toBe(0);
    });
    it("withdraws earlier evidence when the second read, capacity or run ends early", async () => {
        const data = await base();
        const late = await inspect(data, { wrap: during(async () => { throw Error("private"); }) });
        expect(late.report.coverage.incompleteReasons).toEqual(["revalidation"]);
        const full = await inspect(data, { capacity: 1 });
        expect(full.report.coverage).toMatchObject({ capacityExceeded: true, status: "INCOMPLETE" });
        const controller = new AbortController();
        const stopped = await inspect(data, {
            signal: controller.signal,
            wrap: during(async () => controller.abort()),
        });
        for (const { report } of [late, full, stopped]) {
            expect(report.exitCode).toBe(2);
            expect(report.policyComparison.policyA).toMatchObject({ complete: false, accountsComplete: 0, totalProposedUsageBytes: null });
            expect(report.recordAssessments.every((record) => record.pathShared !== false || record.reasons.includes("INCOMPLETE_EVIDENCE"))).toBe(true);
            expect(JSON.stringify(report)).not.toContain("private");
        }
    });
    it("notices a storage root that is replaced while it is read", async () => {
        const { report } = await inspect(await base(), {
            wrap: ({ read }) => async (query) => {
                const rows = await read(query);
                if (query.sql.includes("FROM AttachmentFile t")) {
                    await rename(join(root, "documents"), join(root, "previous")).catch(() => {});
                    await mkdir(join(root, "documents"), { recursive: true });
                }
                return rows;
            },
        });
        expect(report.exitCode).toBe(2);
        expect(report.coverage.directories.documents.verification).toBe("UNVERIFIED");
        expect(report.storageInventory.byReason.MISSING_ACTIVE_FILE).toBeUndefined();
    });
});

describe("report contract", () => {
    it("is stable, read-only and unaffected by the sample limit", async () => {
        const data = await historicalAccount();
        const snapshot = async () =>
            Promise.all(
                (await readdir(root, { recursive: true, withFileTypes: true }))
                    .filter((entry) => entry.isFile())
                    .map((entry) => join(entry.parentPath, entry.name))
                    .sort()
                    .map(async (path) => [path, (await stat(path)).mtimeMs, (await readFile(path)).toString("base64")]),
            );
        const before = await snapshot();
        const first = await inspect(data);
        const second = await inspect(data, { flags: ["--batch-size=1", "--concurrency=8"] });
        const stable = ({ report }) => ({ ...report, startedAt: "", finishedAt: "" });
        expect(stable(second)).toEqual(stable(first));
        const { report: none } = await inspect(data, { flags: ["--sample-limit=0"] });
        const { omitted, ...totals } = none.summary;
        const { omitted: _, ...expected } = first.report.summary;
        expect(totals).toEqual(expected);
        expect(omitted).toEqual({ accounts: 1, records: 6, sharedReferenceGroups: 2, hardLinkGroups: 0, orphanCandidates: 0 });
        for (const key of ["storageInventory", "policyComparison", "manualDecisions"]) expect(none[key]).toEqual(first.report[key]);
        for (const list of ["accountAssessments", "recordAssessments", "sharedReferenceGroups"]) expect(none[list]).toEqual([]);
        expect(await snapshot()).toEqual(before);
        for (const statement of first.statements) {
            expect(statement).toMatch(/^SELECT /);
            expect(statement).not.toMatch(/FOR UPDATE|LOCK IN SHARE|INTO OUTFILE|OFFSET|SELECT \*/i);
            expect(statement).not.toMatch(/originalFileName|fileName|email|password|\bname\b/);
        }
        expect(renderInventory(first.report, "text")).toContain("policy B");
        expect(JSON.stringify(first.report)).not.toMatch(/attachments\/|documents\//);
    });
    it.each([2, 0, 1073741825])("exits cleanly for intact files at legacy balance %i", async recorded => {
        await store({ "documents/a": 2 });
        const { report } = await inspect({ users: [user(recorded)], files: [file(1, "documents/a", 2)] });
        expect(report).toMatchObject({
            exitCode: 0, manualDecisions: [], accountingStatus: "RETIRED_INFORMATIONAL_ONLY",
            summary: { accountsUnaffected: 1, accountsFullyDeterminable: recorded === 2 ? 1 : 0 },
            policyComparison: { policyA: { complete: true, totalProposedUsageBytes: "2" } },
        });
    });
    it("lists records only on request and leaves out consistent ones", async () => {
        await store({ "documents/a": 2, "documents/b": 5 });
        const data = { users: [user(2)], files: [file(1, "documents/a", 2), file(2, "documents/b", 0)] };
        const evidence = await collectEvidence(database(data).read, { ...parseInventory([]), root }, new AbortController().signal);
        const build = (flags) =>
            buildInventoryReport({
                evidence, inventory: assessInventory(evidence), options: parseInventory(flags), startedAt: "", problems: [],
            });
        expect(build([])).toMatchObject({ recordAssessments: [], summary: { omitted: { records: 1 } } });
        expect(build(["--include-records"]).recordAssessments.map((record) => record.referenceId)).toEqual([2]);
        const interrupted = buildInventoryReport({
            evidence, inventory: assessInventory(evidence), options: parseInventory([]), startedAt: "", problems: ["interrupted"],
        });
        expect(interrupted.exitCode).toBe(2);
        expect(interrupted.summary.distinctReferencedPhysicalBytes).toBeNull();
        expect(interrupted.policyComparison.policyA.totalProposedUsageBytes).toBeNull();
    });
});

describe("A2 read-only planner", () => {
    const path = "documents/private";
    const primary = (id, bytes = 0, name = path) => ({ id, userId: 6, projectId: 15, path: name, bytes });
    const fixture = () => ({
        users: [{ id: 6, recorded: 0 }, { id: 9, recorded: 0 }],
        files: [primary(15)], owners: { 15: 9, 16: 9 }, attachments: [],
    });
    const options = { root: "", output: "manifest", batchSize: 100, concurrency: 2 };
    async function scan(data, overrides = {}, change, capacity) {
        const db = database(data);
        let passes = 0;
        const read = async (query) => {
            if (query.sql.includes("FROM UserFile t") && !query.sql.includes("WHERE t.id>") && ++passes === 2)
                await change?.(db.tables);
            return db.read(query);
        };
        const evidence = await collectPlanEvidence(read, { ...options, root, ...overrides },
            new AbortController().signal, capacity);
        expect(db.statements.every((q) => /^SELECT /.test(q) && !/FOR UPDATE/.test(q))).toBe(true);
        return evidence;
    }
    const plan = (evidence, scope = {}) => JSON.parse(renderPlan(buildPlan(evidence, { ...options, ...scope })));
    beforeEach(() => store({ [path]: 20681 }));

    it.each([false, true])("keeps empty inactive accounts in independent plans (copy=%s)", async copy => {
        const data = fixture();
        data.users.push({ id: 10, status: "deleted" });
        if (copy) {
            data.files[0].bytes = 20681;
            data.attachments.push({ id: 1, parent: 15, path, bytes: 20681 });
        }
        const report = integrityPlan(await scan(data, { integrity: true }), options);
        expect(report).toMatchObject({ globalAccounts: 3, blockedAccounts: 0, affectedAccounts: 1,
            independentCopies: Number(copy), metadataCorrections: Number(!copy) });
        expect(report.accounts[2]).toMatchObject({ accountStatus: "deleted", status: "NO_CHANGE" });
        expect(admit(report, 6).userId).toBe(6);
        expect(() => admit(report, 10)).toThrow();
    });

    it("isolates local findings while binding all accounts and refusing global ambiguity", async () => {
        const data = fixture();
        await store({ "documents/local": 4 });
        data.files.push({ ...primary(16, 9, "documents/local"), userId: 9, projectId: 16 });
        const read = () => scan(data, { integrity: true });
        const evidence = await read();
        const mixed = integrityPlan(evidence, options);
        expect(mixed).toMatchObject({ status: "REVIEWABLE_FILE_INTEGRITY_PROPOSAL", blockedAccounts: 1,
            globalBlockingReasons: [], affectedAccounts: 1, exitCode: 1 });
        expect(mixed.accounts[1].blockingReasons).toContain("NONZERO_SIZE_MISMATCH");
        expect(admit(mixed, 6).userId).toBe(6);
        expect(() => admit(mixed, 9)).toThrow();
        for (const patch of [{ state: "deleting" }, { marker: "retry" }]) {
            const changed = { ...evidence, records: structuredClone(evidence.records) };
            Object.assign(changed.records[0], patch);
            expect(() => admit(integrityPlan(changed, options), 6)).toThrow();
        }
        for (const change of [
            e => { e.coverage.revalidationComplete = false; },
            e => { e.coverage.capacityExceeded = true; },
            e => { e.records[1].identity = e.records[0].identity; },
            e => { e.records[1].links = 2; },
            e => { e.users.delete(9); },
            e => { e.records[1].projectOwnerId = 999; },
            e => { e.records[1].path = path; },
        ]) {
            const modified = { ...evidence, users: structuredClone(evidence.users),
                records: structuredClone(evidence.records), coverage: structuredClone(evidence.coverage) };
            change(modified);
            expect(() => admit(integrityPlan(modified, options), 6)).toThrow();
        }
        data.users[0].status = "deleted";
        const inactive = integrityPlan(await read(), options);
        expect(inactive.planDigest).not.toBe(mixed.planDigest);
        expect(() => admit(inactive, 6)).toThrow();
    });

    it("isolates file proposals from accounting and rejects unsafe evidence", async () => {
        const data = fixture();
        const inspectFiles = async () => {
            const evidence = await scan(data, { integrity: true });
            expect(evidence.users.get(6)).not.toHaveProperty("recorded");
            return integrityPlan(evidence, options);
        };
        const first = await inspectFiles();
        expect(first).toMatchObject({ metadataCorrections: 1, independentCopies: 0 });
        data.users[0].recorded = 99999;
        expect((await inspectFiles()).planDigest).toBe(first.planDigest);
        data.files[0].bytes = 20681;
        expect((await inspectFiles()).status).toBe("NO_CHANGE");
        data.attachments.push({ id: 1, parent: 15, bytes: 20681, path });
        expect(await inspectFiles()).toMatchObject({ metadataCorrections: 0, independentCopies: 1 });
        data.files[0].bytes = 0;
        expect(await inspectFiles()).toMatchObject({ metadataCorrections: 1, independentCopies: 1 });
        data.attachments.push({ ...data.attachments[0], id: 2 });
        expect((await inspectFiles()).status).toBe("BLOCKED");
        data.attachments = [];
        data.files[0].bytes = 1;
        expect((await inspectFiles()).status).toBe("BLOCKED");
        data.files[0].bytes = 0;
        data.files[0].state = "deleting";
        expect((await inspectFiles()).status).toBe("BLOCKED");
        data.files[0].state = "active";
        await writeFile(join(root, path), "");
        expect((await inspectFiles()).status).toBe("BLOCKED");
        await rm(join(root, path));
        expectIncomplete(await inspectFiles());
        expectIncomplete(integrityPlan(await scan(data, { integrity: true }, undefined, 0), options));
    });

    function expectIncomplete(report) {
        expect(report).toMatchObject({ status: "INCOMPLETE", complete: false, exitCode: 2, planDigest: null,
            orphanCandidates: null, recentUnreferencedCount: null });
        expect(report.accounts).toBeUndefined();
        expect(report.groups).toBeUndefined();
    }

    it.each(["attachment", "primary", "outside", "missing"])("rejects conflicting project owners across pages (%s)", async (mode) => {
        const data = fixture();
        if (mode === "attachment") data.attachments.push({ id: 2, parent: 15, bytes: 20681, path });
        else {
            await store({ "reports/b": 5 });
            data.files.push({ ...primary(16, 0, "reports/b"), userId: mode === "outside" ? 9 : 6 });
        }
        const evidence = await scan(data, { batchSize: 1 });
        evidence.records[1].projectOwnerId = mode === "missing" ? null : 6;
        const report = plan(evidence, { userId: 6 });
        expect(report.blockingReasons).toContain("INCONSISTENT_PROJECT_OWNER");
        expectIncomplete(report);
        expect(renderPlan(buildPlan(evidence))).not.toContain("projectOwnerId");
        if (mode === "primary") expectIncomplete(plan(evidence, { userId: 9 }));
    });

    it("allows distinct uploaders and no project, but blocks a consistently absent project", async () => {
        const data = fixture();
        await store({ "reports/b": 5, "documents/c": 3 });
        data.files.push({ ...primary(16, 0, "reports/b"), userId: 9 },
            { ...primary(17, 0, "documents/c"), projectId: null });
        const report = plan(await scan(data, { batchSize: 1 }));
        expect(report.accounts.map((a) => a.quota.proposedRecordedBytes)).toEqual(["20684", "5"]);
        expect(report.proposals).toBe(2);
        data.owners = {};
        expect(plan(await scan(data))).toMatchObject({ complete: true, status: "BLOCKED",
            blockingReasons: ["MISSING_PROJECT"], exitCode: 1 });
    });

    it.each(["MISSING_OWNER", "MISSING_PARENT"])("scopes unrelated %s but retains shared dependencies", async (reason) => {
        const data = fixture();
        const name = "reports/external";
        await store({ [name]: 20681 });
        const external = reason === "MISSING_OWNER"
            ? { ...primary(777, 20681, name), userId: 999 }
            : { id: 777, parent: 999, bytes: 20681, path: name };
        (reason === "MISSING_OWNER" ? data.files : data.attachments).push(external);
        const evidence = await scan(data);
        const selected = plan(evidence, { userId: 6 });
        expect(selected).toMatchObject({ status: "REVIEWABLE_A2_PROPOSAL", exitCode: 1, blockingReasons: [],
            selectedAccounts: 1, selectedReferences: 1, proposals: 1, blockedAccounts: 0, globalReferences: 2,
            globalUnattributedCount: 1, globalUnattributedReasons: [reason], unattributed: [], groups: [],
            totals: { proposedRecordedBytes: { total: "20681" }, distinctReferencedPhysicalBytes: "20681" } });
        expect(JSON.stringify(selected)).not.toMatch(/"(id|userId|parentFileId)":(777|999)/);
        const full = plan(evidence);
        expect(full.status).toBe("BLOCKED");
        expect(full.unattributed.map((r) => r.id)).toEqual([777]);
        expect(JSON.stringify(selected)).not.toContain(full.unattributed[0].before.pathSha256);
        expect(plan(evidence, { userId: 9 })).toMatchObject({ status: "NO_CHANGE", exitCode: 1 });
        expect(buildPlan(evidence, { userId: 6 }).planDigest).toBe(selected.planDigest);
        expectIncomplete(plan(evidence, { userId: 404 }));
        data.files.reverse();
        const repeat = await scan(data, { batchSize: 1, concurrency: 1 });
        repeat.records.reverse();
        expect(plan(repeat, { userId: 6 }).planDigest).toBe(selected.planDigest);

        external.path = path;
        const shared = await scan(data);
        const filtered = plan(shared, { userId: 6 });
        expect(filtered.accounts[0]).toEqual(plan(shared).accounts[0]);
        expect(filtered.accounts[0].status).toBe("BLOCKED");
        expect(filtered.unattributed).toEqual([]);
        expect(filtered.groups[0].members).toContainEqual({ kind: reason === "MISSING_OWNER" ? "PRIMARY" : "ATTACHMENT", id: 777 });
    });

    it("matches PR6 mature and recent counts globally, even with a business blocker", async () => {
        const data = fixture();
        data.files[0].bytes = data.users[0].recorded = 20681;
        expect(plan(await scan(data))).toMatchObject({ orphanCandidates: 0, recentUnreferencedCount: 0, exitCode: 0 });
        await store({ "reports/extra": 9 });
        expect(plan(await scan(data))).toMatchObject({ orphanCandidates: 0, recentUnreferencedCount: 1, exitCode: 0 });
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 86400000);
        expect(plan(await scan(data), { userId: 6 })).toMatchObject({ orphanCandidates: 1, recentUnreferencedCount: 0, exitCode: 1 });
        data.users[1].recorded = 3;
        await store({ "reports/new": 4 });
        const evidence = await scan(data);
        evidence.unreferenced[1].recent = true;
        const inventory = buildInventoryReport({ evidence, inventory: assessInventory(evidence),
            options: parseInventory([]), startedAt: "", problems: [] });
        expect(inventory.orphanInvestigation).toMatchObject({ candidateCount: 1, recentUnreferencedCount: 1 });
        expect(plan(evidence)).toMatchObject({ status: "BLOCKED", orphanCandidates: 1, recentUnreferencedCount: 1 });
    });

    it("withdraws global counts for uncertain membership, traversal, page and capacity failures", async () => {
        await store({ "reports/extra": 9 });
        const data = fixture();
        const filtered = (e) => expectIncomplete(plan(e, { userId: 6 }));
        filtered(await scan(data, {}, (d) => d.files.push({ ...primary(19, 9, "reports/extra"), userId: 9 })));
        data.files[1].path = "../bad";
        filtered(await scan(data));
        data.files[1].path = "reports/extra";
        filtered(await scan(data, {}, (d) => d.files[1].path = "../bad"));
        filtered(await scan(fixture(), {}, () => { throw Error(); }));
        filtered(await scan(fixture(), {}, undefined, 1));
        await symlink(join(root, "documents"), join(root, "reports/interrupted"), "junction");
        filtered(await scan(fixture()));
    });

    it("requires explicit A2 and diagnostics credentials, rejects ambiguous or unsafe arguments", () => {
        for (const flag of ["--apply", "--execute", "--repair", "--force", "--sample-limit=1", "--policy=A2",
            "--concurrency=9", "--output=file", "--format=text", "--foo"])
            expect(() => parsePlan(["--policy=A2", flag])).toThrow();
        expect(() => parsePlan([])).toThrow();
        expect(() => parsePlan(["--policy=A2", "--user-id=1", "--user-id=2"])).toThrow();
        const child = spawnSync(process.execPath, ["scripts/diagnostics/storage-repair-plan.mjs", "--policy=A2"],
            { encoding: "utf8", env: { ...process.env, DIAGNOSTICS_DATABASE_URL: "", DATABASE_URL: "mysql://secret" } });
        expect(child.status).toBe(2);
        expect(child.stdout).toBe("");
        expect(child.stderr).toContain("DIAGNOSTICS_DATABASE_URL");
        expect(child.stderr).not.toContain("secret");
    });

    it("preserves two different sources and their common separate parent, recalculates the entire account", async () => {
        const data = fixture();
        data.users[0].recorded = 30810;
        data.files.push(primary(16, 0, "attachments/b"), primary(17, 0, "documents/c"), primary(18, 30810, "reports/d"));
        data.attachments.push({ id: 1, parent: 17, path, bytes: 20681 },
            { id: 2, parent: 17, path: "attachments/b", bytes: 169609 });
        await store({ "attachments/b": 169609, "documents/c": 158285, "reports/d": 30810, "reports/orphan": 7 });
        const evidence = await scan(data);
        const report = plan(evidence);
        expect(report).toMatchObject({ policyStatus: "OBSOLETE_DO_NOT_EXECUTE", orphanCandidates: 0, recentUnreferencedCount: 1, status: "REVIEWABLE_A2_PROPOSAL", exitCode: 1,
            businessApprovalRequired: true, automaticRepairAllowed: false, mutationsPerformed: false });
        const [a] = report.accounts;
        expect(a.quota).toMatchObject({ recordedBytes: "30810", logicalBytes: "221100", additionalCopyBytes: "190290",
            proposedRecordedBytes: "569675", deltaBytes: "538865" });
        expect(a.references).toHaveLength(6);
        for (const r of a.references.slice(0, 3)) {
            expect(r.action).toBe("CORRECT_PRIMARY_METADATA");
            expect(r.after.pathSha256).toBe(r.before.pathSha256);
        }
        expect(a.references[2].after.metadataBytes).toBe("158285");
        expect(a.references[3].action).toBe("NO_CHANGE");
        for (const r of a.references.slice(4)) {
            expect(r.action).toBe("COPY_ATTACHMENT_TO_INDEPENDENT_PATH");
            expect(r.after).toMatchObject({ parentFileId: 17, sourcePrimaryId: r.id + 14, projectId: 15, userId: 6 });
            expect(r.source.contentSha256).toBe(createHash("sha256").update(Buffer.alloc(Number(r.before.metadataBytes))).digest("hex"));
        }
        data.users.reverse();
        data.files.reverse();
        data.attachments.reverse();
        const repeat = await scan(data, { batchSize: 1, concurrency: 1 });
        repeat.records.reverse();
        expect(plan(repeat).planDigest).toBe(report.planDigest);
        expect(planDigest({ ...report, generatedAt: "later" })).toBe(report.planDigest);
        for (const field of [a.quota, a.references[0].source, a.references[0].before, a.references[0]]) {
            const prop = field === a.quota ? "recordedBytes" : field === a.references[0].source ? "contentSha256" :
                field === a.references[0].before ? "userId" : "action";
            const original = field[prop];
            field[prop] = "changed";
            expect(planDigest(report)).not.toBe(report.planDigest);
            field[prop] = original;
        }
        const summary = renderPlan(buildPlan(evidence));
        expect(summary).not.toMatch(/private|userId|pathSha256|contentSha256|orphan"|parentFileId/);
        expect(JSON.parse(summary).planDigest).toBe(report.planDigest);
        expect(plan(evidence, { userId: 55 }).exitCode).toBe(2);
        expect(await readFile(join(root, "reports/orphan"))).toEqual(Buffer.alloc(7));
        expect(await readdir(join(root, "reports"))).toHaveLength(2);

        // Scale the calculation fixture without allocating hundreds of MB of test storage.
        const template = evidence.records.find((r) => r.id === 15);
        for (let i = 0; i < 75; i++) evidence.records.push({
            ...template, id: 100 + i, path: "documents/synthetic-" + i, identity: "1-" + (100 + i),
            size: i === 0 ? 327945072n - 569675n - 74n : 1n,
        });
        const full = plan(evidence).accounts[0];
        expect(full.references).toHaveLength(81);
        expect(full.references.filter((r) => r.action === "CORRECT_PRIMARY_METADATA")).toHaveLength(78);
        expect(full.quota).toMatchObject({ proposedRecordedBytes: "327945072", proposedRemainingBytes: "745796752" });

        // Extend the same calculation to 63 accounts with 36 more legacy and 64 charged files.
        for (let i = 0; i < 61; i++)
            evidence.users.set(100 + i, { id: 100 + i, status: "active", recorded: 0n, changed: false });
        for (let i = 0; i < 100; i++) {
            const legacy = i < 36;
            const userId = 100 + (legacy ? i % 16 : (i - 36) % 61);
            const size = i === 0 ? 34146805n : i === 36 ? 148125092n : 1n;
            const bytes = legacy ? 0n : size;
            evidence.users.get(userId).recorded += bytes;
            evidence.records.push({ ...template, id: 200 + i, userId, size, bytes,
                path: "documents/system-" + i, identity: "2-" + i });
        }
        const system = plan(evidence);
        expect(system).toMatchObject({ globalAccounts: 63, globalReferences: 181, proposals: 17, blockedAccounts: 0,
            sharedGroups: 2, totals: { recordedBytes: { total: "148155965" }, proposedRecordedBytes: { total: "510217067" },
                additionalCopyBytes: { total: "190290" }, deltaBytes: { total: "362061102" } } });
        expect(system.accounts.filter((a) => a.status === "NO_CHANGE")).toHaveLength(46);
        expect(system.accounts.flatMap((a) => a.references)
            .filter((r) => r.action === "CORRECT_PRIMARY_METADATA")).toHaveLength(114);
    });

    it("handles exact limits, nulls, very large numbers, missing relationships and lifecycle blockers", async () => {
        const evidence = await scan(fixture());
        const [r] = evidence.records;
        const user = evidence.users.get(6);
        expect(plan(evidence).accounts[0].quota.proposedRecordedBytes).toBe("20681");
        r.bytes = user.recorded = r.size;
        expect(plan(evidence).exitCode).toBe(0);
        r.bytes = user.recorded = r.size = LIMIT;
        expect(plan(evidence).accounts[0].quota.proposedRemainingBytes).toBe("0");
        r.bytes = user.recorded = r.size = 9007199254740993n;
        expect(plan(evidence).accounts[0]).toMatchObject({ status: "BLOCKED", quota: { proposedRecordedBytes: "9007199254740993" } });
        user.recorded = null;
        expect(plan(evidence).accounts[0].quota).toMatchObject({ recordedBytes: null, deltaBytes: null });
        r.bytes = r.size = 1n;
        user.recorded = 5n;
        expect(plan(evidence).blockingReasons).toContain("UNEXPLAINED_BALANCE");
        user.recorded = 1n;
        r.size = 2n;
        expect(plan(evidence).accounts[0].references[0].after).toBeNull();
        r.size = r.bytes = user.recorded = 0n;
        expect(plan(evidence).blockingReasons).toContain("EMPTY_SOURCE");
        r.state = "deleting";
        expect(plan(evidence).blockingReasons).toContain("PENDING_DELETION");
        r.state = "deleted";
        expect(plan(evidence).accounts[0].quota.proposedRecordedBytes).toBe("0");
        const data = fixture();
        data.files[0].userId = 404;
        data.attachments.push({ id: 3, path, parent: 404, bytes: 20681 });
        expect(plan(await scan(data)).unattributed).toHaveLength(2);
    });

    it.each([{ userId: 9 }, { projectId: 16 }, {}])("blocks unsupported sharing even when filtered %j", async (extra) => {
        const data = fixture();
        data.files.push({ ...primary(16), ...extra });
        const report = plan(await scan(data), { userId: 6 });
        expect(report.blockingReasons).toContain("UNSUPPORTED_SHARING");
        expect(report.groups[0].members).toHaveLength(2);
    });

    it.each([
        (d) => d.files.push(primary(16)),
        (d) => d.files.pop(),
        (d) => d.files[0].userId = 9,
        (d) => d.files[0].projectId = 16,
        (d) => d.files[0].bytes = 2,
        (d) => d.files[0].state = "deleting",
        (d) => d.files.push(primary(20, 1, "../unsafe")),
        (d) => d.attachments[0].parent = 20,
        (d) => d.users[0].status = "deleted",
        (d) => d.users[0].recorded++,
        () => { throw Error("failed page"); },
    ])("suppresses the whole manifest on concurrent change or failed page %#", async (change) => {
        const data = fixture();
        data.attachments.push({ id: 1, path, parent: 15, bytes: 20681 });
        const report = plan(await scan(data, {}, change));
        expect(report).toMatchObject({ exitCode: 2, status: "INCOMPLETE", planDigest: null });
        expect(report.accounts).toBeUndefined();
    });

    it("fails closed on unsafe, unavailable, incomplete or over-capacity evidence", async () => {
        expect(plan(await scan(fixture(), {}, undefined, 1)).exitCode).toBe(2);
        for (const name of ["../bad", "documents/denied", "documents/missing"]) {
            const data = fixture();
            data.files[0].path = name;
            expect(plan(await scan(data)).exitCode).toBe(2);
        }
        await link(join(root, path), join(root, "reports/linked"));
        expect(plan(await scan(fixture())).exitCode).toBe(2);
        await rm(join(root, "reports"), { recursive: true });
        expect(plan(await scan(fixture())).exitCode).toBe(2);
    });

    it("rejects symlink parents and leaves", async () => {
        await symlink(join(root, "documents"), join(root, "attachments/sub"), "junction");
        const data = fixture();
        data.files[0].path = "attachments/sub/private";
        expect(plan(await scan(data)).exitCode).toBe(2);
        if (process.platform === "win32") return;
        await symlink(join(root, path), join(root, "documents/alias"));
        data.files[0].path = "documents/alias";
        expect(plan(await scan(data)).exitCode).toBe(2);
    });

    it.each(["replace", "modify", "abort", "short", "error"])("rejects %s during a read and closes the handle", async (mode) => {
        const controller = new AbortController();
        const file = join(root, path);
        await store({ [path]: 160000 });
        const [record] = (await scan(fixture())).records;
        let handle;
        const injected = async (...args) => {
            handle = await open(...args);
            const original = handle.read.bind(handle);
            vi.spyOn(handle, "read").mockImplementationOnce(async (...params) => {
                const result = await original(...params);
                if (mode === "replace") await rename(file, file + ".old");
                if (mode === "modify" || mode === "replace") await writeFile(file, Buffer.alloc(160000, 2));
                if (mode === "abort") controller.abort();
                if (mode === "short") return { bytesRead: 0 };
                if (mode === "error") throw Error();
                return result;
            });
            return handle;
        };
        await expect(checksum(root, record, controller.signal, injected)).rejects.toThrow();
        expect(handle.fd).toBe(-1);
    });
});
