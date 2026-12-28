"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isCanonicalId } from "@/lib/shared/http/id";
import { createUploadIdempotencyKey, type OperationAttempt } from "./request";
import {
    isSameFormData,
    readOperationResult,
    type OperationResult,
    type UnresolvedPhase,
} from "./operationOutcome";
import {
    clearPendingMarkerIfOwned,
    ownsPendingMarker,
    readPendingMarker,
    renewPendingMarkerIfOwned,
    reservePendingMarker,
    type PendingMarker,
} from "./pendingOperationMarker";

export interface OperationRequest {
    url: string;
    /** What the user submitted. Compared with the original before a retry. */
    content: FormData;
    /**
     * Builds the body of a new operation. Omitted when content is the body.
     * It must start no further upload once isCurrent returns false.
     */
    prepareBody?: (isCurrent: () => boolean) => Promise<FormData>;
    /** Asked when prepareBody fails. Without it, something may be stored. */
    preparationMayHaveStored?: () => boolean;
}

interface PendingOperation {
    readonly key: string;
    readonly userId: string;
    /** Proves ownership of the marker. Unrelated to the key or the content. */
    readonly token: string;
    url: string;
    content: FormData;
    /** Null until preparation succeeds. Never changes after the first request. */
    body: FormData | null;
    uncertain: boolean;
}

export interface UnresolvedOperation {
    phase: UnresolvedPhase;
    detail: string | null;
}

interface UseLogicalOperationOptions<T> {
    userId: string;
    /** Separates operations that may be pending side by side. */
    scope: string;
    send: (
        url: string,
        init: RequestInit,
        attempt: OperationAttempt,
    ) => Promise<Response>;
    parseSuccess: (body: unknown) => T | null;
    failureMessage: string;
}

export interface UseLogicalOperationReturn<T> {
    unresolved: UnresolvedOperation | null;
    /** Reads the synchronous guard, unlike state set during the same event. */
    isBusy: () => boolean;
    /**
     * Returns null when another submission of this operation is running, or when
     * the form has moved to another scope or closed before the result arrived.
     */
    submit: (request: OperationRequest) => Promise<OperationResult<T> | null>;
    /** Sends the original request again, ignoring edits made since. */
    retry: () => Promise<OperationResult<T> | null>;
    /**
     * Gives up the operation that this form shows, after the user has checked
     * its result. An operation that the form has not shown yet is shown instead.
     */
    startNew: () => void;
}

function isSameMarker(
    left: PendingMarker | null | undefined,
    right: PendingMarker,
): boolean {
    return (
        left?.operationToken === right.operationToken &&
        left.stage === right.stage
    );
}

/**
 * Gives one user operation one idempotency key and one account from its first
 * submission until its outcome is known. The key and the exact body live in
 * memory only. The tab-wide marker decides which operation holds the scope: it
 * is taken before any other work, and only its owner may change it.
 */
export function useLogicalOperation<T>({
    userId,
    scope,
    send,
    parseSuccess,
    failureMessage,
}: UseLogicalOperationOptions<T>): UseLogicalOperationReturn<T> {
    // Including the user keeps one account from resuming another's operation.
    const id = `${userId}:${scope}`;
    const operations = useRef(new Map<string, PendingOperation>());
    const running = useRef(new Set<string>());
    /** The foreign operation shown to the user, until they dismiss it. */
    const shownMarkers = useRef(new Map<string, PendingMarker | null>());
    /** Null while unmounted. */
    const activeId = useRef<string | null>(null);
    const [unresolvedById, setUnresolvedById] = useState<
        Readonly<Record<string, UnresolvedOperation | null>>
    >({});

    useEffect(() => {
        activeId.current = id;
        return () => {
            activeId.current = null;
        };
    }, [id]);

    const show = useCallback(
        (value: UnresolvedOperation | null): void =>
            setUnresolvedById((current) => ({ ...current, [id]: value })),
        [id],
    );

    const showOther = useCallback((): UnresolvedOperation => {
        const marker = readPendingMarker(id);
        shownMarkers.current.set(id, marker);
        const unresolved = {
            phase:
                marker?.stage === "preparing"
                    ? "preparation_unverified"
                    : "unverified",
            detail: null,
        } as const;
        show(unresolved);
        return unresolved;
    }, [id, show]);

    const run = useCallback(
        async (
            operation: PendingOperation,
            body: FormData,
        ): Promise<OperationResult<T>> => {
            const { key, token } = operation;
            if (!renewPendingMarkerIfOwned(id, token, "sending")) {
                return showOther();
            }
            let result: OperationResult<T>;
            try {
                const response = await send(
                    operation.url,
                    { method: "POST", body },
                    {
                        key,
                        userId: operation.userId,
                        isCurrent: () => ownsPendingMarker(id, token),
                        onUnknownAttempt: () => {
                            operation.uncertain = true;
                        },
                    },
                );
                result = await readOperationResult(
                    response,
                    parseSuccess,
                    operation.uncertain,
                    failureMessage,
                );
            } catch (error) {
                // No response is never proof that the server stored nothing.
                console.error("Request outcome is unknown:", error);
                result = { phase: "unknown", detail: null };
            }

            if (result.phase === "completed" || result.phase === "failed") {
                operations.current.delete(id);
                clearPendingMarkerIfOwned(id, token);
                show(null);
            } else {
                operation.uncertain = true;
                show({ phase: result.phase, detail: result.detail });
            }
            return result;
        },
        [id, send, parseSuccess, failureMessage, show, showOther],
    );

    const exclusively = useCallback(
        async (
            action: () => Promise<OperationResult<T> | null>,
        ): Promise<OperationResult<T> | null> => {
            const active = running.current;
            if (active.has(id)) return null;
            active.add(id);
            try {
                const result = await action();
                // The form now shows something else, which this must not change.
                return activeId.current === id ? result : null;
            } catch (error) {
                if (activeId.current === id) throw error;
                console.error("Preparation failed after its form closed:", error);
                return null;
            } finally {
                active.delete(id);
            }
        },
        [id],
    );

    const prepare = useCallback(
        async (
            operation: PendingOperation,
            { content, prepareBody, preparationMayHaveStored }: OperationRequest,
        ): Promise<FormData | null> => {
            if (!prepareBody) return content;
            const isCurrent = (): boolean =>
                ownsPendingMarker(id, operation.token);
            try {
                const body = await prepareBody(isCurrent);
                if (isCurrent()) return body;
                operations.current.delete(id);
                return null;
            } catch (error) {
                // The main request was not sent. The operation stays only to warn
                // about what preparation may have stored.
                if (!isCurrent() || preparationMayHaveStored?.() === false) {
                    operations.current.delete(id);
                    clearPendingMarkerIfOwned(id, operation.token);
                }
                throw error;
            }
        },
        [id],
    );

    const submit = useCallback(
        (request: OperationRequest) =>
            exclusively(async () => {
                if (!isCanonicalId(userId)) {
                    return {
                        phase: "failed",
                        message: "คุณต้องเข้าสู่ระบบก่อน",
                        code: null,
                    };
                }
                // Only startNew lifts a warning, even if its marker is gone.
                if (shownMarkers.current.has(id)) return showOther();

                const pending = operations.current.get(id);
                if (pending?.body) {
                    const isUnchanged =
                        pending.url === request.url &&
                        (await isSameFormData(pending.content, request.content));
                    if (isUnchanged) return run(pending, pending.body);
                    const conflict = {
                        phase: "payload_conflict",
                        detail: null,
                    } as const;
                    show(conflict);
                    return conflict;
                }

                // Nothing was sent for an operation whose preparation failed, so
                // it may continue with edited content.
                const operation: PendingOperation = {
                    key: pending?.key ?? createUploadIdempotencyKey(),
                    userId,
                    token: pending?.token ?? crypto.randomUUID(),
                    url: request.url,
                    content: request.content,
                    body: null,
                    uncertain: false,
                };
                const stage = request.prepareBody ? "preparing" : "sending";
                // No await may come before this line on the path to it.
                const holdScope = pending
                    ? renewPendingMarkerIfOwned
                    : reservePendingMarker;
                if (!holdScope(id, operation.token, stage)) return showOther();
                operations.current.set(id, operation);
                const body = await prepare(operation, request);
                if (!body) return showOther();
                operation.body = body;
                return run(operation, body);
            }),
        [exclusively, id, userId, prepare, run, show, showOther],
    );

    const retry = useCallback(
        () =>
            exclusively(async () => {
                if (shownMarkers.current.has(id)) return showOther();
                const pending = operations.current.get(id);
                return pending?.body ? run(pending, pending.body) : null;
            }),
        [exclusively, id, run, showOther],
    );

    const isBusy = useCallback(
        () => activeId.current !== null && running.current.has(activeId.current),
        [],
    );

    const startNew = useCallback((): void => {
        if (running.current.has(id)) return;
        const marker = readPendingMarker(id);
        const ownToken = operations.current.get(id)?.token;
        const shown = shownMarkers.current.get(id);
        if (
            marker &&
            marker.operationToken !== ownToken &&
            !isSameMarker(shown, marker)
        ) {
            showOther();
            return;
        }
        // Also when they have expired, or their owner could still continue.
        for (const token of [ownToken, shown?.operationToken]) {
            if (token) clearPendingMarkerIfOwned(id, token);
        }
        operations.current.delete(id);
        shownMarkers.current.delete(id);
        show(null);
    }, [id, show, showOther]);

    return {
        unresolved: unresolvedById[id] ?? null,
        isBusy,
        submit,
        retry,
        startNew,
    };
}
