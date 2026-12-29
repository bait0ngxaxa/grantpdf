// Existing retry metadata distinguishes this protocol from legacy DELETING rows.
export const ADMITTED = "V1:ADMITTED";
export const RETRY = "V1:RETRY";
export const RETENTION = "V1:RETENTION";
export const REVIEW = "REVIEW:";

export function admitted(marker: string | null): boolean {
    return marker === ADMITTED || marker === RETRY || marker === RETENTION;
}

/** Stable codes: stored in REVIEW markers, logged and mapped to purge outcomes. */
export type DeletionBlockReason =
    | "ADMISSION_CHANGED"
    | "AMBIGUOUS_FILE_SIZE"
    | "ATTACHMENT_LIMIT"
    | "FILE_OWNER_CHANGED"
    | "FILE_RECORD_MISSING"
    | "FILE_REFERENCED_BY_REPORT"
    | "FILE_SHARED_REFERENCE"
    | "FILE_SIZE_MISMATCH"
    | "FINAL_STATE_CHANGED"
    | "INCOMPLETE_REFERENCES"
    | "INVALID_ATTACHMENT_SIZE"
    | "INVALID_DIRECTORY"
    | "INVALID_STORAGE_FILE"
    | "INVALID_STORAGE_PATH"
    | "MISSING_STORAGE_FILE"
    | "PURGE_LIFECYCLE_INVALID"
    | "PURGE_LIMIT"
    | "PURGE_NOT_ELIGIBLE"
    | "PURGE_RELATIONSHIP_OR_STATE"
    | "REFERENCE_SCAN_LIMIT"
    | "STORAGE_QUOTA_RELEASE_FAILED"
    | "UNKNOWN_STATE"
    | "UNSAFE_QUOTA_RELEASE"
    | "UNVERIFIED_ADMISSION"
    | "USER_STATE_OR_RELATIONSHIP"
    | "USER_UNAVAILABLE";

export class DeletionBlocked extends Error {
    readonly reason: DeletionBlockReason;

    constructor(reason: DeletionBlockReason) {
        super(reason);
        this.reason = reason;
    }
}

export type DeletionClock = Date | (() => Date);

export function deletionTime(clock?: DeletionClock): Date {
    const time = typeof clock === "function" ? clock() : clock ?? new Date();
    if (!Number.isFinite(time.getTime())) throw new Error("INVALID_DELETION_CLOCK");
    return time;
}
