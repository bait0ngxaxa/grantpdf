import { ADMITTED, RETRY, admitted, DeletionBlocked } from "./deletionState";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/server/db";
import { FILE_DELETION_STATUS as State, USER_LIFECYCLE_STATUS as User } from "@/lib/shared/constants";
import { invalidateDashboardStats } from "../dashboardStatsCache";
import { lockFileAccess } from "../filePersistence";
import { buildNoSharedProjectDataWhere } from "../userService/purgeBlockers";
import { assertExclusivePaths, canonicalPath, inspectPath } from "./deletionStorage";

const select = {
    id: true, userId: true, projectId: true, storagePath: true, fileSize: true,
    deletionStatus: true, deletionLastError: true,
    projectReports: { take: 1, select: { id: true } },
    attachmentFiles: { take: 101, select: { fileSize: true, filePath: true } },
} as const;
type Candidate = Prisma.UserFileGetPayload<{ select: typeof select }>;

function charge(file: Candidate): bigint {
    if (typeof file.fileSize !== "bigint" || file.fileSize < BigInt(0) ||
        file.attachmentFiles.length > 100 ||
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
            select: { id: true },
        });
        if (!eligible) throw new DeletionBlocked("PURGE_RELATIONSHIP_OR_STATE");
        const files = await tx.userFile.findMany({
            where: { userId, deletionStatus: { not: State.DELETED } },
            orderBy: { id: "asc" }, take: 501, select,
        });
        if (files.length > 500) throw new DeletionBlocked("PURGE_LIMIT");
        return admit(tx, userId, files);
    });
}

export async function loadAdmittedFile(id: number, userId: number): Promise<Candidate | null> {
    return prisma.$transaction(async tx => {
        await lockStorageUser(tx, userId);
        const file = await tx.userFile.findFirst({ where: { id, userId, deletionStatus: State.DELETING }, select });
        if (file) {
            const permitted = await tx.user.findFirst({
                where: { id: userId, OR: [
                    { status: User.ACTIVE, deletedAt: null },
                    { status: User.DELETED, deletedAt: { not: null }, purgeAfter: { lte: new Date() },
                        ...buildNoSharedProjectDataWhere(userId) },
                ] },
                select: { id: true },
            });
            if (!permitted) throw new DeletionBlocked("USER_STATE_OR_RELATIONSHIP");
            await validate(tx, userId, [file]);
        }
        return file;
    });
}

export async function markFileDeleted(id: number, userId: number): Promise<boolean> {
    const deleted = await prisma.$transaction(async tx => {
        await lockStorageUser(tx, userId);
        const where = { id, userId, deletionStatus: State.DELETING, deletionLastError: { in: [ADMITTED, RETRY] } };
        const file = await tx.userFile.findFirst({ where, select });
        if (!file) return false;
        const reservedBytes = charge(file);
        const result = await tx.userFile.updateMany({
            where: { ...where, projectReports: { none: {} } },
            data: { deletionStatus: State.DELETED, deletionNextAttemptAt: null, deletionLastError: null },
        });
        if (result.count !== 1) throw new DeletionBlocked("FINAL_STATE_CHANGED");
        if (reservedBytes > BigInt(0)) {
            const released = await tx.user.updateMany({
                where: { id: userId, storageUsedBytes: { gte: reservedBytes } },
                data: { storageUsedBytes: { decrement: reservedBytes } },
            });
            if (released.count !== 1) throw new DeletionBlocked("STORAGE_QUOTA_RELEASE_FAILED");
        }
        return true;
    });
    if (deleted) await invalidateDashboardStats([userId]).catch(() => console.error("FILE_CACHE_FAILED", { userId }));
    return deleted;
}
