import { type NextRequest, NextResponse } from "next/server";
import { isGuardError, requireUserSession } from "@/lib/server/auth/guards";
import {
    projectVersionQuerySchema,
    updateProjectSchema,
} from "@/lib/validation/schemas";
import { parsePositiveIntId } from "@/lib/shared/http/id";
import { isPublicApiError, publicApiError } from "@/lib/shared/http/apiError";
import {
    getEditableProject,
    updateProjectWithAudit,
    deleteProjectWithAudit,
} from "@/lib/services/projectService";
import { applyRateLimit } from "@/lib/server/rate-limit/rateLimit";
import { RATE_LIMIT } from "@/lib/shared/constants";
import { readJsonBody, getFirstValidationMessage } from "@/lib/api/body";
import { buildAuditContext } from "@/lib/api/requestContext";
import {
    publicErrorResponse,
    rateLimitExceededResponse,
    validationErrorResponse,
} from "@/lib/api/responses";

// GET: ข้อมูลล่าสุดของโครงการสำหรับฟอร์มแก้ไข
export async function GET(
    _req: NextRequest,
    { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
    try {
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;

        const projectId = parsePositiveIntId((await params).id);
        const project =
            projectId === null
                ? null
                : await getEditableProject(projectId, guard.userId);
        if (!project) {
            return NextResponse.json(
                { error: "ไม่พบโครงการ" },
                { status: 404 },
            );
        }
        return NextResponse.json({ project });
    } catch (error) {
        console.error("Error fetching project:", error);
        return publicErrorResponse(error, "ไม่สามารถโหลดข้อมูลโครงการได้");
    }
}

// PUT: อัพเดตโครงการ
export async function PUT(
    req: NextRequest,
    { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
    try {
        const rateLimitResult = await applyRateLimit({
            request: req,
            routeKey: RATE_LIMIT.USER.PROJECT_MUTATION.ROUTE_KEY,
            limit: RATE_LIMIT.USER.PROJECT_MUTATION.LIMIT,
            windowMs: RATE_LIMIT.USER.PROJECT_MUTATION.WINDOW_MS,
        });

        if (!rateLimitResult.success) {
            return rateLimitExceededResponse(
                rateLimitResult,
                "ส่งคำขอบ่อยเกินไป กรุณาลองใหม่อีกครั้ง",
            );
        }

        const resolvedParams = await params;
        const projectId = parsePositiveIntId(resolvedParams.id);
        if (projectId === null) {
            throw publicApiError(400, "รหัสโครงการไม่ถูกต้อง");
        }

        const body = await readJsonBody(req);
        const parsed = updateProjectSchema.safeParse(body);
        if (!parsed.success) {
            return validationErrorResponse(
                getFirstValidationMessage(parsed.error),
            );
        }
        const { expectedVersion, name, description } = parsed.data;
        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;

        const updatedProject = await updateProjectWithAudit(
            projectId,
            guard.userId,
            expectedVersion,
            name,
            description && description.trim() !== "" ? description : undefined,
            buildAuditContext(guard.session, req),
        );

        return NextResponse.json(updatedProject, {
            headers: rateLimitResult.headers,
        });
    } catch (error) {
        if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
            return NextResponse.json(
                { error: "ไม่พบโครงการ" },
                { status: 404 },
            );
        }
        if (error instanceof Error && error.message === "PROJECT_NAME_CONFLICT") {
            return NextResponse.json(
                { error: "มีชื่อโครงการนี้อยู่แล้ว" },
                { status: 409 },
            );
        }

        if (!isPublicApiError(error)) {
            console.error("Error updating project:", error);
        }
        return publicErrorResponse(error, "ไม่สามารถอัปเดตโครงการได้");
    }
}

// DELETE: ลบโครงการ
export async function DELETE(
    req: NextRequest,
    { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
    try {
        const rateLimitResult = await applyRateLimit({
            request: req,
            routeKey: RATE_LIMIT.USER.PROJECT_MUTATION.ROUTE_KEY,
            limit: RATE_LIMIT.USER.PROJECT_MUTATION.LIMIT,
            windowMs: RATE_LIMIT.USER.PROJECT_MUTATION.WINDOW_MS,
        });

        if (!rateLimitResult.success) {
            return rateLimitExceededResponse(
                rateLimitResult,
                "ส่งคำขอบ่อยเกินไป กรุณาลองใหม่อีกครั้ง",
            );
        }

        const resolvedParams = await params;
        const projectId = parsePositiveIntId(resolvedParams.id);
        if (projectId === null) {
            throw publicApiError(400, "รหัสโครงการไม่ถูกต้อง");
        }

        const parsedVersion = projectVersionQuerySchema.safeParse(
            new URL(req.url).searchParams.get("expectedVersion"),
        );
        if (!parsedVersion.success) {
            return validationErrorResponse(
                getFirstValidationMessage(parsedVersion.error),
            );
        }

        const guard = await requireUserSession();
        if (isGuardError(guard)) return guard;

        await deleteProjectWithAudit(
            projectId,
            guard.userId,
            parsedVersion.data,
            buildAuditContext(guard.session, req),
        );

        return NextResponse.json(
            { message: "ลบโครงการสำเร็จ" },
            { headers: rateLimitResult.headers },
        );
    } catch (error) {
        if (error instanceof Error && error.message === "PROJECT_NOT_FOUND") {
            return NextResponse.json(
                { error: "ไม่พบโครงการ" },
                { status: 404 },
            );
        }
        if (
            error instanceof Error &&
            error.message === "PROJECT_DELETE_FORBIDDEN"
        ) {
            return NextResponse.json(
                { error: "เฉพาะเจ้าของโครงการเท่านั้นที่ลบโครงการได้" },
                { status: 403 },
            );
        }

        if (!isPublicApiError(error)) {
            console.error("Error deleting project:", error);
        }
        return publicErrorResponse(error, "ไม่สามารถลบโครงการได้");
    }
}
