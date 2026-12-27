// Existing retry metadata distinguishes this protocol from legacy DELETING rows.
export const ADMITTED = "V1:ADMITTED";
export const RETRY = "V1:RETRY";
export const RETENTION = "V1:RETENTION";
export const REVIEW = "REVIEW:";

export function admitted(marker: string | null): boolean {
    return marker === ADMITTED || marker === RETRY || marker === RETENTION;
}

export class DeletionBlocked extends Error {}
