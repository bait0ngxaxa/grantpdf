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
const expired = sql`t.deleted_at IS NOT NULL AND t.purge_after<=NOW(6)`;

/** @param {(statement: import("@prisma/client").Prisma.Sql) => Promise<Record<string, unknown>[]>} read */
export async function inspectDatabase(read, c, options, signal) {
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
    const disk = await storageChecks(c, options, signal);
    async function run(name, checks, task) {
        signal.throwIfAborted();
        try {
            await task();
            health.count("available." + name);
        } catch {
            for (const check of checks) check.partial(name + " read incomplete");
            health.partial(name + " query or schema unavailable");
        }
    }
    // Each projection has one row per t.id. No offset scans or application transactions.
    async function scan(name, checks, projection, visit, afterPage) {
        await run(name, checks, async () => {
            let cursor = null;
            while (true) {
                signal.throwIfAborted();
                const where = cursor === null ? Prisma.empty : sql`WHERE t.id>${cursor}`;
                const rows = await read(
                    sql`SELECT /*+ MAX_EXECUTION_TIME(15000) */ t.id, ${projection} ${where} ORDER BY t.id LIMIT ${options.batchSize}`,
                );
                for (const row of rows) visit(row);
                if (afterPage) await afterPage(rows);
                if (rows.length < options.batchSize) break;
                const next = rows.at(-1).id;
                if (cursor !== null && next <= cursor) throw Error();
                cursor = next;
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
                if (r.removed && r.scheduled) users.count(r.due ? "eligible" : "waiting");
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
        sql`t.userId,t.projectId,t.downloadStatus,t.deletion_status AS state,t.deletion_attempts AS attempts,
t.deletion_next_attempt_at IS NOT NULL AS scheduled,t.deletion_next_attempt_at<=NOW(6) AS ready,t.deletion_last_error IS NOT NULL AS failed,
(t.updated_at IS NULL OR t.updated_at<=NOW(6)-INTERVAL 5 MINUTE) AS stale,
p.userId AS owner,p.deleted_at IS NOT NULL AS archived,t.created_at>p.deleted_at AS late,
u.status AS uploader,u.deleted_at IS NOT NULL AND u.purge_after<=NOW(6) AS due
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
                cross.issue(
                    r.due ? "eligible" : "pendingPurge",
                    { ...sample, state },
                    "HIGH",
                    Boolean(r.due && state !== "deleted"),
                );
            }
            if (r.archived && state === "active") projects.count("archivedActiveFiles");
            if (r.late) projects.issue("fileAfterArchive", sample, "HIGH");
            if (state === "unknown") retry.issue("invalidState", sample);
            if (state === "deleting") {
                retry.count("deleting");
                if (r.ready || (!r.scheduled && r.stale)) retry.count("eligibleForRetry");
                if (r.ready || (!r.scheduled && r.stale))
                    retry.issue(r.scheduled ? "retryDue" : "stale", sample);
                else retry.count(r.scheduled ? "backoff" : "inProgress");
                if (r.attempts >= 2) retry.issue("repeatedFailures", sample);
                if (
                    Boolean(r.attempts) !== Boolean(r.scheduled) ||
                    Boolean(r.failed) !== Boolean(r.scheduled)
                )
                    retry.issue("retryMetadata", sample);
            } else if (r.scheduled || r.failed || (state === "active" && r.attempts))
                retry.issue("unexpectedRetry", sample);
            if (r.attempts < 0) retry.issue("negativeAttempts", sample);
        },
    );

    await scan(
        "primaryMetadata",
        [meta, quota, ...(options.mode === "deep" ? [c.D06, c.D07] : [])],
        sql`t.userId,t.storagePath AS path,t.deletion_status AS state,CAST(t.file_size AS CHAR) AS bytes,EXISTS(SELECT 1 FROM AttachmentFile a WHERE a.userFileId=t.id) AS attached FROM UserFile t`,
        (r) => {
            if (r.state === "active" && BigInt(r.bytes) === 0n) {
                meta.issue("legacyZero", { fileId: r.id }, "LOW");
                if (r.attached) meta.count("zeroWithAttachments");
            }
        },
        disk.page,
    );
    await scan(
        "attachmentMetadata",
        [meta, quota, ...(options.mode === "deep" ? [c.D06, c.D07] : [])],
        sql`f.userId,t.filePath AS path,t.fileSize AS bytes,t.userFileId AS parent,1 AS attachment,f.deletion_status AS state FROM AttachmentFile t LEFT JOIN UserFile f ON f.id=t.userFileId`,
        (r) => {
            if (!r.state) meta.issue("missingParent", { attachmentId: r.id });
            if (r.bytes <= 0) meta.issue("suspiciousAttachmentSize", { attachmentId: r.id });
        },
        disk.page,
    );
    await disk.finish();

    // Separate indexed sums prevent multiplying the primary size by the attachment count.
    quota.metrics.recordedBytes = 0n;
    quota.metrics.logicalBytes = 0n;
    await scan(
        "quota",
        [quota],
        sql`CAST(t.storage_used_bytes AS CHAR) AS recorded,
CAST((SELECT COALESCE(SUM(f.file_size),0) FROM UserFile f WHERE f.userId=t.id AND BINARY f.deletion_status IN ('active','deleting')) AS CHAR) AS primaryBytes,
CAST((SELECT COALESCE(SUM(a.fileSize),0) FROM UserFile f JOIN AttachmentFile a ON a.userFileId=f.id WHERE f.userId=t.id AND BINARY f.deletion_status IN ('active','deleting')) AS CHAR) AS attachmentBytes,
EXISTS(SELECT 1 FROM UserFile f WHERE f.userId=t.id AND (BINARY f.deletion_status NOT IN ('active','deleting','deleted') OR (f.deletion_status<>'deleted' AND (f.file_size=0 OR EXISTS(SELECT 1 FROM AttachmentFile a WHERE a.userFileId=f.id AND a.fileSize<=0))))) AS uncertain,
EXISTS(SELECT 1 FROM UserFile f WHERE f.userId=t.id AND f.deletion_status='deleting') AS releasing FROM User t`,
        (r) => {
            const recorded = BigInt(r.recorded);
            const logical = BigInt(r.primaryBytes) + BigInt(r.attachmentBytes);
            quota.metrics.recordedBytes += recorded;
            quota.metrics.logicalBytes += logical;
            const sample = {
                userId: r.id,
                recorded,
                logical,
                legacyOrInvalid: Boolean(r.uncertain),
            };
            if (r.uncertain) quota.issue("ambiguous", sample, "LOW");
            if (recorded !== logical)
                quota.issue(recorded < logical ? "belowMetadata" : "aboveMetadata", sample);
            if (r.releasing && recorded < logical) quota.issue("releaseRisk", sample, "HIGH", true);
            if (recorded > STORAGE_QUOTA.MAX_BYTES) quota.issue("overLimit", sample);
            if (logical > STORAGE_QUOTA.MAX_BYTES) quota.count("logicalOverLimit");
        },
    );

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
t.lease_token IS NULL OR t.lease_expires_at IS NULL OR t.heartbeat_at IS NULL AS incompleteLease,t.lease_expires_at<=NOW(6) AS expired,
t.response_status IS NULL OR COALESCE(JSON_TYPE(t.response_body),'NULL')<>'OBJECT' OR t.completed_at IS NULL AS badResponse,
t.resource_type AS resource,t.resource_id IS NOT NULL AS hasId,t.result_reference IS NOT NULL AS hasResult,
f.id AS fileId,p.id AS reportId FROM document_idempotency t LEFT JOIN UserFile f ON t.resource_type='user_file' AND t.resource_id=f.id LEFT JOIN ProjectReport p ON t.resource_type='project_report' AND t.resource_id=p.id`,
        (r) => {
            const sample = { recordId: r.id };
            const kind = safe(documents, r.kind);
            if (status("idempotency", states, r.status, r.id) === "unknown")
                keys.issue("unknownState", sample);
            if (r.legacy) keys.count("legacyHashAbsent");
            if (r.status === "processing") {
                if (r.expired) keys.issue("expired", sample);
                if (r.incompleteLease) keys.issue("missingLease", sample);
            }
            if (r.status === "failed") keys.issue("failed." + kind, sample, "LOW");
            if (r.status === "completed") {
                if (r.badResponse) keys.issue("missingResponse", sample);
                if (!r.hasId || !r.resource)
                    keys.issue("legacyOrIncompleteResource", sample, "LOW");
                if (
                    r.resource &&
                    r.resource !== (kind === "project_report" ? "project_report" : "user_file")
                )
                    keys.issue("unexpectedResourceType", sample);
                if (r.hasId && r.resource && !r.fileId && !r.reportId)
                    keys.issue("unresolvedResource", sample);
            } else if (r.status === "recovery_required" || r.resource || r.hasId || r.hasResult)
                keys.issue("recovery", sample, "HIGH");
        },
    );
    const year =
        Number(
            new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: "Asia/Bangkok" }).format(
                new Date(),
            ),
        ) + 543;
    counters.metrics.bangkokYear = year;
    await scan(
        "counters",
        [counters],
        sql`t.contractType,t.buddhistYear,t.currentNumber,EXISTS(SELECT 1 FROM ContractCounter x WHERE x.contractType=t.contractType AND x.buddhistYear=t.buddhistYear AND x.id<>t.id) AS duplicated FROM ContractCounter t`,
        (r) => {
            const type = safe(["ABS", "DMR", "SIP"], r.contractType);
            const sample = { counterId: r.id, type, year: r.buddhistYear, next: r.currentNumber };
            counters.count("rows");
            if (
                type === "unknown" ||
                r.buddhistYear < 2500 ||
                r.buddhistYear > year ||
                r.currentNumber <= 0 ||
                r.duplicated
            )
                counters.issue("unexpectedCounter", sample, "MEDIUM", true);
            else counters.sample(sample);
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
