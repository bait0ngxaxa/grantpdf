"use client";

import { useCallback, useRef, useState } from "react";
import { createUploadIdempotencyKey } from "./request";
import {
    isSameFormData,
    readOperationResult,
    type OperationResult,
    type UnresolvedPhase,
} from "./operationOutcome";
import {
    clearPendingMarker,
    hasPendingMarker,
    setPendingMarker,
} from "./pendingOperationMarker";

export interface OperationRequest {
    url: string;
    /** What the user submitted. Compared with the original before a retry. */
    content: FormData;
    /** Builds the body of a new operation. Omitted when content is the body. */
    prepareBody?: () => Promise<FormData>;
}

interface PendingOperation {
    key: string;
    url: string;
    content: FormData;
    body: FormData;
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
        key: string,
        onUnknownAttempt: () => void,
    ) => Promise<Response>;
    parseSuccess: (body: unknown) => T | null;
    failureMessage: string;
}

export interface UseLogicalOperationReturn<T> {
    unresolved: UnresolvedOperation | null;
    /** Reads the synchronous guard, unlike state set during the same event. */
    isBusy: () => boolean;
    /** Returns null when another submission of this operation is running. */
    submit: (request: OperationRequest) => Promise<OperationResult<T> | null>;
    /** Sends the original request again, ignoring edits made since. */
    retry: () => Promise<OperationResult<T> | null>;
    /** Gives up the old operation after the user has checked its result. */
    startNew: () => void;
}

/**
 * Gives one user operation one idempotency key from its first submission until
 * its outcome is known. The key and the exact body live in memory only.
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
    const [unresolvedById, setUnresolvedById] = useState<
        Readonly<Record<string, UnresolvedOperation | null>>
    >({});

    const show = useCallback(
        (value: UnresolvedOperation | null): void =>
            setUnresolvedById((current) => ({ ...current, [id]: value })),
        [id],
    );

    const run = useCallback(
        async (operation: PendingOperation): Promise<OperationResult<T>> => {
            setPendingMarker(id);
            let result: OperationResult<T>;
            try {
                const response = await send(
                    operation.url,
                    { method: "POST", body: operation.body },
                    operation.key,
                    () => {
                        operation.uncertain = true;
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
                clearPendingMarker(id);
                show(null);
            } else {
                operation.uncertain = true;
                show({ phase: result.phase, detail: result.detail });
            }
            return result;
        },
        [id, send, parseSuccess, failureMessage, show],
    );

    const exclusively = useCallback(
        async (
            action: () => Promise<OperationResult<T> | null>,
        ): Promise<OperationResult<T> | null> => {
            const active = running.current;
            if (active.has(id)) return null;
            active.add(id);
            try {
                return await action();
            } finally {
                active.delete(id);
            }
        },
        [id],
    );

    const submit = useCallback(
        (request: OperationRequest) =>
            exclusively(async () => {
                const pending = operations.current.get(id);
                if (pending) {
                    const isUnchanged =
                        pending.url === request.url &&
                        (await isSameFormData(pending.content, request.content));
                    if (isUnchanged) return run(pending);
                    const conflict = {
                        phase: "payload_conflict",
                        detail: null,
                    } as const;
                    show(conflict);
                    return conflict;
                }
                if (hasPendingMarker(id)) {
                    const unverified = {
                        phase: "unverified",
                        detail: null,
                    } as const;
                    show(unverified);
                    return unverified;
                }

                const body = request.prepareBody
                    ? await request.prepareBody()
                    : request.content;
                const operation: PendingOperation = {
                    key: createUploadIdempotencyKey(),
                    url: request.url,
                    content: request.content,
                    body,
                    uncertain: false,
                };
                operations.current.set(id, operation);
                return run(operation);
            }),
        [exclusively, id, run, show],
    );

    const retry = useCallback(
        () =>
            exclusively(async () => {
                const pending = operations.current.get(id);
                return pending ? run(pending) : null;
            }),
        [exclusively, id, run],
    );

    const isBusy = useCallback(() => running.current.has(id), [id]);

    const startNew = useCallback((): void => {
        if (running.current.has(id)) return;
        operations.current.delete(id);
        clearPendingMarker(id);
        show(null);
    }, [id, show]);

    return {
        unresolved: unresolvedById[id] ?? null,
        isBusy,
        submit,
        retry,
        startNew,
    };
}
