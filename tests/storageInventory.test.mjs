// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connection } from "../scripts/diagnostics/reader.mjs";
import { parseInventory } from "../scripts/diagnostics/storage-inventory.mjs";
import { collectEvidence } from "../scripts/diagnostics/inventoryEvidence.mjs";
import { assessInventory, opaqueId, percent } from "../scripts/diagnostics/inventoryAssessment.mjs";
import { buildInventoryReport, renderInventory } from "../scripts/diagnostics/inventoryReport.mjs";
import { STORAGE_QUOTA } from "../lib/shared/constants/storageQuota.ts";

vi.mock("node:fs/promises", async (original) => {
    const actual = await original();
    const lstat = async (path, options) => {
        if (String(path).includes("denied")) throw Object.assign(Error(), { code: "EACCES" });
        return actual.lstat(path, options);
    };
    return { ...actual, default: { ...actual, lstat }, lstat };
});

const LIMIT = STORAGE_QUOTA.MAX_BYTES;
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
            "HISTORICAL_BILLING_POLICY", "HISTORICAL_RESERVATION_EVIDENCE", "RESERVATION_MODEL", "SHARED_PATH_HANDLING",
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
            if (query.sql.includes("FROM UserFile t") && ++reads === 2) await change(source.tables);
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
    it("exits cleanly when nothing needs attention", async () => {
        await store({ "documents/a": 2 });
        const { report } = await inspect({ users: [user(2)], files: [file(1, "documents/a", 2)] });
        expect(report).toMatchObject({
            exitCode: 0, manualDecisions: [],
            summary: { accountsUnaffected: 1, accountsFullyDeterminable: 1 },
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
    });
});
