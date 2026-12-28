import { deletionTime, type DeletionClock, ADMITTED, RETRY, RETENTION, admitted, DeletionBlocked } from "./deletionState";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { FILE_DELETION_STATUS as State, USER_LIFECYCLE_STATUS as User } from "@/lib/shared/constants";
import { invalidateDashboardStats } from "../dashboardStatsCache";
import { lockFileAccess } from "../filePersistence";
import { releaseStorageQuota } from "../storageQuotaService";
import { assertPurgeDue, buildNoSharedProjectDataWhere } from "../userService/purgeBlockers";
import { assertExclusivePaths, canonicalPath, inspectPath } from "./deletionStorage";

const select = {
    id: true, userId: true, projectId: true, storagePath: true, fileSize: true,
    deletionStatus: true, deletionLastError: true,
    deletionAttempts: true, deletionNextAttemptAt: true,
    projectReports: { take: 1, select: { id: true } },
    attachmentFiles: { take: 101, select: { fileSize: true, filePath: true } },
} as const;
type Candidate = Prisma.UserFileGetPayload<{ select: typeof select }>;

function charge(file: Candidate): bigint {
    if (file.attachmentFiles.length > 100) throw new DeletionBlocked("ATTACHMENT_LIMIT");
    if (typeof file.fileSize !== "bigint" || file.fileSize < BigInt(0) ||
        (file.fileSize === BigInt(0) && file.attachmentFiles.length)) {
        throw new DeletionBlocked("AMBIGUOUS_FILE_SIZE");
    }
    let bytes = file.fileSize;
    for (const attachment of file.attachmentFiles) {
        if (!Number.isSafeInteger(attachment.fileSize) || attachment.fileSize < 0) {
            throw new DeletionBlocked("INVALID_ATTACHMENT_SIZE");
        }
        bytes += BigInt(attachment.fileSize);
    }
    return bytes;
}

// First statement in each deletion transaction. Writers also lock this row.
// No consistent read may establish an older snapshot before this lock.
export async function lockStorageUser(tx: Prisma.TransactionClient, userId: number): Promise<void> {
    const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM User WHERE id = ${userId} FOR UPDATE`;
    if (!rows.length) throw new DeletionBlocked("USER_UNAVAILABLE");
}

async function validate(
    tx: Prisma.TransactionClient, userId: number, files: Candidate[],
): Promise<void> {
    if (files.some(f => f.deletionStatus !== State.ACTIVE && f.deletionStatus !== State.DELETING)) {
        throw new DeletionBlocked("UNKNOWN_STATE");
    }
    const paths = new Map<string, { retry: boolean; size: bigint }>();
    for (const file of files) {
        if (file.projectReports.length) throw new DeletionBlocked("FILE_REFERENCED_BY_REPORT");
        const retry = file.deletionStatus === State.DELETING;
        if (retry && !admitted(file.deletionLastError)) {
            throw new DeletionBlocked("UNVERIFIED_ADMISSION");
        }
        charge(file);
        const entries = [
            { raw: file.storagePath, size: file.fileSize },
            ...file.attachmentFiles.map(a => ({ raw: a.filePath, size: BigInt(a.fileSize) })),
        ];
        for (const { raw, size } of entries) {
            const full = canonicalPath(raw);
            if (paths.has(full)) throw new DeletionBlocked("FILE_SHARED_REFERENCE");
            if (paths.size >= 500) throw new DeletionBlocked("PURGE_LIMIT");
            paths.set(full, { retry, size });
        }
    }
    await assertExclusivePaths(tx, new Set(paths.keys()));
    const where = { userId, deletionStatus: { not: State.DELETED } };
    const primary = await tx.userFile.aggregate({ where, _sum: { fileSize: true } });
    const attachments = await tx.attachmentFile.aggregate({
        where: { userFile: where }, _sum: { fileSize: true }, _min: { fileSize: true },
    });
    const account = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { storageUsedBytes: true } });
    const bytes = attachments._sum.fileSize ?? 0;
    if (!Number.isSafeInteger(bytes) || (attachments._min.fileSize ?? 0) < 0 ||
        (primary._sum.fileSize ?? BigInt(0)) + BigInt(bytes) !== account.storageUsedBytes) {
        throw new DeletionBlocked("UNSAFE_QUOTA_RELEASE");
    }
    for (const [full, { retry, size }] of paths) await inspectPath(full, retry, size);
}

async function admit(tx: Prisma.TransactionClient, userId: number, files: Candidate[]): Promise<number> {
    await validate(tx, userId, files);
    const ids = files.filter(f => f.deletionStatus === State.ACTIVE).map(f => f.id);
    if (!ids.length) return 0;
    const result = await tx.userFile.updateMany({
        where: { userId, id: { in: ids }, deletionStatus: State.ACTIVE },
        data: { deletionStatus: State.DELETING, deletionNextAttemptAt: null, deletionLastError: ADMITTED },
    });
    if (result.count !== ids.length) throw new DeletionBlocked("ADMISSION_CHANGED");
    return result.count;
}

export async function markFileDeleting(id: number, userId: number): Promise<Candidate | null> {
    const hint = await prisma.userFile.findFirst({
        where: { id, userId, deletionStatus: State.ACTIVE },
        select: { projectId: true, project: { select: { userId: true } } },
    });
    if (!hint) return null;
    return prisma.$transaction(async tx => {
        await lockFileAccess(tx, userId, hint.projectId, hint.project?.userId ?? userId);
        const file = await tx.userFile.findFirst({
            where: { id, userId, projectId: hint.projectId, deletionStatus: State.ACTIVE }, select,
        });
        if (!file) return null;
        await admit(tx, userId, [file]);
        return file;
    });
}

export async function markUserFilesDeleting(userId: number, now: Date): Promise<number> {
    return prisma.$transaction(async tx => {
        await lockStorageUser(tx, userId);
        await tx.$queryRaw`SELECT id FROM Project WHERE userId = ${userId} ORDER BY id FOR UPDATE`;
        const eligible = await tx.user.findFirst({
            where: { id: userId, status: User.DELETED, deletedAt: { not: null },
                purgeAfter: { lte: now }, ...buildNoSharedProjectDataWhere(userId) },
            select: { deletedAt: true, purgeAfter: true },
        });
        if (!eligible) {
            await assertPurgeDue(tx, userId, now);
            throw new DeletionBlocked("PURGE_RELATIONSHIP_OR_STATE");
        }
        if (!eligible.deletedAt || !eligible.purgeAfter || !(eligible.deletedAt <= eligible.purgeAfter)) {
            throw new DeletionBlocked("PURGE_LIFECYCLE_INVALID");
        }
        const files = await tx.userFile.findMany({
            where: { userId, deletionStatus: { not: State.DELETED } },
            orderBy: { id: "asc" }, take: 501, select,
        });
        if (files.length > 500) throw new DeletionBlocked("PURGE_LIMIT");
        return admit(tx, userId, files);
    });
}

// Runs under the quota owner's lock. Deferral is a guarded scheduling change,
// never a failed attempt or an authorization to skip the next validation.
async function lifecycleAllowsDeletion(
    tx: Prisma.TransactionClient, file: Candidate, clock?: DeletionClock,
): Promise<boolean | null> {
    const now = deletionTime(clock);
    if (!admitted(file.deletionLastError)) throw new DeletionBlocked("UNVERIFIED_ADMISSION");
    if (file.deletionNextAttemptAt && file.deletionNextAttemptAt > now) return file.deletionLastError === RETENTION ? null : false;
    const account = await tx.user.findFirst({
        where: { id: file.userId, OR: [
            { status: User.ACTIVE, deletedAt: null },
            { status: User.DELETED, purgeAfter: { gt: now } },
            { status: User.DELETED, purgeAfter: { lte: now }, ...buildNoSharedProjectDataWhere(file.userId) },
        ] },
        select: { status: true, deletedAt: true, purgeAfter: true },
    });
    if (account?.status === User.ACTIVE && account.deletedAt === null && account.purgeAfter === null) return true;
    if (account?.status !== User.DELETED || !account.deletedAt || !account.purgeAfter ||
        !(account.deletedAt <= account.purgeAfter)) {
        throw new DeletionBlocked("USER_STATE_OR_RELATIONSHIP");
    }
    // An ordered future pair may reflect clock skew. Only defer in that case.
    // Expiry implies deletedAt <= purgeAfter <= now and passed the relationship filter.
    if (account.purgeAfter <= now) return true;
    const changed = await tx.userFile.updateMany({
        where: {
            id: file.id, userId: file.userId, deletionStatus: State.DELETING,
            deletionLastError: file.deletionLastError, deletionAttempts: file.deletionAttempts,
            OR: [{ deletionNextAttemptAt: null }, { deletionNextAttemptAt: { lte: now } }],
        },
        data: { deletionLastError: RETENTION, deletionNextAttemptAt: account.purgeAfter },
    });
    if (changed.count !== 1) throw new Error("DELETION_SCHEDULE_CHANGED");
    return null;
}

// Retry scheduling updates only UserFile. Lock it after User and before
// establishing a consistent snapshot so a competing schedule is visible.
async function lockDeletion(tx: Prisma.TransactionClient, userId: number, id: number): Promise<void> {
    await lockStorageUser(tx, userId);
    await tx.$queryRaw`SELECT id FROM UserFile WHERE id = ${id} AND userId = ${userId} FOR UPDATE`;
}

export async function loadAdmittedFile(id: number, userId: number, clock?: DeletionClock): Promise<Candidate | null> {
    return prisma.$transaction(async tx => {
        await lockDeletion(tx, userId, id);
        const file = await tx.userFile.findFirst({ where: { id, userId, deletionStatus: State.DELETING }, select });
        if (!file || !(await lifecycleAllowsDeletion(tx, file, clock))) return null;
        await validate(tx, userId, [file]);
        return file;
    });
}

// null means retention was confirmed under lock. false means stale or missing work.
export async function markFileDeleted(id: number, userId: number, clock?: DeletionClock): Promise<boolean | null> {
    const deleted = await prisma.$transaction(async tx => {
        await lockDeletion(tx, userId, id);
        const where = { id, userId, deletionStatus: State.DELETING, deletionLastError: { in: [ADMITTED, RETRY, RETENTION] } };
        const file = await tx.userFile.findFirst({ where, select });
        if (!file) return false;
        const now = deletionTime(clock);
        const allowed = await lifecycleAllowsDeletion(tx, file, now);
        if (!allowed) return allowed;
        const reservedBytes = charge(file);
        const result = await tx.userFile.updateMany({
            where: {
                ...where, projectReports: { none: {} }, deletionAttempts: file.deletionAttempts,
                OR: [{ deletionNextAttemptAt: null }, { deletionNextAttemptAt: { lte: now } }],
            },
            data: { deletionStatus: State.DELETED, deletionNextAttemptAt: null, deletionLastError: null },
        });
        if (result.count !== 1) throw new DeletionBlocked("FINAL_STATE_CHANGED");
        // A genuinely empty file never reserved anything, so there is nothing to release.
        if (reservedBytes > BigInt(0)) await releaseStorageQuota(userId, reservedBytes, tx);
        return true;
    });
    if (deleted) await invalidateDashboardStats([userId]).catch(() => console.error("FILE_CACHE_FAILED", { userId }));
    return deleted;
}
