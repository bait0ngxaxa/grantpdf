import { NextResponse } from "next/server";
import { requireAdminSession, isGuardError } from "@/lib/server/auth/guards";
import { updateProjectCoOwnersSchema } from "@/lib/validation/schemas";
import { updateAdminProjectWithAudit } from "@/lib/services/projectService";
import { getCoOwnerUserOptions } from "@/lib/services/userService";
import { applyAdminMutationRateLimit } from "@/lib/server/rate-limit/adminMutationRateLimit";
import { readJsonBody, getFirstValidationMessage } from "@/lib/api/body";
import { buildAuditContext } from "@/lib/api/requestContext";
import {
    adminProjectErrorResponse,
    publicErrorResponse,
    validationErrorResponse,
} from "@/lib/api/responses";

export async function GET(): Promise<NextResponse> {
    try {
        const guard = await requireAdminSession();
        if (isGuardError(guard)) return guard;

        const users = await getCoOwnerUserOptions();

        return NextResponse.json({ users });
    } catch (error) {
        console.error("Error fetching co-owner user options:", error);
        return publicErrorResponse(error, "ไม่สามารถดึงรายชื่อผู้ใช้ได้");
    }
}

/**
 * Kept for callers of the older membership-only request. It runs the same
 * mutation as PUT /api/admin/projects and needs expectedVersion as well.
 */
export async function PUT(req: Request): Promise<NextResponse> {
    try {
        const rateLimitResponse = await applyAdminMutationRateLimit(req);
        if (rateLimitResponse) return rateLimitResponse;

        const body = await readJsonBody(req);
        const parsed = updateProjectCoOwnersSchema.safeParse(body);
        if (!parsed.success) {
            return validationErrorResponse(
                getFirstValidationMessage(parsed.error),
            );
        }

        const guard = await requireAdminSession();
        if (isGuardError(guard)) return guard;

        const { changed, project } = await updateAdminProjectWithAudit(
            parsed.data,
            buildAuditContext(guard.session, req),
        );

        return NextResponse.json({
            success: true,
            changed,
            allowCoOwners: project.allowCoOwners,
            coOwners: project.coOwners,
            version: project.version,
            message: "อัปเดตเจ้าของร่วมโครงการสำเร็จ",
        });
    } catch (error) {
        return adminProjectErrorResponse(
            error,
            "ไม่สามารถอัปเดตเจ้าของร่วมโครงการได้",
        );
    }
}
