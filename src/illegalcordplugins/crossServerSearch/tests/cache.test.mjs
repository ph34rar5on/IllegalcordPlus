/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";

import { transformSync } from "esbuild";

function load(file) {
    const module = { exports: {} };
    const { code } = transformSync(readFileSync(new URL(file, import.meta.url), "utf8"), { loader: "ts", format: "cjs" });
    compileFunction(code, ["module", "exports"])(module, module.exports);
    return module.exports;
}

const { createSession, prepareRefresh } = load("../search.ts");

test("Keys isolate accounts, users, and text while trimming surrounding whitespace", () => {
    const cache = load("../cache.ts");
    cache.saveSession("account", createSession("user", "hello", ["a"], "1000"), 0);
    assert.ok(cache.restoreSession("account", " user ", " hello ", 1));
    assert.equal(cache.restoreSession("other", "user", "hello", 1), undefined);
    assert.equal(cache.restoreSession("account", "other", "hello", 1), undefined);
    assert.equal(cache.restoreSession("account", "user", "Hello", 1), undefined);
});

test("Snapshots isolate mutable source state, refresh pagination, and result maps", () => {
    const cache = load("../cache.ts");
    const session = createSession("user", "", ["a"], "1000");
    session.sources[0].checkedThrough = "1000";
    prepareRefresh(session, "2000");
    session.results.set("message", { id: "message" });
    cache.saveSession("account", session, 0);
    session.sources[0].refresh.offset = 25;
    session.results.clear();
    const restored = cache.restoreSession("account", "user", "", 1);
    assert.equal(restored.sources[0].refresh.offset, 0);
    assert.equal(restored.results.size, 1);
    restored.sources[0].refresh.offset = 50;
    restored.sources[0].error = "failed";
    restored.results.clear();
    const again = cache.restoreSession("account", "user", "", 2);
    assert.equal(again.sources[0].refresh.offset, 0);
    assert.equal(again.sources[0].error, undefined);
    assert.equal(again.results.size, 1);
});

test("Entries expire after ten minutes and reads do not extend expiry", () => {
    const cache = load("../cache.ts");
    cache.saveSession("account", createSession("user", "", []), 0);
    assert.ok(cache.restoreSession("account", "user", "", 599_999));
    assert.equal(cache.restoreSession("account", "user", "", 600_000), undefined);
});

test("Five-entry cache evicts the least recently used query", () => {
    const cache = load("../cache.ts");
    for (let index = 0; index < 5; index++) cache.saveSession("account", createSession(String(index), "", []), index);
    cache.restoreSession("account", "0", "", 10);
    cache.saveSession("account", createSession("5", "", []), 11);
    assert.equal(cache.restoreSession("account", "1", "", 12), undefined);
    assert.ok(cache.restoreSession("account", "0", "", 12));
    assert.ok(cache.restoreSession("account", "5", "", 12));
});

test("Oversized queries invalidate older smaller snapshots rather than truncating pagination", () => {
    const cache = load("../cache.ts");
    const session = createSession("user", "", []);
    session.results = new Map(Array.from({ length: 1000 }, (_, index) => [String(index), { id: String(index) }]));
    cache.saveSession("account", session, 0);
    assert.equal(cache.restoreSession("account", "user", "", 1).results.size, 1000);
    session.results.set("extra", { id: "extra" });
    cache.saveSession("account", session, 2);
    assert.equal(cache.restoreSession("account", "user", "", 3), undefined);
});

test("Forgetting one query preserves others while clearing removes all queries", () => {
    const cache = load("../cache.ts");
    cache.saveSession("account", createSession("one", "", []), 0);
    cache.saveSession("account", createSession("two", "", []), 0);
    cache.forgetSession("account", "one", "");
    assert.equal(cache.restoreSession("account", "one", "", 1), undefined);
    assert.ok(cache.restoreSession("account", "two", "", 1));
    cache.clearCache();
    assert.equal(cache.restoreSession("account", "two", "", 1), undefined);
});
