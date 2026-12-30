import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testDatabase } from "./target";

const reader = new URL(testDatabase(process.env));
const password = process.env.TEST_READER_PASSWORD;
if (!password || !/^[a-f0-9]{64}$/.test(password)) throw Error("Missing isolated reader");
reader.username = "diagnostic_reader";
reader.password = password;

type Row = Record<string, unknown>;
interface Report {
    exitCode: number;
    coverage: Row;
    summary: Row & { omitted: Row };
    storageInventory: Row;
    policyComparison: Row;
    accountAssessments: (Row & { userId: number })[];
    sharedReferenceGroups: (Row & { references: Row[] })[];
    recordAssessments: Row[];
}
const db = new PrismaClient();
let root = "";

function run(script: string, flags: string[], url = reader.href) {
    return spawnSync(
        process.execPath,
        ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/diagnostics/" + script, "--format=json", ...flags],
        { encoding: "utf8", env: { ...process.env, DIAGNOSTICS_DATABASE_URL: url } },
    );
}
function inventory(flags: string[], code = 1): Report {
    const child = run("storage-inventory.mjs", ["--batch-size=1", "--storage-root=" + root, ...flags]);
    expect(child.stdout + child.stderr).not.toMatch(/private-fixture|@example|mysql:|documents\/|attachments\//);
    expect(child.status).toBe(code);
    if (code !== 2) expect(child.stderr).toBe("");
    return JSON.parse(child.stdout);
}
async function account(name: string, storageUsedBytes: number): Promise<number> {
    const { id } = await db.user.create({
        data: { name: "private-fixture", email: `inventory-${name}@example.invalid`, password: "disabled", storageUsedBytes },
    });
    return id;
}
async function file(
    userId: number, projectId: number, storagePath: string, fileSize: number,
    attached: [string, number][] = [], deletion: { deletionStatus?: string; deletionLastError?: string } = {},
): Promise<number> {
    const { id } = await db.userFile.create({
        data: {
            userId, projectId, storagePath, fileSize, ...deletion,
            fileExtension: "pdf", originalFileName: "private-fixture",
            attachmentFiles: {
                create: attached.map(([filePath, size]) => ({
                    filePath, fileSize: size, fileName: "private-fixture", mimeType: "application/pdf",
                })),
            },
        },
    });
    return id;
}

beforeAll(async () => {
    // Other suites may leave rows behind and this report covers the whole database.
    await db.user.deleteMany();
    root = await mkdtemp(join(tmpdir(), "inventory-"));
    for (const folder of ["documents", "attachments", "reports"]) await mkdir(join(root, folder));
});
afterAll(async () => {
    await db.user.deleteMany();
    await db.$disconnect();
    if (root) await rm(root, { recursive: true, force: true });
});

it("exits 0 on a consistent database and refuses an account that can write", async () => {
    expect(inventory([], 0)).toMatchObject({ exitCode: 0, coverage: { status: "COMPLETE", globalAccounts: 0 } });
    const writer = run("storage-inventory.mjs", ["--storage-root=" + root], testDatabase(process.env));
    const denied = run("storage-repair-plan.mjs", ["--policy=A2", "--storage-root=" + root], testDatabase(process.env));
    expect(denied.status).toBe(2);
    expect(denied.stdout).toBe("");
    expect(denied.stderr).toContain("SELECT-only");
    expect(writer.status).toBe(2);
    expect(writer.stdout).toBe("");
    expect(writer.stderr).toContain("SELECT-only");
    expect(writer.stderr).not.toMatch(/grant_test|mysql:|127\.0\.0\.1/);
}, 30000);

it("previews both policies on real rows and changes neither rows nor files", async () => {
    const legacy = await account("legacy", 30810);
    const owner = await account("owner", 12);
    const member = await account("member", 12);
    const pending = await account("pending", 9);
    const project = async (userId: number) =>
        (await db.project.create({ data: { userId, name: "private-fixture-" + userId } })).id;
    const own = await project(legacy);
    const common = await project(owner);

    const sizes: Record<string, number> = {
        "attachments/first": 20681, "attachments/second": 169609, "documents/parent": 5000,
        "documents/new": 30810, "documents/both": 12, "documents/kept": 4, "reports/one": 3,
    };
    for (const [path, size] of Object.entries(sizes)) await writeFile(join(root, path), Buffer.alloc(size));
    await file(legacy, own, "storage/attachments/first", 0);
    await file(legacy, own, "attachments/second", 0);
    await file(legacy, own, "documents/parent", 0, [["attachments/first", 20681], ["attachments/second", 169609]]);
    await file(legacy, own, "documents/new", 30810);
    await file(owner, common, "documents/both", 12);
    const foreign = await file(member, common, "documents\\both", 12);
    await file(pending, common, "documents/kept", 4);
    await file(pending, common, "documents/removed", 5, [], { deletionStatus: "deleting", deletionLastError: "V1:RETRY" });
    await file(pending, common, "reports/one", 3, [], { deletionStatus: "deleted" });

    const rows = () => Promise.all([db.user.findMany(), db.userFile.findMany(), db.attachmentFile.findMany(), db.project.findMany(), db.auditLog.count()]);
    const files = async () =>
        Promise.all(
            (await readdir(root, { recursive: true })).sort().map(async (name) => {
                const info = await stat(join(root, name));
                return [name, info.size, info.mtimeMs, info.isFile() ? (await readFile(join(root, name))).toString("base64") : ""];
            }),
        );
    const before = [await rows(), await files()];
    const planned = run("storage-repair-plan.mjs", [
        "--policy=A2", "--output=manifest", "--storage-root=" + root, "--user-id=" + legacy, "--batch-size=1",
    ]);
    expect(planned.status).toBe(1);
    expect(planned.stdout + planned.stderr).not.toMatch(/private-fixture|mysql:|@example/);
    expect(JSON.parse(planned.stdout)).toMatchObject({
        status: "REVIEWABLE_A2_PROPOSAL", accounts: [{ quota: {
            recordedBytes: "30810", logicalBytes: "221100", proposedRecordedBytes: "416390", additionalCopyBytes: "190290",
        } }],
    });

    const report = inventory(["--include-records", "--include-consistent", "--sample-limit=500"]);
    expect(report.coverage).toMatchObject({ status: "COMPLETE", changedRecords: 0, globalRecords: 11 });
    const of = (id: number) => report.accountAssessments.find((item) => item.userId === id);
    expect(of(legacy)).toMatchObject({
        recordedBytes: "30810", logicalBytes: "221100", recordedMinusLogicalBytes: "-190290", sharedReferenceCount: 4,
        policyA: {
            status: "UNRESOLVED", proposedUsageBytes: null,
            sharedOutcomes: {
                A1_SHARED_ONCE: { proposedUsageBytes: "226100" }, A2_INDEPENDENT_COPIES: { proposedUsageBytes: "416390" },
            },
        },
        policyB: { status: "ASSUMPTION_DEPENDENT", proposedUsageBytes: "30810", proposedExemptBytes: "195290" },
    });
    for (const id of [owner, member])
        expect(of(id)).toMatchObject({
            policyA: { status: "UNRESOLVED" }, readiness: { separation: "CROSS_OWNER_REVIEW_REQUIRED" },
        });
    expect(of(pending)).toMatchObject({
        deletingMetadataBytes: "5", policyA: { proposedUsageBytes: "9" }, readiness: { overall: "PENDING_DELETION_BLOCKED" },
    });
    expect(report.sharedReferenceGroups).toHaveLength(3);
    expect(report.policyComparison).toMatchObject({
        policyA: {
            complete: false, totalProposedUsageBytes: null, knownAccountsSubtotalBytes: "9",
            sharedOutcomes: {
                A1_SHARED_ONCE: { complete: false, knownAccountsSubtotalBytes: "226109" },
                A2_INDEPENDENT_COPIES: { complete: true, totalProposedUsageBytes: "416423" },
            },
        },
        policyB: { complete: true, totalProposedUsageBytes: "30843", proposedExemptBytes: "195290" },
    });
    expect(report.sharedReferenceGroups.flatMap((group) => group.references)).toHaveLength(6);

    // Both tools read the same rows and must agree on every shared measurement.
    const child = run("data-integrity-check.mjs", ["--mode=deep", "--sample-limit=100", "--storage-root=" + root]);
    const { checks }: { checks: { id: string; metrics: Row }[] } = JSON.parse(child.stdout);
    const metrics = Object.fromEntries(checks.map((check) => [check.id, check.metrics]));
    expect(report.summary).toMatchObject({
        recordedBytes: metrics.D09.recordedBytes,
        logicalBytes: metrics.D09.logicalBytes,
        distinctReferencedPhysicalBytes: metrics.D09.observedDistinctReferencedBytes,
    });
    const assessed = metrics.D09.accountAssessments as (Row & { userId: number })[];
    expect(assessed).toHaveLength(4);
    for (const item of assessed)
        expect(of(item.userId)).toMatchObject({
            currentClassification: item.classification, recordedBytes: item.recorded, logicalBytes: item.logical,
            recordedMinusLogicalBytes: item.difference, activePrimaryMetadataBytes: item.activePrimary,
            activeAttachmentMetadataBytes: item.activeAttachments, deletingMetadataBytes: item.deleting,
            outstandingReleaseBytes: item.outstandingRelease,
        });

    const filtered = inventory(["--user-id=" + member, "--include-records"]);
    expect(filtered.accountAssessments.map((item) => item.userId)).toEqual([member]);
    expect(filtered.recordAssessments).toEqual([
        expect.objectContaining({ referenceId: foreign, pathShared: true, uploaderIsProjectOwner: false }),
    ]);
    expect(filtered.sharedReferenceGroups[0]).toMatchObject({ distinctUploaderCount: 2, referencesOutsideFilter: 1 });
    expect(inventory(["--project-id=" + own]).accountAssessments.map((item) => item.userId)).toEqual([legacy]);

    const limited = inventory(["--sample-limit=1", "--include-records", "--include-consistent"]);
    expect(limited.accountAssessments).toHaveLength(1);
    expect(limited.summary.omitted).toMatchObject({ accounts: 3, records: 10, sharedReferenceGroups: 2 });
    expect(limited.storageInventory).toEqual(report.storageInventory);
    expect(limited.policyComparison).toEqual(report.policyComparison);

    expect([await rows(), await files()]).toEqual(before);
}, 60000);

it("reports a missing storage root as incomplete", () => {
    const child = run("storage-inventory.mjs", ["--storage-root=" + join(root, "absent")]);
    expect(child.status).toBe(2);
    const absent: Report = JSON.parse(child.stdout);
    expect(absent.coverage.status).toBe("INCOMPLETE");
    expect(absent.summary.distinctReferencedPhysicalBytes).toBeNull();
    expect(absent.policyComparison).toMatchObject({
        policyA: { complete: false, totalProposedUsageBytes: null },
        policyB: { complete: false, totalProposedUsageBytes: null, proposedExemptBytes: null },
    });
    expect(absent.storageInventory.byReason).not.toHaveProperty("MISSING_ACTIVE_FILE");
}, 30000);
