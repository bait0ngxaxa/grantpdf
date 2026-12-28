import type { Prisma } from "@prisma/client";
import { lockFileAccess } from "@/lib/services/filePersistence";
import { notifyProjectCreated } from "@/lib/services/notificationEventService";
import { programExists } from "@/lib/services/programService";
import { publicApiError } from "@/lib/shared/http/apiError";
import {
    findOwnedProjectByName,
    findProjectByIdAndUser,
    findSharedProjectNames,
} from "./userProjectLookups";

/** Identity the document is rendered with and must still match when it is stored. */
export interface DocumentProjectTarget {
    /** Null means the project is created or restored together with the document. */
    projectId: number | null;
    name: string;
    programId: number;
    /** Used only when a new project is created. */
    description: string;
}

interface ResolveDocumentProjectInput {
    userId: number;
    projectId: number | null;
    programId: number | null;
    /** Null when the client makes no claim about the selected project's name. */
    submittedName: string | null;
    description: string;
}

interface DocumentProject {
    id: number;
    name: string;
    description: string | null;
}

interface ProjectIdentity {
    name: string;
    programId: number | null;
}

interface LockedProject extends DocumentProject, ProjectIdentity {
    deletedAt: Date | null;
}

const RESELECT = "กรุณารีเฟรชหน้าหรือเลือกโครงการอีกครั้ง";

function assertProjectIdentity(
    project: ProjectIdentity,
    name: string | null,
    programId: number | null,
): asserts project is ProjectIdentity & { programId: number } {
    if (project.programId === null) {
        throw publicApiError(
            400,
            "โครงการนี้ยังไม่ได้กำหนดโครงการหลัก กรุณาให้ผู้ดูแลระบบกำหนดก่อนสร้างเอกสาร",
        );
    }
    // The database collation treats some distinct Thai names as equal.
    if (name !== null && project.name.trim() !== name.trim()) {
        throw publicApiError(
            409,
            `ชื่อโครงการไม่ตรงกับข้อมูลในระบบ ${RESELECT}`,
        );
    }
    if (programId !== null && project.programId !== programId) {
        throw publicApiError(
            409,
            `โครงการหลักไม่ตรงกับข้อมูลในระบบ ${RESELECT}`,
        );
    }
}

function inactiveProgramError(): ReturnType<typeof publicApiError> {
    return publicApiError(
        400,
        "โครงการหลักที่เลือกไม่ถูกต้องหรือถูกปิดใช้งาน",
    );
}

/** Read-only check that runs before rendering. It never changes project data. */
export async function resolveDocumentProject(
    input: ResolveDocumentProjectInput,
): Promise<DocumentProjectTarget> {
    const { userId, programId, submittedName, description } = input;

    if (input.projectId !== null) {
        const project = await findProjectByIdAndUser(input.projectId, userId);
        if (!project) {
            throw publicApiError(
                400,
                "ไม่พบโครงการหรือคุณไม่มีสิทธิ์เข้าถึงโครงการนี้",
            );
        }
        assertProjectIdentity(project, submittedName, programId);
        return {
            projectId: project.id,
            name: project.name,
            programId: project.programId,
            description,
        };
    }

    const name = submittedName?.trim();
    if (!name) throw publicApiError(400, "กรุณาระบุชื่อโครงการ");
    if (programId === null) {
        throw publicApiError(400, "กรุณาเลือกโครงการหลักก่อนสร้างเอกสาร");
    }

    const sharedNames = await findSharedProjectNames(name, userId);
    if (sharedNames.some((sharedName) => sharedName.trim() === name)) {
        throw publicApiError(
            409,
            "มีโครงการร่วมที่ใช้ชื่อนี้อยู่แล้ว กรุณาเลือกโครงการจากรายการก่อนสร้างเอกสาร",
        );
    }

    const owned = await findOwnedProjectByName(name, userId);
    if (owned) {
        assertProjectIdentity(owned, name, programId);
        return {
            projectId: owned.deletedAt === null ? owned.id : null,
            name: owned.name,
            programId,
            description,
        };
    }

    if (!(await programExists(programId))) throw inactiveProgramError();
    return { projectId: null, name, programId, description };
}

async function lockTargetProject(
    tx: Prisma.TransactionClient,
    userId: number,
    target: DocumentProjectTarget,
): Promise<LockedProject | undefined> {
    const rows =
        target.projectId === null
            ? await tx.$queryRaw<LockedProject[]>`
                SELECT id, name, description, programId, deleted_at AS deletedAt
                FROM Project WHERE userId = ${userId} AND name = ${target.name}
                FOR UPDATE`
            : await tx.$queryRaw<LockedProject[]>`
                SELECT id, name, description, programId, deleted_at AS deletedAt
                FROM Project WHERE id = ${target.projectId} FOR UPDATE`;
    return rows[0];
}

/**
 * Rechecks the rendered identity under User then Project locks. A new or
 * restored project commits or rolls back with the document that needs it.
 * Must run before other reads in the transaction so its snapshot is current.
 */
export async function bindDocumentProject(
    tx: Prisma.TransactionClient,
    userId: number,
    target: DocumentProjectTarget,
): Promise<DocumentProject> {
    await lockFileAccess(tx, userId, target.projectId);
    const project = await lockTargetProject(tx, userId, target);

    if (project) {
        assertProjectIdentity(project, target.name, target.programId);
        if (project.deletedAt !== null) {
            await tx.project.update({
                where: { id: project.id },
                data: { deletedAt: null, version: { increment: 1 } },
                select: { id: true },
            });
            await notifyProjectCreated(tx, {
                projectId: project.id,
                projectName: project.name,
                actorUserId: userId,
            });
        }
        return {
            id: project.id,
            name: project.name,
            description: project.description,
        };
    }

    const activeProgram = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM Program WHERE id = ${target.programId}
        AND isActive = 1 FOR SHARE`;
    if (activeProgram.length !== 1) throw inactiveProgramError();

    const created = await tx.project.create({
        data: {
            name: target.name,
            description: target.description,
            userId,
            programId: target.programId,
        },
        select: { id: true, name: true, description: true },
    });
    await notifyProjectCreated(tx, {
        projectId: created.id,
        projectName: created.name,
        actorUserId: userId,
    });
    return created;
}
