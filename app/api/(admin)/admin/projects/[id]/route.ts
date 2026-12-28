import { type NextRequest, NextResponse } from "next/server";
import { publicErrorResponse } from "@/lib/api/responses";
import { isGuardError, requireAdminSession } from "@/lib/server/auth/guards";
import { getAdminProjectById } from "@/lib/services/projectService";
import { parsePositiveIntId } from "@/lib/shared/http/id";

/** Latest state of one project, used to reconcile a save that conflicted. */
export async function GET(
    _req: NextRequest,
    { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
    try {
        const guard = await requireAdminSession();
        if (isGuardError(guard)) return guard;

        const projectId = parsePositiveIntId((await params).id);
        const project =
            projectId === null ? null : await getAdminProjectById(projectId);
        if (!project) {
            return NextResponse.json(
                { error: "ไม่พบโครงการ" },
                { status: 404 },
            );
        }
        return NextResponse.json({ project });
    } catch (error) {
        console.error("Error fetching admin project:", error);
        return publicErrorResponse(error, "ไม่สามารถโหลดข้อมูลโครงการได้");
    }
}
