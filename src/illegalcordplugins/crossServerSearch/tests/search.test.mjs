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

const { code } = transformSync(readFileSync(new URL("../search.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" });
const module = { exports: {} };
compileFunction(code, ["module", "exports"])(module, module.exports);
const { createSession, prepareRefresh, searchRound } = module.exports;

function message(id, overrides = {}) {
    return { id, channel_id: "channel", content: "hello", timestamp: "2026-12-01T00:00:00Z", author: { id: "user" }, attachments: [], hit: true, ...overrides };
}

function page(messages = [], total = messages.length) {
    return { status: 200, body: { messages: messages.map(item => [item]), total_results: total } };
}

function fixture(guilds = ["a", "b"]) {
    const f = {
        session: createSession("user", "", guilds),
        controller: new AbortController(),
        calls: [],
        waits: [],
        progress: [],
        respond: () => page(),
        onWait() {}
    };
    f.run = () => searchRound(f.session, {
        async get(guildId, query) {
            f.calls.push({ guildId, query });
            return f.respond(guildId, query);
        },
        async wait(ms, signal) {
            assert.equal(signal, f.controller.signal);
            f.waits.push(ms);
            f.onWait();
        }
    }, f.controller.signal, guildId => f.progress.push(guildId));
    return f;
}

test("Searches one page per server sequentially with a delay and the requested filters", async () => {
    const f = fixture();
    f.session.content = "hello";
    let active = 0;
    f.respond = async guildId => {
        assert.equal(++active, 1);
        await Promise.resolve();
        active--;
        return page([message(guildId)], 100);
    };
    await f.run();
    assert.deepEqual(f.calls.map(call => call.guildId), ["a", "b"]);
    assert.deepEqual(f.waits, [1500, 1500]);
    assert.deepEqual(f.calls[0].query, {
        author_id: "user", content: "hello", sort_by: "timestamp", sort_order: "desc", include_nsfw: true, offset: 0, limit: 25
    });
    assert.equal(f.session.results.size, 2);
    assert.equal(f.session.results.get("a").guildId, "a");
    assert.ok(f.session.sources.every(source => source.searched && !source.exhausted));
});

test("Access denial removes the server's retained results and resets its pagination", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000");
    f.respond = () => page([message("900")]);
    await f.run();
    prepareRefresh(f.session, "2000");
    f.respond = () => { throw { status: 403 }; };
    await f.run();
    assert.equal(f.session.results.size, 0);
    assert.equal(f.session.sources[0].checkedThrough, undefined);
    assert.equal(f.session.sources[0].offset, 0);
    assert.equal(f.session.sources[0].searched, false);
    assert.match(f.session.sources[0].error, /denied access/);
    prepareRefresh(f.session, "3000");
    f.respond = () => page([message("2500")]);
    await f.run();
    assert.equal("min_id" in f.calls[2].query, false);
    assert.equal(f.calls[2].query.max_id, "3000");
});

test("Excludes other authors and same-author context messages, and deduplicates hits", async () => {
    const f = fixture(["a"]);
    f.respond = () => ({
        status: 200,
        body: { messages: [[
            message("hit"), message("other", { author: { id: "other" } }),
            message("context", { hit: false }), message("unmarked", { hit: undefined })
        ], [message("hit")]], total_results: 2 }
    });
    await f.run();
    assert.deepEqual([...f.session.results.keys()], ["hit"]);
    assert.equal(f.session.sources[0].offset, 25);
    assert.equal(f.session.sources[0].exhausted, true);
});

test("Load more tracks each server independently and skips exhausted servers", async () => {
    const f = fixture();
    f.respond = (guildId, query) => page([message(`${guildId}${query.offset}`)], guildId === "a" ? 26 : 1);
    await f.run();
    await f.run();
    assert.deepEqual(f.calls.map(call => [call.guildId, call.query.offset]), [["a", 0], ["b", 0], ["a", 25]]);
    assert.equal(f.session.results.size, 3);
    assert.ok(f.session.sources.every(source => source.exhausted));
    assert.equal("content" in f.calls[0].query, false);
});

test("Stops at empty pages even when Discord reports more results", async () => {
    const f = fixture(["a"]);
    f.respond = () => page([], 100);
    await f.run();
    await f.run();
    assert.equal(f.calls.length, 1);
    assert.equal(f.session.sources[0].exhausted, true);
});

test("Bounds indexing retries, reports the failure, and continues other servers", async () => {
    const f = fixture();
    f.respond = guildId => guildId === "a" ? { status: 202, body: { retry_after: 2 } } : page([message("b")]);
    await f.run();
    assert.deepEqual(f.calls.map(call => call.guildId), ["a", "a", "a", "a", "b"]);
    assert.deepEqual(f.waits, [1500, 2000, 2000, 2000, 1500]);
    assert.match(f.session.sources[0].error, /indexing/);
    assert.equal(f.session.sources[1].exhausted, true);
});

test("Retries rejected and returned rate limits after Discord's retry interval", async () => {
    for (const reject of [false, true]) {
        const f = fixture(["a"]);
        f.respond = () => {
            if (f.calls.length === 1) {
                const response = { status: 429, body: { retry_after: 3 } };
                if (reject) throw response;
                return response;
            }
            return page([message("hit")]);
        };
        await f.run();
        assert.deepEqual(f.waits, [1500, 3000]);
        assert.equal(f.session.results.size, 1);
    }
});

test("Persistent or excessively long rate limits stop the entire pass", async () => {
    for (const retryAfter of [1, 300, NaN]) {
        const f = fixture();
        f.respond = () => { throw { status: 429, body: { retry_after: retryAfter } }; };
        await f.run();
        assert.equal(f.calls.length, retryAfter === 1 ? 4 : 1);
        assert.ok(f.calls.every(call => call.guildId === "a"));
        assert.match(f.session.sources[0].error, /rate limited/);
        assert.equal(f.session.sources[1].searched, false);
    }
});

test("Permission, network, and malformed response failures remain visible without losing other results", async () => {
    for (const failure of [{ status: 403 }, new Error("offline"), null, "offline", { status: 500 }]) {
        const f = fixture();
        f.respond = guildId => {
            if (guildId === "a") throw failure;
            return page([message("b")]);
        };
        await f.run();
        assert.ok(f.session.sources[0].error);
        assert.equal(f.session.results.size, 1);
        assert.equal(f.session.sources[0].offset, 0);
    }
    const f = fixture(["a"]);
    f.respond = () => ({ status: 200, body: {} });
    await f.run();
    assert.match(f.session.sources[0].error, /unexpected/);
});

test("Failed servers can be retried at the same offset without duplicate results", async () => {
    const f = fixture(["a"]);
    f.respond = () => { throw { status: 403 }; };
    await f.run();
    await f.run();
    assert.equal(f.calls.length, 1);
    f.session.sources[0].error = undefined;
    f.respond = () => page([message("hit")]);
    await f.run();
    assert.equal(f.calls[1].query.offset, 0);
    assert.equal(f.session.sources[0].error, undefined);
    assert.equal(f.session.results.size, 1);
});

test("Cancellation during a wait prevents all subsequent requests", async () => {
    const f = fixture();
    f.onWait = () => f.controller.abort();
    await f.run();
    assert.equal(f.calls.length, 0);
    assert.equal(f.session.results.size, 0);
});

test("Cancellation during an in-flight request discards late results and leaves pagination unchanged", async () => {
    const f = fixture();
    f.respond = () => {
        f.controller.abort();
        return page([message("late")]);
    };
    await f.run();
    assert.equal(f.calls.length, 1);
    assert.equal(f.session.results.size, 0);
    assert.equal(f.session.sources[0].offset, 0);
    assert.equal(f.session.sources[0].searched, false);
    assert.deepEqual(f.progress, ["a"]);
});

test("A cancelled search resumes from the unconsumed page", async () => {
    const f = fixture();
    f.respond = guildId => {
        if (guildId === "b") f.controller.abort();
        return page([message(guildId)]);
    };
    await f.run();
    assert.deepEqual([...f.session.results.keys()], ["a"]);
    f.controller = new AbortController();
    f.respond = guildId => page([message(guildId)]);
    await f.run();
    assert.deepEqual(f.calls.map(call => [call.guildId, call.query.offset]), [["a", 0], ["b", 0], ["b", 0]]);
    assert.equal(f.session.results.size, 2);
});

test("Flags the pagination limit without sending unsupported offsets", async () => {
    const f = fixture(["a"]);
    f.session.sources[0].offset = 9975;
    f.respond = () => page(Array.from({ length: 25 }, (_, index) => message(String(index))), 12000);
    await f.run();
    await f.run();
    assert.equal(f.calls.length, 1);
    assert.equal(f.session.sources[0].offset, 10000);
    assert.equal(f.session.sources[0].limited, true);
    assert.equal(f.session.sources[0].exhausted, false);
});

test("Empty server lists and already cancelled searches do not issue requests", async () => {
    const f = fixture([]);
    await f.run();
    assert.equal(f.calls.length, 0);
    const cancelled = fixture();
    cancelled.controller.abort();
    await cancelled.run();
    assert.equal(cancelled.waits.length, 0);
    assert.equal(cancelled.calls.length, 0);
});

test("Historical pagination remains anchored while newer messages arrive", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000");
    f.respond = () => page([message("900")], 75);
    await f.run();
    prepareRefresh(f.session, "2000");
    f.respond = () => page([message("1500")], 1);
    await f.run();
    assert.deepEqual(f.calls[1].query, {
        author_id: "user", sort_by: "timestamp", sort_order: "desc", include_nsfw: true,
        min_id: "999", max_id: "2000", offset: 0, limit: 25
    });
    assert.equal(f.session.sources[0].offset, 25);
    assert.equal(f.session.sources[0].checkedThrough, "2000");
    f.respond = () => page([message("800")], 75);
    await f.run();
    assert.equal(f.calls[2].query.max_id, "1000");
    assert.equal("min_id" in f.calls[2].query, false);
    assert.equal(f.calls[2].query.offset, 25);
    assert.equal(f.session.results.size, 3);
});

test("Refresh covers messages at the exact previous cutoff without losing snowflake precision", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000000000000000001");
    await f.run();
    prepareRefresh(f.session, "1000000000000000002");
    f.respond = () => page([message("1000000000000000001")]);
    await f.run();
    assert.equal(f.calls[1].query.min_id, "1000000000000000000");
    assert.equal(f.calls[1].query.max_id, "1000000000000000002");
    assert.equal(f.session.results.size, 1);
    assert.equal(f.session.sources[0].exhausted, true);
});

test("Multi-page refreshes preserve the old watermark until all update pages are consumed", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000");
    await f.run();
    prepareRefresh(f.session, "2000");
    f.respond = (_, query) => page([message(query.offset === 0 ? "1800" : "1500")], 26);
    await f.run();
    assert.equal(f.session.sources[0].checkedThrough, "1000");
    assert.equal(f.session.sources[0].refresh.offset, 25);
    prepareRefresh(f.session, "3000");
    await f.run();
    assert.equal(f.calls[2].query.min_id, "999");
    assert.equal(f.calls[2].query.max_id, "2000");
    assert.equal(f.calls[2].query.offset, 25);
    assert.equal(f.session.sources[0].refresh, undefined);
    assert.equal(f.session.sources[0].checkedThrough, "2000");
    prepareRefresh(f.session, "3000");
    assert.equal(f.session.sources[0].refresh.afterId, "1999");
    assert.equal(f.session.sources[0].refresh.beforeId, "3000");
});

test("Previously empty servers are checked for new messages without reloading old history", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000");
    await f.run();
    assert.equal(f.session.sources[0].checkedThrough, "1000");
    prepareRefresh(f.session, "2000");
    f.respond = () => page([message("1500")]);
    await f.run();
    assert.equal(f.calls[1].query.min_id, "999");
    assert.equal(f.session.results.size, 1);
    assert.equal(f.session.sources[0].checkedThrough, "2000");
});

test("Cancelled and failed refreshes retain the same update window and watermark", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000");
    await f.run();
    prepareRefresh(f.session, "2000");
    f.respond = () => { f.controller.abort(); return page([message("1500")]); };
    await f.run();
    assert.equal(f.session.sources[0].refresh.offset, 0);
    assert.equal(f.session.sources[0].checkedThrough, "1000");
    assert.equal(f.session.results.size, 0);
    f.controller = new AbortController();
    f.respond = () => { throw new Error("offline"); };
    await f.run();
    prepareRefresh(f.session, "3000");
    assert.equal(f.session.sources[0].refresh.beforeId, "2000");
    f.respond = () => page([message("1500")]);
    await f.run();
    assert.equal(f.session.sources[0].checkedThrough, "2000");
    assert.equal(f.session.results.size, 1);
});

test("A pagination-limited refresh cannot advance its watermark and silently skip newer messages", async () => {
    const f = fixture(["a"]);
    f.session = createSession("user", "", ["a"], "1000");
    await f.run();
    prepareRefresh(f.session, "2000");
    f.session.sources[0].refresh.offset = 9975;
    f.respond = () => page([message("1500")], 12000);
    await f.run();
    const count = f.calls.length;
    prepareRefresh(f.session, "3000");
    await f.run();
    assert.equal(f.calls.length, count);
    assert.equal(f.session.sources[0].checkedThrough, "1000");
    assert.equal(f.session.sources[0].refresh.limited, true);
});

test("Refresh ignores non-increasing cutoffs and searches unseen servers normally", async () => {
    const f = fixture();
    f.session = createSession("user", "", ["a", "b"], "1000");
    f.onWait = () => { if (f.calls.length === 1) f.controller.abort(); };
    await f.run();
    assert.equal(f.session.sources[1].checkedThrough, undefined);
    prepareRefresh(f.session, "1000");
    assert.equal(f.session.sources[0].refresh, undefined);
    prepareRefresh(f.session, "900");
    assert.equal(f.session.sources[0].refresh, undefined);
    prepareRefresh(f.session, "2000");
    f.controller = new AbortController();
    f.onWait = () => {};
    await f.run();
    assert.equal(f.calls[1].query.min_id, "999");
    assert.equal("min_id" in f.calls[2].query, false);
    assert.equal(f.calls[2].query.max_id, "2000");
});
