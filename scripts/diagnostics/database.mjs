import { ADMITTED, RETRY, RETENTION, REVIEW } from "../../lib/services/fileService/deletionState.ts";
import { Prisma } from "@prisma/client";
import { readdir } from "node:fs/promises";
import { REPORT_STATUS, REPORT_TYPES } from "../../lib/shared/constants/report.ts";
import { PROJECT_STATUS } from "../../lib/shared/constants/projectStatus.ts";
import { STORAGE_QUOTA } from "../../lib/shared/constants/storageQuota.ts";
import { USER_LIFECYCLE_STATUS } from "../../lib/shared/constants/userLifecycle.ts";
import { FILE_DELETION_STATUS } from "../../lib/shared/constants/fileDeletionStatus.ts";
import { NOTIFICATION_AUDIENCE, NOTIFICATION_TYPE } from "../../lib/notifications/constants.ts";
import { ROLES } from "../../lib/shared/constants/roles.ts";
import { storageChecks } from "./storage.mjs";
import { createAssessments } from "./quotaAssessment.mjs";

const { sql } = Prisma;
const documents = [
    "tor",
    "approval",
    "contract",
    "formproject",
    "summary",
    "file_upload",
    "project_report",
];
const states = ["processing", "completed", "failed", "recovery_required"];
const safe = (set, value) => (Object.values(set).includes(value) ? value : "unknown");
/** Stable category of deletion_last_error. The raw text may hold a path. */
export const marker = (table) => sql`CASE
 WHEN ${table}.deletion_last_error IS NULL THEN 'none'
 WHEN ${table}.deletion_last_error LIKE ${REVIEW + "%"} THEN 'review'
 WHEN CAST(${table}.deletion_last_error AS BINARY)=CAST(${ADMITTED} AS BINARY) THEN 'admitted'
 WHEN CAST(${table}.deletion_last_error AS BINARY)=CAST(${RETRY} AS BINARY) THEN 'retry'
 WHEN CAST(${table}.deletion_last_error AS BINARY)=CAST(${RETENTION} AS BINARY) THEN 'retention'
 WHEN ${table}.deletion_last_error LIKE 'V%:%' THEN 'unknown'
 ELSE 'legacy'
END`;
/** Keyset pages of one row per t.id. No offset scans or application transactions. */
export async function* pages(read, projection, batchSize, signal) {
    let cursor = null;
    while (true) {
        signal.throwIfAborted();
        const where = cursor === null ? Prisma.empty : sql`WHERE t.id>${cursor}`;
        const rows = await read(
            sql`SELECT /*+ MAX_EXECUTION_TIME(15000) */ t.id, ${projection} ${where} ORDER BY t.id LIMIT ${batchSize}`,
        );
        yield rows;
        if (rows.length < batchSize) return;
        const next = rows.at(-1).id;
        if (cursor !== null && next <= cursor) throw Error();
        cursor = next;
    }
}
const expired = sql`t.deleted_at IS NOT NULL AND t.purge_after<=NOW(6)`;

/**
 * @param {(statement: import("@prisma/client").Prisma.Sql) => Promise<Record<string, unknown>[]>} read
 * @param {ReturnType<typeof import("./report.mjs").createChecks>} c
 * @param {ReturnType<typeof import("./data-integrity-check.mjs").parse>} options
 * @param {AbortSignal} signal
 * @param {number} [pathCapacity] Internal test override for storage coverage.
 */
export async function inspectDatabase(read, c, options, signal, pathCapacity) {
    const {
        D01: base,
        D02: users,
        D03: cross,
        D04: risk,
        D05: retry,
        D08: meta,
        D09: quota,
        D10: links,
        D11: reviews,
        D12: projects,
        D13: keys,
        D14: counters,
        D15: events,
        D16: domain,
        D17: health,
    } = c;
    const disk = await storageChecks(c, options, signal, pathCapacity);
    async function run(name, checks, task) {
        signal.throwIfAborted();
        try {
            await task();
            health.count("available." + name);
            return true;
        } catch {
            for (const check of checks) check.partial(name + " read incomplete");
            health.partial(name + " query or schema unavailable");
            return false;
        }
    }
    async function scan(name, checks, projection, visit, afterPage) {
        return run(name, checks, async () => {
            for await (const rows of pages(read, projection, options.batchSize, signal)) {
                for (const row of rows) visit(row);
                if (afterPage) await afterPage(rows);
            }
        });
    }
    function status(group, allowed, value, id) {
        const label = safe(allowed, value);
        if (label === "unknown") domain.issue(group, { id });
        return label;
    }

    await run("server", [health], async () => {
        const [row] = await read(
            sql`SELECT VERSION() AS version, @@transaction_isolation AS isolationLevel, @@session.time_zone AS sessionZone, @@global.time_zone AS globalZone, @@system_time_zone AS systemZone`,
        );
        for (const [key, value] of Object.entries(row))
            health.metrics[key] = /^[A-Za-z0-9_+:./ -]{1,64}$/.test(String(value))
                ? value
                : "redacted";
    });
    await run("migrations", [health], async () => {
        const dirs = await readdir(new URL("../../prisma/migrations/", import.meta.url), {
            withFileTypes: true,
        });
        const expected = new Set(dirs.filter((d) => d.isDirectory()).map((d) => d.name));
        if (!expected.size) throw Error();
        const applied = new Set();
        const history = await read(
            sql`SELECT migration_name AS name,finished_at IS NOT NULL AS finished,rolled_back_at IS NOT NULL AS rolled,logs IS NOT NULL AS logged FROM _prisma_migrations ORDER BY started_at,id LIMIT 1001`,
        );
        if (history.length > 1000) {
            health.partial("migration limit");
            return;
        }
        for (const r of history) {
            if (typeof r.name !== "string") throw Error();
            if (r.rolled) {
                health.count("rolledBack");
                continue;
            }
            if (!expected.has(r.name)) health.issue("unknownMigration");
            else if (r.finished) applied.add(r.name);
            if (!r.finished)
                health.issue(
                    r.logged ? "failedMigration" : "unfinishedMigration",
                    expected.has(r.name) ? { migration: r.name } : {},
                    "HIGH",
                );
        }
        health.metrics.applied = [...applied].sort();
        for (const migration of expected)
            if (!applied.has(migration)) health.issue("missingMigration", { migration });
    });

    /** @type {Array<[string,import("@prisma/client").Prisma.Sql,import("@prisma/client").Prisma.Sql?,string[]?]>} */
    const baselines = [
        ["users", sql`User`, sql`status`, Object.values(USER_LIFECYCLE_STATUS)],
        ["programs", sql`Program`, sql`IF(isActive,'active','inactive')`, ["active", "inactive"]],
        [
            "projects",
            sql`Project`,
            sql`IF(deleted_at IS NULL,'active','archived')`,
            ["active", "archived"],
        ],
        ["files", sql`UserFile`, sql`deletion_status`, Object.values(FILE_DELETION_STATUS)],
        ["reports", sql`ProjectReport`, sql`status`, Object.values(REPORT_STATUS)],
        [
            "sessions",
            sql`auth_sessions s LEFT JOIN User u ON u.id=s.user_id`,
            sql`CASE WHEN revoked_at IS NOT NULL OR u.id IS NULL OR u.status<>'active' OR u.sessionVersion<>s.session_version THEN 'revoked' WHEN rotated_at IS NOT NULL THEN 'rotated' WHEN expires_at<=NOW() THEN 'expired' ELSE 'active' END`,
            ["revoked", "rotated", "expired", "active"],
        ],
        ["idempotency", sql`document_idempotency`, sql`status`, states],
        ["coOwners", sql`ProjectCoOwner`],
        ["attachments", sql`AttachmentFile`],
        ["events", sql`NotificationEvent`],
        ["recipients", sql`NotificationRecipient`],
        ["audit", sql`audit_logs`],
    ];
    for (const [name, table, group, allowed] of baselines) {
        await run(name, [base], async () => {
            const rows = await read(
                group
                    ? sql`SELECT /*+ MAX_EXECUTION_TIME(15000) */ CAST(${group} AS CHAR) AS label, COUNT(*) AS n FROM ${table} GROUP BY CAST(${group} AS CHAR), BINARY ${group} LIMIT 101`
                    : sql`SELECT /*+ MAX_EXECUTION_TIME(15000) */ COUNT(*) AS n FROM ${table}`,
            );
            if (rows.length > 100) throw Error();
            base.metrics[name] = 0n;
            for (const row of rows) {
                if (typeof row.n !== "bigint" && typeof row.n !== "number") throw Error();
                base.metrics[name] += BigInt(row.n);
                if (group) {
                    const key = name + "." + safe(allowed, row.label);
                    base.metrics[key] = (base.metrics[key] ?? 0n) + BigInt(row.n);
                }
            }
        });
    }

    await scan(
        "userLifecycle",
        [users, domain],
        sql`t.status,t.role,t.deleted_at IS NOT NULL AS removed,t.deleted_by_id IS NOT NULL AS actor,t.purge_after IS NOT NULL AS scheduled,${expired} AS due,t.purge_after<t.deleted_at AS backwards FROM User t`,
        (r) => {
            const userId = r.id;
            status("user", USER_LIFECYCLE_STATUS, r.status, userId);
            status("role", ROLES, r.role, userId);
            if (r.status === "deleted") {
                users.count("softDeleted");
                if (!r.removed || !r.scheduled || r.backwards)
                    users.issue("missingOrInvalidDeletion", { userId });
                // The worker refuses a reversed pair, so it is neither eligible nor waiting.
                else users.count(r.due ? "eligible" : "waiting");
            } else if (r.removed || r.scheduled || r.actor)
                users.issue("unexpectedDeletionFields", { userId });
        },
    );

    await scan(
        "projectLifecycle",
        [projects, domain],
        sql`t.status,t.deleted_at IS NOT NULL AS archived,t.allowCoOwners,u.status AS ownerStatus,p.isActive,
EXISTS(SELECT 1 FROM ProjectCoOwner m WHERE m.projectId=t.id) AS members
FROM Project t LEFT JOIN User u ON u.id=t.userId LEFT JOIN Program p ON p.id=t.programId`,
        (r) => {
            const sample = { projectId: r.id };
            status("project", PROJECT_STATUS, r.status, r.id);
            if (r.ownerStatus === null) projects.issue("missingOwner", sample, "HIGH");
            if (r.ownerStatus === "deleted") projects.issue("deletedOwner", sample);
            if (!r.archived && !r.isActive)
                projects.issue("missingOrInactiveProgram", sample, "LOW");
            if (Boolean(r.allowCoOwners) !== Boolean(r.members)) {
                if (r.members) projects.issue("disabledWithMembers", sample);
                else projects.count("enabledWithoutMembers");
            }
        },
    );
    await scan(
        "memberships",
        [projects],
        sql`t.projectId,t.coOwnerUserId,u.status,p.userId FROM ProjectCoOwner t LEFT JOIN User u ON u.id=t.coOwnerUserId LEFT JOIN Project p ON p.id=t.projectId`,
        (r) => {
            const sample = { projectId: r.projectId, userId: r.coOwnerUserId };
            if (r.status === "deleted") projects.issue("deletedCoOwner", sample, "LOW");
            if (r.status === null || r.userId === null)
                projects.issue("missingMembershipTarget", sample);
            if (r.userId === r.coOwnerUserId) projects.issue("ownerAlsoMember", sample);
        },
    );

    await scan(
        "fileLifecycle",
        [cross, retry, projects, domain],
        sql`EXISTS(SELECT 1 FROM ProjectReport pr WHERE pr.fileId=t.id) AS linkedReport,
t.userId,t.projectId,t.downloadStatus,t.deletion_status AS state,t.deletion_attempts AS attempts,
t.deletion_next_attempt_at IS NOT NULL AS scheduled,t.deletion_next_attempt_at<=NOW(6) AS ready,
${marker(sql`t`)} AS marker,
(t.updated_at IS NULL OR t.updated_at<=NOW(6)-INTERVAL 5 MINUTE) AS stale,
p.userId AS owner,p.deleted_at IS NOT NULL AS archived,t.created_at>p.deleted_at AS late,
u.status AS uploader,IF(u.deleted_at IS NULL,NULL,u.purge_after<=NOW(6)) AS due
FROM UserFile t LEFT JOIN Project p ON p.id=t.projectId LEFT JOIN User u ON u.id=t.userId`,
        (r) => {
            const sample = {
                fileId: r.id,
                projectId: r.projectId,
                uploaderId: r.userId,
                ownerId: r.owner,
            };
            const state = status("deletion", FILE_DELETION_STATUS, r.state, r.id);
            status("download", ["pending", "done"], r.downloadStatus, r.id);
            if (r.uploader === null || (r.projectId !== null && r.owner === null))
                projects.issue("missingFileParent", sample);
            if (r.uploader === "deleted" && r.owner !== null && r.owner !== r.userId) {
                cross.count(state);
                cross.count(r.archived ? "archived" : "live");
                cross.count(
                    r.due === null ? "unknownSchedule" : r.due ? "eligible" : "pendingPurge",
                );
                const evidence = {
                    ...sample,
                    state,
                    eligible: r.due === null ? null : Boolean(r.due),
                    linkedReport: Boolean(r.linkedReport),
                };
                if (state === "deleted") {
                    if (r.linkedReport) cross.issue("reportCascade", evidence, "HIGH", true);
                    else cross.count("historicalMetadata");
                } else if (state === "deleting")
                    cross.issue("deletionInProgress", evidence, "HIGH", true);
                else if (state === "active" && r.due)
                    cross.issue("immediatePurge", evidence, "HIGH", true);
                else
                    cross.issue(
                        state === "active" && r.due !== null
                            ? "futurePurge"
                            : "unknownDeletionRisk",
                        evidence,
                    );
            }
            if (r.archived && state === "active") projects.count("archivedActiveFiles");
            if (r.late) projects.issue("fileAfterArchive", sample, "HIGH");
            if (state === "unknown") retry.issue("invalidState", sample);
            const marker = r.marker ?? "none";
            if (r.attempts < 0) retry.issue("negativeAttempts", sample);
            if (state !== "deleting") {
                if (r.scheduled || marker !== "none" || (state === "active" && r.attempts))
                    retry.issue("unexpectedRetry", sample);
                return;
            }

            retry.count("deleting");
            if (r.attempts >= 2) retry.issue("repeatedFailures", sample);
            if (marker === "review") {
                retry.issue("manualReviewRequired", sample, "HIGH");
                if (r.scheduled) retry.issue("retryMetadata", sample);
                return;
            }

            // Selection alone never proves admission. A legacy row can be picked
            // up solely to record a manual-review decision.
            const selectable = r.ready || (!r.scheduled && r.stale);
            if (selectable) retry.count("workerSelectable");
            if (marker === "admitted") {
                retry.count("admitted");
                if (r.attempts !== 0 || r.scheduled) retry.issue("retryMetadata", sample);
                else if (r.stale) {
                    retry.count("eligibleForRetry");
                    retry.issue("stale", sample);
                } else retry.count("inProgress");
            } else if (marker === "retention") {
                if (!r.scheduled) retry.issue("retryMetadata", sample);
                else if (r.ready) {
                    retry.count("eligibleForRetry");
                    retry.issue("revalidationDue", sample);
                } else retry.count("lifecycleDeferred");
            } else if (marker === "retry") {
                if (!r.scheduled || !(r.attempts > 0)) retry.issue("retryMetadata", sample);
                else if (r.ready) {
                    retry.count("eligibleForRetry");
                    retry.issue("retryDue", sample);
                } else retry.count("backoff");
            } else {
                retry.issue("unverifiedAdmission", sample, "HIGH");
                if (marker === "unknown") retry.issue("unknownMarker", sample);
                if (r.ready) retry.count("retryDue");
                if (Boolean(r.attempts) !== Boolean(r.scheduled) ||
                    (marker !== "none") !== Boolean(r.scheduled)) retry.issue("retryMetadata", sample);
            }
        },
    );

    const primaryComplete = await scan(
        "primaryMetadata",
        [meta, ...(options.mode === "deep" ? [c.D06, c.D07] : [])],
        sql`t.userId,t.storagePath AS path,t.deletion_status AS state,CAST(t.file_size AS CHAR) AS bytes,EXISTS(SELECT 1 FROM AttachmentFile a WHERE a.userFileId=t.id) AS attached FROM UserFile t`,
        (r) => {
            if (r.state === "active" && BigInt(r.bytes) === 0n) {
                meta.issue("legacyZero", { fileId: r.id }, "LOW");
                if (r.attached) meta.count("zeroWithAttachments");
            }
        },
        disk.page,
    );
    const attachmentComplete = await scan(
        "attachmentMetadata",
        [meta, ...(options.mode === "deep" ? [c.D06, c.D07] : [])],
        sql`f.userId,t.filePath AS path,t.fileSize AS bytes,t.userFileId AS parent,1 AS attachment,f.deletion_status AS state FROM AttachmentFile t LEFT JOIN UserFile f ON f.id=t.userFileId`,
        (r) => {
            if (!r.state) meta.issue("missingParent", { attachmentId: r.id });
            if (r.bytes <= 0) meta.issue("suspiciousAttachmentSize", { attachmentId: r.id });
        },
        disk.page,
    );
    await disk.finish(primaryComplete && attachmentComplete);

    // One indexed attachment aggregate per primary, then one aggregate per uploader.
    // DECIMAL also avoids unsigned subtraction/overflow with invalid legacy sizes.
    const totals = {
        recordedBytes: 0n,
        activeLogicalBytes: 0n,
        deletingLogicalBytes: 0n,
        logicalBytes: 0n,
        largestReleaseBytes: 0n,
        outstandingReleaseBytes: 0n,
    };
    const assessments = createAssessments(options.sampleLimit);
    quota.metrics.logicalQuotaComplete = false;
    const quotaScanComplete = await scan(
        "quota",
        [quota],
        sql`
CAST(t.storage_used_bytes AS CHAR) AS recorded,
CAST(COALESCE(q.activeBytes,0) AS CHAR) AS activeBytes,
CAST(COALESCE(q.deletingBytes,0) AS CHAR) AS deletingBytes,
CAST(COALESCE(q.largestRelease,0) AS CHAR) AS largestRelease,
CAST(COALESCE(q.outstanding,0) AS CHAR) AS outstanding,q.uncertain,q.missingMetadata,
CAST(COALESCE(q.activePrimary,0) AS CHAR) AS activePrimary,
CAST(COALESCE(q.activeAttachments,0) AS CHAR) AS activeAttachments,
CAST(COALESCE(q.legacyZero,0) AS CHAR) AS legacyZero,
CAST(COALESCE(q.legacyZeroAttached,0) AS CHAR) AS legacyZeroAttached,
CAST(COALESCE(q.pendingFiles,0) AS CHAR) AS pendingFiles,
CAST(COALESCE(q.pendingReview,0) AS CHAR) AS pendingReview,
CAST(COALESCE(q.pendingRetry,0) AS CHAR) AS pendingRetry,
CAST(COALESCE(q.pendingRetention,0) AS CHAR) AS pendingRetention,
CAST(COALESCE(q.pendingUnverified,0) AS CHAR) AS pendingUnverified
FROM User t
JOIN LATERAL (
 SELECT SUM(IF(BINARY f.deletion_status='active',a.bytes,0)) AS activeBytes,
 SUM(IF(BINARY f.deletion_status='deleting',a.bytes,0)) AS deletingBytes,
 MAX(IF(BINARY f.deletion_status='deleting',GREATEST(a.bytes,0),0)) AS largestRelease,
 SUM(IF(BINARY f.deletion_status='deleting',GREATEST(a.bytes,0),0)) AS outstanding,
 SUM(IF(BINARY f.deletion_status='active',CAST(f.file_size AS DECIMAL(40,0)),0)) AS activePrimary,
 SUM(IF(BINARY f.deletion_status='active',a.attached,0)) AS activeAttachments,
 SUM(BINARY f.deletion_status='active' AND f.file_size=0) AS legacyZero,
 SUM(BINARY f.deletion_status='active' AND f.file_size=0 AND a.items>0) AS legacyZeroAttached,
 SUM(BINARY f.deletion_status='deleting') AS pendingFiles,
 SUM(BINARY f.deletion_status='deleting' AND ${marker(sql`f`)}='review') AS pendingReview,
 SUM(BINARY f.deletion_status='deleting' AND ${marker(sql`f`)}='retry') AS pendingRetry,
 SUM(BINARY f.deletion_status='deleting' AND ${marker(sql`f`)}='retention') AS pendingRetention,
 SUM(BINARY f.deletion_status='deleting' AND ${marker(sql`f`)} IN ('none','unknown','legacy')) AS pendingUnverified,
 MAX(f.file_size=0 OR a.invalidSize OR BINARY f.deletion_status NOT IN ('active','deleting')) AS uncertain,
 MAX(f.file_size IS NULL OR f.deletion_status IS NULL OR a.missingSize) AS missingMetadata
 FROM UserFile f
 JOIN LATERAL (
 SELECT CAST(f.file_size AS DECIMAL(40,0))+COALESCE(SUM(x.fileSize),0) AS bytes,
 COALESCE(SUM(x.fileSize),0) AS attached, COUNT(*) AS items,
 COALESCE(MIN(x.fileSize),1)<=0 AS invalidSize, COUNT(x.fileSize)<>COUNT(*) AS missingSize
 FROM AttachmentFile x WHERE x.userFileId=f.id
 ) a ON TRUE
 WHERE f.userId=t.id AND NOT (BINARY f.deletion_status <=> 'deleted')
) q ON TRUE`,
        (r) => {
            if (r.missingMetadata || r.recorded === null) {
                quota.issue("missingMetadata", { userId: r.id });
                quota.partial("missing quota metadata");
                assessments.add(r, disk.account(r.id));
                return;
            }
            const recorded = BigInt(r.recorded);
            const active = BigInt(r.activeBytes);
            const deleting = BigInt(r.deletingBytes);
            const logical = active + deleting;
            const largestRelease = BigInt(r.largestRelease);
            const outstanding = BigInt(r.outstanding);
            assessments.add(r, disk.account(r.id));
            totals.recordedBytes += recorded;
            totals.activeLogicalBytes += active;
            totals.deletingLogicalBytes += deleting;
            totals.logicalBytes += logical;
            totals.outstandingReleaseBytes += outstanding;
            if (largestRelease > totals.largestReleaseBytes)
                totals.largestReleaseBytes = largestRelease;
            const sample = {
                userId: r.id,
                recorded,
                logical,
                active,
                deleting,
                largestRelease,
                outstanding,
                legacyOrInvalid: Boolean(r.uncertain),
            };
            const reasons = [];
            if (r.uncertain) reasons.push("ambiguous");
            if (recorded !== logical)
                reasons.push(recorded < logical ? "belowMetadata" : "aboveMetadata");
            if (largestRelease > recorded) reasons.push("individualReleaseRisk");
            if (outstanding > recorded) reasons.push("aggregateReleaseRisk");
            if (recorded > STORAGE_QUOTA.MAX_BYTES) reasons.push("overLimit");
            if (logical > STORAGE_QUOTA.MAX_BYTES) quota.count("logicalOverLimit");
            quota.affected(
                reasons,
                sample,
                largestRelease > recorded
                    ? "HIGH"
                    : reasons.every((reason) => reason === "ambiguous")
                      ? "LOW"
                      : "MEDIUM",
            );
        },
    );
    quota.metrics.logicalQuotaComplete = quotaScanComplete && !quota.metrics.missingMetadata;
    if (quota.metrics.logicalQuotaComplete) Object.assign(quota.metrics, totals);
    else quota.metrics.partialTotals = totals;
    Object.assign(quota.metrics, assessments.report(quotaScanComplete));

    await scan(
        "reportFiles",
        [risk, links, projects],
        sql`t.fileId,t.projectId,t.userId,t.status,p.userId AS owner,p.deleted_at IS NOT NULL AS archived,t.submittedAt>p.deleted_at AS late,
f.id AS linked,f.deletion_status AS state,f.projectId AS fileProject,f.userId AS uploader,
s.status AS submitter,s.deleted_at IS NOT NULL AND s.purge_after<=NOW(6) AS due,u.status AS fileOwner,u.deleted_at IS NOT NULL AND u.purge_after<=NOW(6) AS fileDue,
EXISTS(SELECT 1 FROM ProjectReport other WHERE other.fileId=t.fileId AND other.id<>t.id) AS sharedFile
FROM ProjectReport t LEFT JOIN Project p ON p.id=t.projectId LEFT JOIN UserFile f ON f.id=t.fileId LEFT JOIN User s ON s.id=t.userId LEFT JOIN User u ON u.id=f.userId`,
        (r) => {
            const sample = {
                reportId: r.id,
                fileId: r.fileId,
                projectId: r.projectId,
                submitterId: r.userId,
                uploaderId: r.uploader,
                ownerId: r.owner,
            };
            const direct = r.submitter === "deleted" && r.owner !== r.userId;
            const indirect = r.fileOwner === "deleted" && r.owner !== r.uploader;
            if (direct || indirect) {
                if (direct) risk.count("submitterCascade");
                if (indirect) risk.count("fileCascade");
                risk.count(safe(REPORT_STATUS, r.status));
                risk.count(safe(FILE_DELETION_STATUS, r.state));
                const due = Boolean((direct && r.due) || (indirect && r.fileDue));
                risk.issue(due ? "eligible" : "pendingPurge", sample, "HIGH", due);
            }
            if (r.owner === null || r.submitter === null)
                links.issue("missingReportParent", sample, "HIGH");
            if (!r.linked) links.issue("missingFile", sample, "HIGH");
            else {
                if (r.state !== "active") links.issue("inactiveFile", sample);
                if (r.fileProject !== r.projectId) links.issue("projectMismatch", sample, "HIGH");
                if (r.uploader !== r.userId) links.issue("uploaderMismatch", sample);
            }
            if (r.sharedFile) links.issue("sharedFile", sample, "LOW");
            if (r.archived) {
                links.count("archived");
                projects.count("archivedReports");
            }
            if (r.late) projects.issue("reportAfterArchive", sample, "HIGH");
        },
    );
    await scan(
        "reviews",
        [reviews, domain],
        sql`t.status,t.reportType,t.reviewedAt IS NOT NULL AS reviewed,t.reviewedBy,t.adminNote IS NOT NULL AS noted,u.id AS reviewer FROM ProjectReport t LEFT JOIN User u ON u.id=t.reviewedBy`,
        (r) => {
            const sample = { reportId: r.id };
            status("reportType", REPORT_TYPES, r.reportType, r.id);
            if (status("report", REPORT_STATUS, r.status, r.id) === "unknown")
                reviews.issue("unknownStatus", sample);
            else if (r.status === REPORT_STATUS.PENDING_REVIEW) {
                if (r.reviewed || r.reviewedBy !== null || r.noted)
                    reviews.issue("pendingWithEvidence", sample);
            } else if (!r.reviewed || r.reviewedBy === null)
                reviews.issue("missingReviewEvidence", sample);
            if (r.reviewedBy !== null && !r.reviewer)
                reviews.issue("historicalReviewer", sample, "LOW");
        },
    );

    await scan(
        "leases",
        [keys, domain],
        sql`t.status,t.document_type AS kind,t.request_hash IS NULL AS legacy,
t.request_hash IS NOT NULL AND NOT REGEXP_LIKE(t.request_hash,'^[0-9a-f]{64}$','c') AS malformedHash,
t.lease_token IS NULL OR t.lease_expires_at IS NULL OR t.heartbeat_at IS NULL AS incompleteLease,t.lease_expires_at<=NOW(6) AS expired,
t.response_status IS NULL AS missingStatus, t.completed_at IS NULL AS missingCompletion,
COALESCE(JSON_TYPE(t.response_body),'NULL')<>'OBJECT' AS invalidBody,
JSON_CONTAINS_PATH(t.response_body,'one','$**.storagePath','$**.filePath') AS unsafeBody,
t.resource_type AS resource,t.resource_id IS NOT NULL AS hasId,t.result_reference IS NOT NULL AS hasResult,
f.id AS fileId,p.id AS reportId FROM document_idempotency t LEFT JOIN UserFile f ON t.resource_type='user_file' AND t.resource_id=f.id LEFT JOIN ProjectReport p ON t.resource_type='project_report' AND t.resource_id=p.id`,
        (r) => {
            const kind = safe(documents, r.kind);
            const reasons = [];
            if (status("idempotency", states, r.status, r.id) === "unknown")
                reasons.push("unknownState");
            if (r.legacy) {
                keys.count("legacyHashAbsent");
                if (r.status !== "processing") reasons.push("hashMismatchExpected");
            }
            // The runtime compares hashes exactly, so a malformed one can never match.
            if (r.malformedHash) reasons.push("malformedRequestHash");
            if (r.status === "processing") {
                keys.count("processing");
                if (r.expired) reasons.push("expired");
                if (r.incompleteLease) reasons.push("missingLease");
            }
            if (r.status === "failed") reasons.push("failed." + kind);
            if (r.status === "completed") {
                if (r.missingStatus || r.invalidBody || r.missingCompletion)
                    reasons.push("missingResponse");
                if (r.invalidBody) reasons.push("invalidResponseBody");
                if (r.unsafeBody) reasons.push("unsafeResponse");
                const blocked = r.invalidBody || r.missingStatus || r.unsafeBody;
                const hashBlocked = r.legacy || r.malformedHash;
                if (blocked && !hashBlocked) reasons.push("recovery");
                if (hashBlocked || blocked) keys.count("knownNonReplayable");
                else if (kind === "unknown") {
                    keys.count("replayUnknown");
                    reasons.push("unsupportedDocumentType");
                } else keys.count("structurallyEligible");
                if (!r.hasId || !r.resource) reasons.push("legacyOrIncompleteResource");
                if (
                    r.resource &&
                    r.resource !== (kind === "project_report" ? "project_report" : "user_file")
                )
                    reasons.push("unexpectedResourceType");
                if (r.hasId && r.resource && !r.fileId && !r.reportId)
                    reasons.push("unresolvedResource");
            } else if (r.status === "recovery_required" || r.resource || r.hasId || r.hasResult)
                reasons.push("recovery");
            const high = reasons.includes("recovery") || reasons.includes("unsafeResponse");
            const low = reasons.every(
                (reason) => reason.startsWith("failed.") || reason === "legacyOrIncompleteResource",
            );
            keys.affected(reasons, { recordId: r.id }, high ? "HIGH" : low ? "LOW" : "MEDIUM");
        },
    );
    const year =
        Number(
            new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: "Asia/Bangkok" }).format(
                new Date(),
            ),
        ) + 543;
    Object.assign(counters.metrics, {
        bangkokYear: year,
        rows: 0,
        counters: [],
        capacity: 512,
        truncated: false,
    });
    await scan(
        "counters",
        [counters],
        sql`t.contractType,t.buddhistYear,t.currentNumber,EXISTS(SELECT 1 FROM ContractCounter x WHERE x.contractType=t.contractType AND x.buddhistYear=t.buddhistYear AND x.id<>t.id) AS duplicated FROM ContractCounter t`,
        (r) => {
            const type = safe(["ABS", "DMR", "SIP"], r.contractType);
            // Allocation increments a signed INT then issues max(updated - 1, 1).
            if (![r.id, r.buddhistYear, r.currentNumber].every(Number.isSafeInteger)) throw Error();
            const exhausted = r.currentNumber === 2147483647;
            const sample = {
                counterId: r.id,
                type,
                year: r.buddhistYear,
                currentNumber: r.currentNumber,
                next: exhausted || type === "unknown" ? null : Math.max(r.currentNumber, 1),
            };
            if (type !== "unknown") {
                if (counters.metrics.counters.length < counters.metrics.capacity)
                    counters.metrics.counters.push(sample);
                else {
                    counters.metrics.truncated = true;
                    counters.partial("counter baseline capacity exceeded");
                }
            }
            counters.count("rows");
            if (
                type === "unknown" ||
                r.buddhistYear < 2500 ||
                r.buddhistYear > year ||
                r.currentNumber <= 0 ||
                exhausted ||
                r.duplicated
            )
                counters.issue("unexpectedCounter", sample, "MEDIUM", true);
        },
    );

    await scan(
        "notificationEvents",
        [events, domain],
        sql`t.type,t.projectId,t.projectReportId,p.id AS project,r.status,r.projectId AS reportProject,
EXISTS(SELECT 1 FROM NotificationRecipient n WHERE n.eventId=t.id) AS recipients,
EXISTS(SELECT 1 FROM NotificationEvent x WHERE x.dedupeKey=t.dedupeKey AND x.id<>t.id) AS duplicated
FROM NotificationEvent t LEFT JOIN Project p ON p.id=t.projectId LEFT JOIN ProjectReport r ON r.id=t.projectReportId`,
        (r) => {
            const sample = { eventId: r.id };
            status("eventType", NOTIFICATION_TYPE, r.type, r.id);
            if (!r.projectId) events.count("historicalNullProject");
            else if (!r.project) events.issue("missingProject", sample);
            if (
                [
                    NOTIFICATION_TYPE.PROJECT_REPORT_REVIEWED,
                    NOTIFICATION_TYPE.PROJECT_REPORT_SUBMITTED,
                ].includes(r.type)
            ) {
                if (!r.projectReportId) events.count("historicalNullReport");
                else if (!r.status || (r.projectId && r.projectId !== r.reportProject))
                    events.issue("reportLink", sample);
                else if (
                    r.type === NOTIFICATION_TYPE.PROJECT_REPORT_REVIEWED &&
                    r.status === REPORT_STATUS.PENDING_REVIEW
                )
                    events.issue("pendingReviewEvent", sample);
            }
            if (!r.recipients) events.count("noRemainingRecipients");
            if (r.duplicated) events.issue("duplicateKey", sample);
        },
    );
    await scan(
        "notificationRecipients",
        [events, domain],
        sql`t.audience,t.eventId,e.type,u.id AS recipient,EXISTS(SELECT 1 FROM NotificationRecipient n WHERE n.eventId=t.eventId AND n.recipientUserId=t.recipientUserId AND n.id<>t.id) AS duplicated FROM NotificationRecipient t LEFT JOIN NotificationEvent e ON e.id=t.eventId LEFT JOIN User u ON u.id=t.recipientUserId`,
        (r) => {
            const sample = { recipientId: r.id, eventId: r.eventId };
            if (status("audience", NOTIFICATION_AUDIENCE, r.audience, r.id) === "unknown")
                events.issue("invalidAudience", sample);
            if (!r.type || !r.recipient || r.duplicated)
                events.issue("recipientRelationship", sample);
            if (
                (r.type === NOTIFICATION_TYPE.PROJECT_REPORT_SUBMITTED && r.audience !== "admin") ||
                (r.type === NOTIFICATION_TYPE.PROJECT_REPORT_REVIEWED && r.audience !== "user")
            )
                events.issue("reportAudience", sample, "LOW");
        },
    );
}
