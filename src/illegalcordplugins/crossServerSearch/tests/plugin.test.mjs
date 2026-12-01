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

const engineModule = { exports: {} };
const engineCode = transformSync(readFileSync(new URL("../search.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" }).code;
compileFunction(engineCode, ["module", "exports"])(engineModule, engineModule.exports);
const cacheCode = transformSync(readFileSync(new URL("../cache.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" }).code;
const pluginCode = transformSync(readFileSync(new URL("../index.tsx", import.meta.url), "utf8"), {
    loader: "tsx", format: "cjs", jsxFactory: "h", jsxFragment: "Fragment"
}).code;
const userId = "123456789012345678";
const flush = () => new Promise(resolve => setImmediate(resolve));

function h(type, props, ...children) {
    return { type, props: { ...props, children } };
}

function descendants(node) {
    if (Array.isArray(node)) return node.flatMap(descendants);
    if (!node || typeof node !== "object") return [];
    return [node, ...descendants(node.props.children)];
}

function fixture() {
    const f = { requests: [], closed: [], cleanups: [], sleeps: [], guildIds: ["a", "b"], accountId: "account", cutoff: 1000, canRead: true, onSleep() {}, respond: () => ({ status: 200, body: { messages: [], total_results: 0 } }) };
    let cursor = 0;
    const slots = [];
    let effects = [];
    const cacheModule = { exports: {} };
    compileFunction(cacheCode, ["module", "exports"])(cacheModule, cacheModule.exports);
    f.cache = cacheModule.exports;
    const common = {
        GuildStore: { getGuildIds: () => f.guildIds, getGuild: id => ({ name: id }) },
        UserStore: { getCurrentUser: () => ({ id: f.accountId }) },
        ChannelStore: { getChannel: id => ({ id }) },
        PermissionStore: { can: () => f.canRead },
        PermissionsBits: { VIEW_CHANNEL: 1n, READ_MESSAGE_HISTORY: 2n },
        SnowflakeUtils: { fromTimestamp: () => String(f.cutoff) },
        Menu: { MenuItem: "MenuItem" },
        Modal: "Modal",
        TextInput: "TextInput",
        ScrollerThin: "ScrollerThin",
        Constants: { Endpoints: { SEARCH_GUILD: id => `search:${id}` } },
        RestAPI: { async get(request) { f.requests.push(request); return f.respond(request); } },
        closeModal: key => {
            f.closed.push(key);
            f.options?.onCloseCallback();
            f.cleanups.forEach(cleanup => cleanup?.());
            f.cleanups = [];
            slots.length = 0;
        },
        openModal: (render, options) => { f.renderModal = render; f.options = options; },
        useRef(value) {
            const index = cursor++;
            slots[index] ??= { current: value };
            return slots[index];
        },
        useState(value) {
            const index = cursor++;
            if (!(index in slots)) slots[index] = value;
            return [slots[index], next => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
        },
        useEffect(callback, deps) {
            const index = cursor++;
            if (!(index in slots) || deps.some((value, i) => value !== slots[index][i])) {
                slots[index] = deps;
                effects.push(() => f.cleanups.push(callback()));
            }
        }
    };
    const dependencies = {
        "./style.css": {},
        "./search": engineModule.exports,
        "./cache": f.cache,
        "@api/Commands": { ApplicationCommandOptionType: { USER: 6 }, findOption: (args, name, fallback) => args[name] ?? fallback },
        "@components/Button": { Button: "Button" },
        "@components/ErrorBoundary": { wrap: component => component },
        "@utils/constants": { Devs: { clrxxo: { id: 1n } } },
        "@utils/misc": { async sleep(ms) { f.sleeps.push(ms); f.onSleep(); } },
        "@utils/types": plugin => plugin,
        "@webpack/common": common
    };
    const module = { exports: {} };
    compileFunction(pluginCode, ["require", "module", "exports", "h", "Fragment"])(name => {
        assert.ok(Object.hasOwn(dependencies, name), name);
        return dependencies[name];
    }, module, module.exports, h, "Fragment");
    f.plugin = module.exports.default;
    f.render = () => {
        cursor = 0;
        const element = f.renderModal({ transitionState: 1, onClose: () => common.closeModal(f.options.modalKey) });
        const tree = element.type(element.props);
        const pending = effects;
        effects = [];
        pending.forEach(effect => effect());
        return tree;
    };
    f.button = label => descendants(f.render()).find(node => node.type === "Button" && node.props.children.includes(label));
    f.close = () => common.closeModal(f.options.modalKey);
    return f;
}

test("User context menu, command, and toolbox open the modal without starting a background search", () => {
    const f = fixture();
    const children = [];
    f.plugin.contextMenus["user-context"](children, { user: { id: userId } });
    assert.equal(children.length, 1);
    children[0].props.action();
    assert.equal(f.requests.length, 0);
    assert.equal(descendants(f.render()).find(node => node.props["aria-label"] === "User ID").props.value, userId);
    f.plugin.commands[0].execute({ user: userId });
    assert.equal(f.plugin.commands[0].name, "cross-server-search");
    assert.equal(f.options.modalKey, "vc-cross-server-search");
    f.plugin.toolboxActions["Search messages across servers"]();
    assert.equal(f.requests.length, 0);
});

test("Rejects invalid IDs and uses sequential REST requests without hidden retries", async () => {
    const f = fixture();
    f.plugin.commands[0].execute({});
    assert.equal(f.button("Search all servers").props.disabled, true);
    descendants(f.render()).find(node => node.props["aria-label"] === "User ID").props.onChange(userId);
    assert.equal(f.button("Search all servers").props.disabled, false);
    f.button("Search all servers").props.onClick();
    await flush();
    assert.deepEqual(f.requests.map(request => request.url), ["search:a", "search:b"]);
    assert.ok(f.requests.every(request => request.retries === 0 && request.query.author_id === userId));
    assert.equal(f.button("Search all servers").props.disabled, false);
});

test("Modal close and plugin disable stop active searches before a request is sent", async () => {
    for (const disable of [false, true]) {
        const f = fixture();
        f.plugin.commands[0].execute({ user: userId });
        f.onSleep = () => disable ? f.plugin.stop() : f.options.onCloseCallback();
        f.button("Search all servers").props.onClick();
        await flush();
        assert.equal(f.requests.length, 0);
        assert.equal(f.sleeps.length, 1);
        if (disable) assert.deepEqual(f.closed, ["vc-cross-server-search"]);
    }
});

test("The Stop button discards an in-flight response and prevents searching the next server", async () => {
    const f = fixture();
    let resolve;
    f.respond = () => new Promise(done => { resolve = done; });
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    assert.equal(f.requests.length, 1);
    f.button("Stop").props.onClick();
    resolve({ status: 200, body: { messages: [[{
        id: "1", author: { id: userId }, hit: true, channel_id: "channel", content: "late", attachments: [], timestamp: "2026-12-01"
    }]], total_results: 1 } });
    await flush();
    assert.equal(f.requests.length, 1);
    const nodes = descendants(f.render());
    assert.ok(nodes.some(node => node.props.children.some(child => typeof child === "string" && child.includes("0 messages loaded"))));
    assert.ok(f.button("Load more"));
});

test("Combined results are ordered by snowflake without precision loss", async () => {
    const f = fixture();
    const ids = ["999999999999999999", "1000000000000000001", "1000000000000000000"];
    f.guildIds = ["a"];
    f.respond = () => ({ status: 200, body: {
        messages: ids.map(id => [{ id, author: { id: userId }, hit: true, channel_id: "channel", content: id, attachments: [], timestamp: "2026-12-01" }]),
        total_results: 3
    } });
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    assert.deepEqual(descendants(f.render()).filter(node => node.props.message).map(node => node.props.message.id), [ids[1], ids[2], ids[0]]);
});

function response(id = "900", total = 1) {
    return { status: 200, body: { messages: [[{
        id, author: { id: userId }, hit: true, channel_id: "channel", content: id, attachments: [], timestamp: "2026-12-01"
    }]], total_results: total } };
}

function visibleIds(f) {
    f.render();
    return descendants(f.render()).filter(node => node.props.message).map(node => node.props.message.id);
}

test("Reopening the same search instantly restores results without network requests", async () => {
    const f = fixture();
    f.guildIds = ["a"];
    f.respond = () => response();
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    f.close();
    f.plugin.commands[0].execute({ user: userId });
    assert.deepEqual(visibleIds(f), ["900"]);
    assert.equal(f.requests.length, 1);
    assert.ok(f.button("Refresh newer messages"));
});

test("Repeated searches request only newer messages and preserve cached results", async () => {
    const f = fixture();
    f.guildIds = ["a"];
    f.respond = () => response();
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    f.close();
    f.cutoff = 2000;
    f.respond = () => response("1500");
    f.plugin.commands[0].execute({ user: userId });
    f.render();
    f.button("Search all servers").props.onClick();
    assert.deepEqual(visibleIds(f), ["900"]);
    await flush();
    assert.equal(f.requests[1].query.min_id, "999");
    assert.equal(f.requests[1].query.max_id, "2000");
    assert.deepEqual(visibleIds(f), ["1500", "900"]);
});

test("Start fresh bypasses cached pagination and replaces stale results", async () => {
    const f = fixture();
    f.guildIds = ["a"];
    f.respond = () => response();
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    f.cutoff = 2000;
    f.respond = () => response("1500");
    f.button("Start fresh").props.onClick();
    await flush();
    assert.equal("min_id" in f.requests[1].query, false);
    assert.equal(f.requests[1].query.offset, 0);
    assert.deepEqual(visibleIds(f), ["1500"]);
});

test("Restoring removes left servers, adds joined servers, and excludes unreadable channels", async () => {
    const f = fixture();
    f.respond = request => response(request.url === "search:a" ? "900" : "800");
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    f.close();
    f.guildIds = ["b", "c"];
    f.cutoff = 2000;
    f.plugin.commands[0].execute({ user: userId });
    assert.deepEqual(visibleIds(f), ["800"]);
    f.button("Refresh newer messages").props.onClick();
    await flush();
    assert.deepEqual(f.requests.slice(2).map(request => request.url), ["search:b", "search:c"]);
    assert.equal(f.requests[2].query.min_id, "999");
    assert.equal("min_id" in f.requests[3].query, false);
    f.close();
    f.canRead = false;
    f.plugin.commands[0].execute({ user: userId });
    assert.deepEqual(visibleIds(f), []);
});

test("Connection changes, logout, disable, and explicit clearing remove cached queries", async () => {
    for (const action of ["CONNECTION_OPEN", "LOGOUT", "disable", "clear"]) {
        const f = fixture();
        f.guildIds = ["a"];
        f.respond = () => response();
        f.plugin.commands[0].execute({ user: userId });
        f.button("Search all servers").props.onClick();
        await flush();
        assert.ok(f.cache.restoreSession("account", userId, ""));
        if (action === "disable") f.plugin.stop();
        else if (action === "clear") f.button("Clear cache").props.onClick();
        else f.plugin.flux[action]();
        assert.equal(f.cache.restoreSession("account", userId, ""), undefined);
    }
});

test("Cached queries from another signed-in account are never restored", async () => {
    const f = fixture();
    f.respond = () => response();
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    f.close();
    f.accountId = "other";
    f.plugin.commands[0].execute({ user: userId });
    assert.deepEqual(visibleIds(f), []);
    assert.equal(f.requests.length, 2);
});

test("Closing during an incremental update preserves its window without caching late results", async () => {
    const f = fixture();
    f.guildIds = ["a"];
    f.respond = () => response();
    f.plugin.commands[0].execute({ user: userId });
    f.button("Search all servers").props.onClick();
    await flush();
    f.cutoff = 2000;
    let resolve;
    f.respond = () => new Promise(done => { resolve = done; });
    f.button("Refresh newer messages").props.onClick();
    await flush();
    f.close();
    resolve(response("1500"));
    await flush();
    const saved = f.cache.restoreSession("account", userId, "");
    assert.equal(saved.sources[0].refresh.beforeId, "2000");
    assert.equal(saved.sources[0].refresh.offset, 0);
    assert.deepEqual([...saved.results.keys()], ["900"]);
    f.plugin.commands[0].execute({ user: userId });
    assert.deepEqual(visibleIds(f), ["900"]);
});
