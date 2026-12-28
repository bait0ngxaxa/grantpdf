import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { prisma } from "@/lib/server/db";
import { updateProjectReportStatusWithAudit } from "@/lib/services/projectReportService";
import { REPORT_STATUS, type ReportReviewStatus } from "@/lib/shared/constants";
import { createUser, injectFaults, overlapOnProject, projectState, recipientsOf, removeFixtures } from "./support";
import { testDatabase } from "./target";

testDatabase(process.env);
afterAll(async () => {
    await prisma.$disconnect();
});
afterEach(async () => {
    vi.restoreAllMocks();
    await removeFixtures();
});

const { APPROVED, NEEDS_REVISION, PENDING_REVIEW } = REPORT_STATUS;
let admin: number, a: number, b: number, c: number, projectId: number;

beforeEach(async () => {
    [admin, a, b, c] = [await createUser({ role: "admin" }), await createUser(), await createUser(), await createUser()];
    projectId = (
        await prisma.project.create({
            data: {
                userId: a,
                name: randomUUID(),
                allowCoOwners: true,
                coOwners: { create: [{ coOwnerUserId: b }, { coOwnerUserId: c }] },
            },
        })
    ).id;
});

async function report(userId: number, data: { status?: string; adminNote?: string; reviewedAt?: Date; reviewedBy?: number } = {}): Promise<number> {
    const file = await prisma.userFile.create({
        data: { userId, projectId, originalFileName: "r.pdf", storagePath: `storage/reports/${randomUUID()}`, fileExtension: "pdf" },
    });
    const { id } = await prisma.projectReport.create({
        data: { userId, projectId, fileId: file.id, reportType: "รายงานความก้าวหน้า", ...data },
    });
    return id;
}
const review = (reportId: number, status: string = APPROVED, reviewedBy = admin, expectedProjectId = projectId) =>
    updateProjectReportStatusWithAudit({
        projectId: expectedProjectId,
        reportId,
        // The database tests also cover callers that ignore the type.
        status: status as ReportReviewStatus,
        reviewedBy,
        audit: { actorUserId: String(reviewedBy) },
    });
async function reviewedRecipients(): Promise<number[][]> {
    return (await projectState(projectId)).events.map(recipientsOf);
}

it.each([APPROVED, NEEDS_REVISION])("moves a pending report to %s once", async (status) => {
    const id = await report(b);
    expect((await review(id, status)).status).toBe(status);
    const state = await projectState(projectId);
    expect(state.reports[0]).toMatchObject({ status, reviewedBy: admin, reviewedAt: expect.any(Date), userId: b });
    expect(state.audits).toHaveLength(1);
    expect(state.audits[0].details).toMatchObject({ previousStatus: PENDING_REVIEW, status });
    // Owner first, although a co-owner sent the report.
    expect(state.events.map(recipientsOf)).toEqual([[a, b, c]]);
    // Project edits stay valid because a review does not change the project.
    expect(state.project.version).toBe(1);
});

it.each([
    [PENDING_REVIEW, PENDING_REVIEW, { status: 400 }],
    [PENDING_REVIEW, "อื่นๆ", { status: 400 }],
    [APPROVED, PENDING_REVIEW, { status: 400 }],
    [NEEDS_REVISION, PENDING_REVIEW, { status: 400 }],
    [APPROVED, APPROVED, { message: "PROJECT_REPORT_ALREADY_REVIEWED" }],
    [APPROVED, NEEDS_REVISION, { message: "PROJECT_REPORT_ALREADY_REVIEWED" }],
    [NEEDS_REVISION, APPROVED, { message: "PROJECT_REPORT_ALREADY_REVIEWED" }],
    [NEEDS_REVISION, NEEDS_REVISION, { message: "PROJECT_REPORT_ALREADY_REVIEWED" }],
])("rejects %s to %s without a trace", async (from, to, error) => {
    const reviewed = from === PENDING_REVIEW ? {} : { reviewedAt: new Date("2026-01-01T00:00:00Z"), reviewedBy: a };
    const id = await report(b, { status: from, ...reviewed });
    const before = await projectState(projectId);
    await expect(review(id, to)).rejects.toMatchObject(error);
    expect(await projectState(projectId)).toEqual(before);
});

it("reports a missing report as not found", async () => {
    await expect(review(2147483647)).rejects.toMatchObject({ status: 404 });
});

it.each([PENDING_REVIEW, APPROVED])("refuses a %s report sent with another project", async (status) => {
    const id = await report(b, { status });
    const other = await prisma.project.create({ data: { userId: b, name: randomUUID() } });
    const before = [await projectState(projectId), await projectState(other.id)];
    // The same answer for both states, so nothing about the report is revealed.
    await expect(review(id, NEEDS_REVISION, admin, other.id)).rejects.toMatchObject({
        status: 404,
        publicMessage: "ไม่พบรายงาน",
    });
    await expect(review(id, NEEDS_REVISION, admin, 2147483647)).rejects.toMatchObject({ status: 404 });
    expect([await projectState(projectId), await projectState(other.id)]).toEqual(before);

    if (status !== PENDING_REVIEW) return;
    expect((await review(id)).projectId).toBe(String(projectId));
    const after = await projectState(projectId);
    expect([after.audits.length, after.events.map(recipientsOf)]).toEqual([1, [[a, b, c]]]);
});

it.each([
    [APPROVED, APPROVED],
    [APPROVED, NEEDS_REVISION],
])("lets one of two reviewers finish (%s, %s)", async (first, second) => {
    const id = await report(b);
    const other = await createUser({ role: "admin" });
    const results = await overlapOnProject(projectId, [
        () => review(id, first),
        () => review(id, second, other),
    ]);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused.map((result) => String(result.reason))).toEqual(["Error: PROJECT_REPORT_ALREADY_REVIEWED"]);
    const state = await projectState(projectId);
    const won = results.findIndex((result) => result.status === "fulfilled");
    expect(state.reports[0]).toMatchObject({ status: [first, second][won], reviewedBy: [admin, other][won] });
    expect([state.audits.length, state.events.length]).toEqual([1, 1]);
});

it.each(["auditLog.create", "notificationEvent.create"])("rolls the review back when %s fails", async (call) => {
    const id = await report(b);
    const before = await projectState(projectId);
    injectFaults({
        [call]: async (run, args) => {
            await run(args);
            throw new Error("INJECTED");
        },
    });
    await expect(review(id)).rejects.toThrow("INJECTED");
    vi.restoreAllMocks();
    expect(await projectState(projectId)).toEqual(before);
});

it("notifies a real review even after an older event left the report pending", async () => {
    const id = await report(b, { reviewedAt: new Date("2026-01-01T00:00:00Z"), reviewedBy: a });
    await prisma.notificationEvent.create({
        data: {
            type: "PROJECT_REPORT_REVIEWED", projectId, projectReportId: id, title: "x", message: "x",
            dedupeKey: `project-report-reviewed:${id}`,
        },
    });
    await review(id);
    const state = await projectState(projectId);
    expect(state.events).toHaveLength(2);
    expect(recipientsOf(state.events[1])).toEqual([a, b, c]);
    expect(state.audits[0].details).toMatchObject({ previousReviewedBy: a });
});

it.each([
    ["keeps", undefined, "กรุณาแก้ไขเอกสารแนบ"],
    ["clears", "", null],
    ["clears", "  \n ", null],
    ["replaces", " ข้อความใหม่ ", "ข้อความใหม่"],
])("%s the stored note when %j is sent", async (_effect, adminNote, stored) => {
    const reportId = await report(b, {
        adminNote: "กรุณาแก้ไขเอกสารแนบ",
        reviewedAt: new Date("2026-01-01T00:00:00Z"),
        reviewedBy: a,
    });
    const result = await updateProjectReportStatusWithAudit({
        projectId,
        reportId,
        status: APPROVED,
        adminNote,
        reviewedBy: admin,
        audit: { actorUserId: String(admin) },
    });
    expect(result.adminNote).toBe(stored ?? undefined);
    expect((await projectState(projectId)).reports[0]).toMatchObject({
        status: APPROVED,
        adminNote: stored,
        reviewedBy: admin,
    });
});

it("resolves recipients from current access, not from the submitter", async () => {
    const [fromOwner, afterRemoval, afterDisable] = [await report(a), await report(b), await report(b)];
    await review(fromOwner);
    await prisma.projectCoOwner.deleteMany({ where: { projectId, coOwnerUserId: b } });
    await review(afterRemoval);
    await prisma.project.update({ where: { id: projectId }, data: { allowCoOwners: false } });
    await review(afterDisable);
    expect(await reviewedRecipients()).toEqual([[a, b, c], [a, c], [a]]);
});

it.each([
    ["inactive co-owner", () => b, { status: "inactive" }, () => [a, c]],
    ["deleted co-owner", () => c, { status: "deleted", deletedAt: new Date() }, () => [a, b]],
    ["deleted owner", () => a, { status: "deleted", deletedAt: new Date() }, () => [b, c]],
])("skips a %s", async (_case, id, data, expected) => {
    const reportId = await report(b);
    await prisma.user.update({ where: { id: id() }, data });
    await review(reportId);
    expect(await reviewedRecipients()).toEqual([expected()]);
});

it("does not repeat the owner who is also stored as a member", async () => {
    await prisma.projectCoOwner.create({ data: { projectId, coOwnerUserId: a } });
    await review(await report(b));
    expect(await reviewedRecipients()).toEqual([[a, b, c]]);
});

it("uses the membership committed while the review waited", async () => {
    const id = await report(b);
    const joined = await createUser();
    await overlapOnProject(projectId, [() => review(id)], async (tx) => {
        await tx.projectCoOwner.deleteMany({ where: { projectId, coOwnerUserId: b } });
        await tx.projectCoOwner.create({ data: { projectId, coOwnerUserId: joined } });
    });
    const state = await projectState(projectId);
    expect(state.reports[0].status).toBe(APPROVED);
    expect(state.events.map(recipientsOf)).toEqual([[a, c, joined]]);
    expect(state.audits).toHaveLength(1);
});
