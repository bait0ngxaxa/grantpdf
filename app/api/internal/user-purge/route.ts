import { NextResponse } from "next/server";
import { isAuthorizedUserPurgeJob } from "@/lib/server/auth/internalJob";
import { purgeDeletedUsers } from "@/lib/services/userService";
import {
    logPurgeResult,
    purgeErrorCode,
} from "@/lib/services/userService/purgeLog";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<NextResponse> {
    if (!isAuthorizedUserPurgeJob(request)) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    try {
        const result = await purgeDeletedUsers();
        logPurgeResult("internal_api", result);
        // Finished accounts are committed. The next run reaches the failed ones
        // again, so a partial failure must not look like a batch to repeat.
        return NextResponse.json({
            success: true,
            ...result,
            ...(result.failed > 0 ? { partialFailure: true } : {}),
        });
    } catch (error: unknown) {
        console.error("USER_PURGE_RUN_FAILED", { code: purgeErrorCode(error) });
        return NextResponse.json(
            { error: "User purge failed" },
            { status: 500 },
        );
    }
}
