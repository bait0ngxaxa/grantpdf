import { DeletionBlocked } from "@/lib/services/fileService/deletionState";
// User file deletion endpoint
import { NextResponse } from "next/server";
import { type NextRequest } from "next/server";
import {
    isGuardError,
    requireResourceOwner,
    requireUserSession,
} from "@/lib/server/auth/guards";
import {
    getFileForDeletion,
    markFileDeleting,
    markFileDeleted,
    removeStoredFilePaths,
    scheduleFileDeletionRetry,
} from "@/lib/services/fileService";
import { logAudit } from "@/lib/server/audit/auditLog";
import { parsePositiveIntId } from "@/lib/shared/http/id";
import { publicApiError } from "@/lib/shared/http/apiError";
import { buildAuditContext } from "@/lib/api/requestContext";
import { publicErrorResponse } from "@/lib/api/responses";
import { refuseUnexpectedUser } from "@/lib/api/expectedUser";

export async function DELETE(
    req: NextRequest,
    { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
    try {
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;
        const accountError = refuseUnexpectedUser(req, guard.userId);
        if (accountError) return accountError;

        const { id } = await params;
        const docId = parsePositiveIntId(id);
        if (docId === null) {
            throw publicApiError(400, "รหัสเอกสารไม่ถูกต้อง");
        }

        const document = await getFileForDeletion(docId);

        if (!document) {
            return NextResponse.json(
                { error: "ไม่พบเอกสาร" },
                { status: 404 }
            );
        }

        const ownerError = requireResourceOwner(
            guard,
            document.userId,
            "ไม่มีสิทธิ์ลบเอกสารนี้",
        );
        if (ownerError) return ownerError;

        const markedForDeletion = await markFileDeleting(docId, guard.userId);
        if (!markedForDeletion) {
            return NextResponse.json(
                { error: "ไม่พบเอกสาร" },
                { status: 404 },
            );
        }

        try {
            await removeStoredFilePaths(markedForDeletion);
            const finalized = await markFileDeleted(docId, guard.userId);
            if (finalized === null) {
                return NextResponse.json(
                    { error: "เลื่อนการลบเอกสารจนกว่าจะครบระยะเวลาเก็บรักษาบัญชี" },
                    { status: 409 },
                );
            }
            if (!finalized) {
                throw new DeletionBlocked("FINAL_STATE_CHANGED");
            }
        } catch (error: unknown) {
            await scheduleFileDeletionRetry(docId, guard.userId, error).catch(
                () => {
                    console.error("Failed to schedule file deletion retry:", {
                        fileId: docId,
                    });
                },
            );
            throw error;
        }

        // Log user file deletion
        const auditContext = buildAuditContext(guard.session, req);
        logAudit("FILE_DELETE", auditContext.actorUserId, {
            userEmail: auditContext.actorEmail,
            ip: auditContext.ip,
            userAgent: auditContext.userAgent,
            requestId: auditContext.requestId,
            details: {
                deletedFileId: document.id,
                deletedFileName: document.originalFileName,
            },
        });

        return NextResponse.json(
            {
                success: true,
                message: "ลบเอกสารสำเร็จ",
                deletedDocument: {
                    id: document.id,
                    fileName: document.originalFileName,
                },
            },
            { status: 200 }
        );
    } catch (error: unknown) {
        if (error instanceof DeletionBlocked) {
            console.warn("FILE_DELETION_BLOCKED", { reason: error.message });
            return NextResponse.json({ error: error.message === "FILE_REFERENCED_BY_REPORT"
                ? "ไม่สามารถลบไฟล์นี้ได้ เนื่องจากไฟล์ถูกใช้ในรายงานโครงการ"
                : "ไม่สามารถลบไฟล์ได้ กรุณาให้ผู้ดูแลตรวจสอบข้อมูลพื้นที่จัดเก็บและการอ้างอิง" }, { status: 409 });
        }
        console.error("FILE_DELETION_FAILED");
        return publicErrorResponse(error, "ไม่สามารถลบเอกสารได้");
    }
}
