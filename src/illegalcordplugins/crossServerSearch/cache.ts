/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { SearchSession } from "./search";

const entries = new Map<string, { session: SearchSession; savedAt: number; }>();
const MAX_AGE = 10 * 60_000;

function key(accountId: string, userId: string, content: string) {
    return JSON.stringify([accountId, userId.trim(), content.trim()]);
}

function clone(session: SearchSession): SearchSession {
    return {
        ...session,
        sources: session.sources.map(source => ({ ...source, refresh: source.refresh ? { ...source.refresh } : undefined })),
        results: new Map(session.results)
    };
}

function prune(now: number) {
    for (const [id, entry] of entries) {
        if (now - entry.savedAt >= MAX_AGE) entries.delete(id);
    }
}

export function saveSession(accountId: string, session: SearchSession, now = Date.now()) {
    prune(now);
    const id = key(accountId, session.userId, session.content);
    entries.delete(id);
    if (session.results.size > 1000) return;
    entries.set(id, { session: clone(session), savedAt: now });
    while (entries.size > 5) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
    }
}

export function restoreSession(accountId: string, userId: string, content: string, now = Date.now()) {
    prune(now);
    const id = key(accountId, userId, content);
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    entries.set(id, entry);
    return clone(entry.session);
}

export function clearCache() {
    entries.clear();
}

export function forgetSession(accountId: string, userId: string, content: string) {
    entries.delete(key(accountId, userId, content));
}
