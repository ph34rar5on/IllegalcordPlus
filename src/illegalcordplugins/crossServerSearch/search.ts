/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface SearchMessage {
    id: string;
    channel_id: string;
    content: string;
    timestamp: string;
    author: { id: string; };
    attachments: { filename: string; }[];
    hit?: boolean;
}

export function prepareRefresh(session: SearchSession, beforeId: string) {
    for (const source of session.sources) {
        source.error = undefined;
        if (!source.searched) source.beforeId = beforeId;
        if (!source.checkedThrough || source.refresh || BigInt(beforeId) <= BigInt(source.checkedThrough)) continue;
        source.refresh = {
            afterId: (BigInt(source.checkedThrough) - 1n).toString(),
            beforeId,
            offset: 0,
            limited: false
        };
    }
}

export interface SearchResult extends SearchMessage {
    guildId: string;
}

export interface SearchSource {
    guildId: string;
    offset: number;
    searched: boolean;
    exhausted: boolean;
    limited: boolean;
    error?: string;
    beforeId?: string;
    checkedThrough?: string;
    refresh?: {
        afterId: string;
        beforeId: string;
        offset: number;
        limited: boolean;
    };
}

export interface SearchSession {
    userId: string;
    content: string;
    sources: SearchSource[];
    results: Map<string, SearchResult>;
}

export interface SearchResponse {
    status: number;
    body: {
        messages?: SearchMessage[][];
        total_results?: number;
        retry_after?: number;
    };
}

export interface SearchDependencies {
    get(guildId: string, query: Record<string, string | number | boolean>): Promise<SearchResponse>;
    wait(ms: number, signal: AbortSignal): Promise<void>;
}

export function createSession(userId: string, content: string, guildIds: string[], beforeId?: string): SearchSession {
    return {
        userId,
        content,
        sources: guildIds.map(guildId => ({ guildId, offset: 0, searched: false, exhausted: false, limited: false, beforeId })),
        results: new Map()
    };
}

function requestError(error: unknown): { status: number; body: { retry_after?: number; }; } {
    if (typeof error !== "object" || error === null) return { status: 0, body: {} };
    const status = "status" in error && typeof error.status === "number" ? error.status : 0;
    const body = "body" in error ? error.body : undefined;
    const retryAfter = typeof body === "object" && body !== null && "retry_after" in body && typeof body.retry_after === "number"
        ? body.retry_after : undefined;
    return { status, body: { retry_after: retryAfter } };
}

export async function searchRound(
    session: SearchSession,
    dependencies: SearchDependencies,
    signal: AbortSignal,
    onProgress: (guildId: string) => void
) {
    for (const source of session.sources) {
        if (signal.aborted) return;
        if (source.error || (source.refresh ? source.refresh.limited : source.exhausted || source.limited)) continue;
        const { refresh } = source;
        onProgress(source.guildId);
        let delay = 1500;
        for (let attempt = 0; attempt < 4; attempt++) {
            await dependencies.wait(delay, signal);
            if (signal.aborted) return;
            let response: SearchResponse;
            try {
                response = await dependencies.get(source.guildId, {
                    author_id: session.userId,
                    ...(session.content ? { content: session.content } : {}),
                    sort_by: "timestamp",
                    sort_order: "desc",
                    include_nsfw: true,
                    ...(refresh ? { min_id: refresh.afterId, max_id: refresh.beforeId }
                        : source.beforeId ? { max_id: source.beforeId } : {}),
                    offset: refresh?.offset ?? source.offset,
                    limit: 25
                });
            } catch (error) {
                if (signal.aborted) return;
                const failure = requestError(error);
                if (failure.status === 403) {
                    for (const [id, message] of session.results) {
                        if (message.guildId === source.guildId) session.results.delete(id);
                    }
                    source.offset = 0;
                    source.searched = source.exhausted = source.limited = false;
                    source.checkedThrough = undefined;
                    source.refresh = undefined;
                }
                if (failure.status === 429 && attempt < 3) {
                    delay = Math.max(1500, (failure.body.retry_after ?? 5) * 1000);
                    if (Number.isFinite(delay) && delay <= 120_000) continue;
                }
                source.error = failure.status === 403
                    ? "Discord denied access to this server's search."
                    : failure.status === 429 ? "Discord rate limited this search. Try again later."
                        : "The search request failed. Try again.";
                if (failure.status === 429) {
                    onProgress(source.guildId);
                    return;
                }
                break;
            }
            if (signal.aborted) return;
            if (response.status === 202 || response.status === 429) {
                delay = Math.max(1500, (response.body.retry_after ?? 5) * 1000);
                if (attempt < 3 && Number.isFinite(delay) && delay <= 120_000) continue;
                source.error = response.status === 202
                    ? "Discord is still indexing this server. Try again later."
                    : "Discord rate limited this search. Try again later.";
                if (response.status === 429) {
                    onProgress(source.guildId);
                    return;
                }
                break;
            }
            if (response.status !== 200 || !Array.isArray(response.body.messages)) {
                source.error = "Discord returned an unexpected search response.";
                break;
            }
            const groups = response.body.messages;
            for (const message of groups.flat()) {
                if (message.author.id === session.userId && message.hit === true) {
                    session.results.set(message.id, { ...message, guildId: source.guildId });
                }
            }
            const offset = (refresh?.offset ?? source.offset) + 25;
            const exhausted = groups.length === 0 || offset >= (response.body.total_results ?? Infinity);
            if (refresh) {
                refresh.offset = offset;
                refresh.limited = !exhausted && offset > 9975;
                if (exhausted) {
                    source.checkedThrough = refresh.beforeId;
                    source.refresh = undefined;
                }
            } else {
                source.offset = offset;
                source.searched = true;
                source.exhausted = exhausted;
                source.limited = !exhausted && offset > 9975;
                source.checkedThrough ??= source.beforeId;
            }
            break;
        }
        onProgress(source.guildId);
    }
}
