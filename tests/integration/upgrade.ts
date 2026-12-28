import { PrismaClient } from "@prisma/client";

const TABLES = [
    "User", "Program", "Project", "ProjectCoOwner", "UserFile", "AttachmentFile",
    "ProjectReport", "NotificationEvent", "NotificationRecipient", "audit_logs",
] as const;

const SEED = [
    `INSERT INTO User (id, name, email, password) VALUES
        (1, 'เจ้าของ', 'owner@example.invalid', 'x'), (2, 'ผู้ร่วม', 'member@example.invalid', 'x')`,
    `INSERT INTO Program (id, name) VALUES (1, 'โครงการหลัก')`,
    `INSERT INTO Project (id, name, status, statusNote, allowCoOwners, programId, userId, deleted_at) VALUES
        (1, 'โครงการใช้งาน', 'อนุมัติ', 'หมายเหตุ', 1, 1, 1, NULL),
        (2, 'เก็บถาวร__deleted_2', 'ปิดโครงการ', NULL, 0, NULL, 1, '2026-01-02 03:04:05.123456')`,
    `INSERT INTO ProjectCoOwner (projectId, coOwnerUserId, assignedById) VALUES (1, 2, 1)`,
    `INSERT INTO UserFile (id, originalFileName, storagePath, fileExtension, file_size, userId, projectId) VALUES
        (1, 'เอกสาร.pdf', 'storage/documents/a', 'pdf', 5, 2, 1), (2, 'เก่า.pdf', 'storage/reports/b', 'pdf', 6, 1, 2)`,
    `INSERT INTO AttachmentFile (fileName, filePath, fileSize, mimeType, userFileId) VALUES
        ('แนบ.pdf', 'storage/attachments/c', 7, 'application/pdf', 1)`,
    `INSERT INTO ProjectReport (id, reportType, status, reviewedAt, reviewedBy, userId, projectId, fileId) VALUES
        (1, 'รายงานความก้าวหน้า', 'รอตรวจสอบ', '2026-01-01 00:00:00', 1, 2, 1, 1),
        (2, 'รายงานฉบับสมบูรณ์', 'อนุมัติแล้ว', '2026-01-01 00:00:00', 1, 1, 2, 2)`,
    `INSERT INTO NotificationEvent (id, type, projectId, projectReportId, title, message, dedupeKey) VALUES
        (1, 'PROJECT_REPORT_REVIEWED', 1, 1, 'x', 'x', 'project-report-reviewed:1')`,
    `INSERT INTO NotificationRecipient (eventId, recipientUserId) VALUES (1, 2)`,
    `INSERT INTO audit_logs (action, target_type, target_id, details) VALUES
        ('ADMIN_PROJECT_UPDATE', 'project', '1', JSON_OBJECT('previousStatus', 'เดิม'))`,
];

/** Fills the previous schema, applies the version migration and compares every row. */
export async function verifyVersionUpgrade(url: string, applyMigration: () => void): Promise<void> {
    const db = new PrismaClient({ datasourceUrl: url });
    const rows = async (table: string): Promise<Record<string, unknown>[]> =>
        db.$queryRawUnsafe(`SELECT * FROM \`${table}\` ORDER BY id`);
    const text = (value: unknown): string =>
        JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item));
    const snapshot = async (): Promise<Record<string, Record<string, unknown>[]>> => {
        const result: Record<string, Record<string, unknown>[]> = {};
        for (const table of TABLES) result[table] = await rows(table);
        return result;
    };

    try {
        for (const statement of SEED) await db.$executeRawUnsafe(statement);
        const before = await snapshot();
        if (TABLES.some((table) => before[table].length === 0)) throw new Error("Upgrade seed is incomplete");
        if (before.Project.some((project) => "version" in project)) throw new Error("Expected the old schema");

        // Cached prepared statements would keep returning the old column list.
        await db.$disconnect();
        applyMigration();
        const after = await snapshot();
        const versions = after.Project.map(({ version }) => Number(version));
        if (versions.join() !== "1,1") throw new Error(`Unexpected initial versions: ${versions.join()}`);
        for (const project of after.Project) delete project.version;
        const changed = TABLES.filter((table) => text(before[table]) !== text(after[table]));
        if (changed.length > 0) throw new Error(`Migration changed rows in ${changed.join()}`);

        const created = await db.project.create({ data: { userId: 1, name: "หลังอัปเกรด" } });
        if (created.version !== 1) throw new Error("New projects must start at version 1");
        // What the previous release does: it never mentions the new column.
        await db.$executeRawUnsafe("INSERT INTO Project (name, userId) VALUES ('โค้ดรุ่นก่อน', 1)");
        process.stdout.write("Version migration kept every seeded row\n");
    } finally {
        await db.$disconnect();
    }
}
