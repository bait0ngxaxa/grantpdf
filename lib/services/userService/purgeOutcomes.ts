import type { DeletionBlockReason } from "../fileService/deletionState";
import type { FileDeletionReconciliationResult } from "../fileService/reconciliation";

export const USER_PURGE_OUTCOME = {
    PURGED: "purged",
    WAITING_FOR_FILES: "waiting_for_files",
    BLOCKED_BY_SHARED_PROJECT: "blocked_by_shared_project",
    BLOCKED_BY_QUOTA: "blocked_by_quota",
    BLOCKED_BY_STORAGE_INTEGRITY: "blocked_by_storage_integrity",
    BLOCKED_BY_SAFETY_LIMIT: "blocked_by_safety_limit",
    NO_LONGER_ELIGIBLE: "no_longer_eligible",
    ALREADY_PURGED: "already_purged",
    FAILED: "failed",
} as const;

export type UserPurgeOutcome =
    (typeof USER_PURGE_OUTCOME)[keyof typeof USER_PURGE_OUTCOME];

/** Every scanned account adds one to exactly one of these counters. */
export interface UserPurgeCounts {
    purged: number;
    waitingForFiles: number;
    blockedBySharedProjects: number;
    blockedByQuota: number;
    blockedByStorageIntegrity: number;
    blockedBySafetyLimit: number;
    noLongerEligible: number;
    alreadyPurged: number;
    failed: number;
}

export interface UserPurgeResult extends UserPurgeCounts {
    /** Accounts examined, always the sum of the outcome counters. */
    scanned: number;
    /** Scanned accounts that passed the shared-project check and took a lock. */
    processed: number;
    /**
     * Files handled during this run, summed over accounts. An account keeps its
     * own outcome, so a failed file does not raise the account counter `failed`.
     */
    fileReconciliation: FileDeletionReconciliationResult;
    /** The run stopped at `limit` with due accounts left to examine. */
    scanBudgetExhausted: boolean;
    /** Due accounts were left for the next run, for either budget. */
    moreCandidates: boolean;
    /** Age of the oldest account still due, or null when none or unknown. */
    oldestDueAgeSeconds: number | null;
}

const {
    BLOCKED_BY_SHARED_PROJECT: SHARED,
    BLOCKED_BY_QUOTA: QUOTA,
    BLOCKED_BY_STORAGE_INTEGRITY: INTEGRITY,
    BLOCKED_BY_SAFETY_LIMIT: LIMIT,
    NO_LONGER_ELIGIBLE,
    ALREADY_PURGED,
} = USER_PURGE_OUTCOME;

/** Exhaustive, so a new reason cannot silently pass for a shared project. */
export const OUTCOME_BY_REASON: Readonly<
    Record<DeletionBlockReason, UserPurgeOutcome>
> = {
    USER_UNAVAILABLE: ALREADY_PURGED,
    PURGE_NOT_ELIGIBLE: NO_LONGER_ELIGIBLE,
    PURGE_LIFECYCLE_INVALID: NO_LONGER_ELIGIBLE,
    PURGE_RELATIONSHIP_OR_STATE: SHARED,
    USER_STATE_OR_RELATIONSHIP: SHARED,
    FILE_REFERENCED_BY_REPORT: SHARED,
    UNSAFE_QUOTA_RELEASE: QUOTA,
    STORAGE_QUOTA_RELEASE_FAILED: QUOTA,
    AMBIGUOUS_FILE_SIZE: QUOTA,
    INVALID_ATTACHMENT_SIZE: QUOTA,
    PURGE_LIMIT: LIMIT,
    ATTACHMENT_LIMIT: LIMIT,
    REFERENCE_SCAN_LIMIT: LIMIT,
    ADMISSION_CHANGED: INTEGRITY,
    FILE_OWNER_CHANGED: INTEGRITY,
    FILE_RECORD_MISSING: INTEGRITY,
    FILE_SHARED_REFERENCE: INTEGRITY,
    FILE_SIZE_MISMATCH: INTEGRITY,
    FINAL_STATE_CHANGED: INTEGRITY,
    INCOMPLETE_REFERENCES: INTEGRITY,
    INVALID_DIRECTORY: INTEGRITY,
    INVALID_STORAGE_FILE: INTEGRITY,
    INVALID_STORAGE_PATH: INTEGRITY,
    MISSING_STORAGE_FILE: INTEGRITY,
    UNKNOWN_STATE: INTEGRITY,
    UNVERIFIED_ADMISSION: INTEGRITY,
};

export const COUNTER_BY_OUTCOME: Readonly<
    Record<UserPurgeOutcome, keyof UserPurgeCounts>
> = {
    purged: "purged",
    waiting_for_files: "waitingForFiles",
    blocked_by_shared_project: "blockedBySharedProjects",
    blocked_by_quota: "blockedByQuota",
    blocked_by_storage_integrity: "blockedByStorageIntegrity",
    blocked_by_safety_limit: "blockedBySafetyLimit",
    no_longer_eligible: "noLongerEligible",
    already_purged: "alreadyPurged",
    failed: "failed",
};

/** An account or a file failed. Waiting, deferred and blocked work does not count. */
export function hasPurgeFailure(
    result: Pick<UserPurgeResult, "failed" | "fileReconciliation">,
): boolean {
    return result.failed > 0 || result.fileReconciliation.failed > 0;
}

export function emptyPurgeCounts(): UserPurgeCounts {
    return {
        purged: 0,
        waitingForFiles: 0,
        blockedBySharedProjects: 0,
        blockedByQuota: 0,
        blockedByStorageIntegrity: 0,
        blockedBySafetyLimit: 0,
        noLongerEligible: 0,
        alreadyPurged: 0,
        failed: 0,
    };
}
