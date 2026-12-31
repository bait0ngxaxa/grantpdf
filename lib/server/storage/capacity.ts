import fs from "fs/promises";
import { publicApiError } from "@/lib/shared/http/apiError";

function insufficient() {
    return publicApiError(507, "พื้นที่จัดเก็บของระบบไม่เพียงพอ กรุณาติดต่อผู้ดูแลระบบ", "STORAGE_CAPACITY_INSUFFICIENT");
}

function unavailable() {
    return publicApiError(503, "ไม่สามารถตรวจสอบพื้นที่จัดเก็บของระบบได้", "STORAGE_CAPACITY_UNAVAILABLE");
}

export function storageWriteFailure(error: unknown): never {
    if (error && typeof error === "object" && "code" in error &&
        (error.code === "ENOSPC" || error.code === "EDQUOT")) {
        throw insufficient();
    }
    throw error;
}

// Observe the staging mount immediately before exclusive creation. Hard-link
// publication does not allocate a second payload or fall back to copying.
export async function checkCapacity(directory: string, bytes: number): Promise<void> {
    const reserve = process.env.STORAGE_MIN_FREE_BYTES ?? "1073741824";
    if (!/^[1-9][0-9]{0,15}$/.test(reserve) || !Number.isSafeInteger(Number(reserve)) ||
        !Number.isSafeInteger(bytes) || bytes <= 0) {
        throw unavailable();
    }
    let available: bigint;
    try {
        const { bavail, bsize } = await fs.statfs(directory, { bigint: true });
        if (typeof bavail !== "bigint" || typeof bsize !== "bigint" ||
            bavail < BigInt(0) || bsize <= BigInt(0)) throw unavailable();
        available = bavail * bsize;
    } catch {
        throw unavailable();
    }
    if (available < BigInt(bytes) + BigInt(reserve)) throw insufficient();
}
