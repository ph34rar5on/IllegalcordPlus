/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { ApplicationCommandOptionType, findOption } from "@api/Commands";
import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Devs } from "@utils/constants";
import { sleep } from "@utils/misc";
import definePlugin from "@utils/types";
import type { RenderModalProps, User } from "@vencord/discord-types";
import { ChannelStore, closeModal, Constants, GuildStore, Menu, Modal, NavigationRouter, openModal, Parser, PermissionsBits, PermissionStore, RestAPI, ScrollerThin, SnowflakeUtils, TextInput, useEffect, useRef, UserStore, useState } from "@webpack/common";

import { clearCache, forgetSession, restoreSession, saveSession } from "./cache";
import { createSession, prepareRefresh, SearchDependencies, SearchResult, searchRound, SearchSession } from "./search";

const MODAL_KEY = "vc-cross-server-search";
let activeController: AbortController | undefined;

const dependencies: SearchDependencies = {
    get: (guildId, query) => RestAPI.get({ url: Constants.Endpoints.SEARCH_GUILD(guildId), query, retries: 0 }),
    async wait(ms, signal) {
        for (let remaining = ms; remaining > 0 && !signal.aborted; remaining -= 250) {
            await sleep(Math.min(remaining, 250));
        }
    }
};

function restoreSearch(userId: string, content: string, current?: SearchSession) {
    const search = current ?? restoreSession(UserStore.getCurrentUser().id, userId, content);
    if (!search) return;
    const guildIds = GuildStore.getGuildIds();
    const beforeId = SnowflakeUtils.fromTimestamp(Date.now());
    search.sources = guildIds.map(guildId => search.sources.find(source => source.guildId === guildId)
        ?? createSession(userId, content, [guildId], beforeId).sources[0]);
    for (const [id, message] of search.results) {
        const channel = ChannelStore.getChannel(message.channel_id);
        if (!guildIds.includes(message.guildId) || !channel
            || !PermissionStore.can(PermissionsBits.VIEW_CHANNEL | PermissionsBits.READ_MESSAGE_HISTORY, channel)) {
            search.results.delete(id);
        }
    }
    return search;
}

function resetCache() {
    activeController?.abort();
    clearCache();
    closeModal(MODAL_KEY);
}

interface SearchModalProps {
    modalProps: RenderModalProps;
    initialUserId: string;
}

interface ResultProps {
    message: SearchResult;
    onClose(): void;
}

function Result({ message, onClose }: ResultProps) {
    const channel = ChannelStore.getChannel(message.channel_id);
    return (
        <article className="vc-cross-server-search-result">
            <strong>{GuildStore.getGuild(message.guildId)?.name ?? message.guildId} / #{channel?.name ?? message.channel_id}</strong>
            <time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleString()}</time>
            <div className="vc-cross-server-search-content">
                {message.content ? Parser.parse(message.content.slice(0, 1500), false, { channelId: message.channel_id }) : "No text content."}
                {message.content.length > 1500 ? "… Open the message to read more." : null}
            </div>
            {message.attachments.length ? <span>Attachments: {message.attachments.map(attachment => attachment.filename).join(", ")}</span> : null}
            <Button size="small" variant="secondary" onClick={() => {
                NavigationRouter.transitionTo(`/channels/${message.guildId}/${message.channel_id}/${message.id}`);
                onClose();
            }}>Jump to message</Button>
        </article>
    );
}

const SafeResult = ErrorBoundary.wrap(Result, { noop: true });

function SearchModal({ modalProps, initialUserId }: SearchModalProps) {
    const [userId, setUserId] = useState(initialUserId);
    const [content, setContent] = useState("");
    const [busy, setBusy] = useState(false);
    const [stopped, setStopped] = useState(false);
    const [currentGuild, setCurrentGuild] = useState("");
    const [results, setResults] = useState<SearchResult[]>([]);
    const [page, setPage] = useState(0);
    const [error, setError] = useState("");
    const [restored, setRestored] = useState(false);
    const session = useRef<SearchSession | undefined>(undefined);
    const controller = useRef<AbortController | undefined>(undefined);
    const mounted = useRef(true);
    const sources = session.current?.sources ?? [];
    const failed = sources.filter(source => source.error);
    const limited = sources.filter(source => source.limited || source.refresh?.limited).length;
    const more = sources.some(source => !source.error && (source.refresh ? !source.refresh.limited : !source.exhausted && !source.limited));
    const validUser = /^[1-9]\d{16,19}$/.test(userId.trim());
    const changed = session.current && (session.current.userId !== userId.trim() || session.current.content !== content.trim());

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            controller.current?.abort();
            if (activeController === controller.current) activeController = undefined;
        };
    }, []);

    useEffect(() => {
        if (controller.current) return;
        const cached = restoreSearch(userId.trim(), content.trim());
        session.current = cached;
        setRestored(Boolean(cached));
        setPage(0);
        setStopped(false);
        setError("");
        if (cached) update(cached);
        else setResults([]);
    }, [userId, content]);

    function update(search: SearchSession) {
        setResults([...search.results.values()].sort((left, right) => right.id.length - left.id.length || right.id.localeCompare(left.id)));
    }

    async function run(fresh: boolean, retry = false, bypassCache = false) {
        if (controller.current) return;
        const accountId = UserStore.getCurrentUser().id;
        const beforeId = SnowflakeUtils.fromTimestamp(Date.now());
        const cached = fresh && !bypassCache ? restoreSearch(userId.trim(), content.trim(), !changed ? session.current : undefined) : undefined;
        if (bypassCache) forgetSession(accountId, userId.trim(), content.trim());
        const search = fresh
            ? cached ?? createSession(userId.trim(), content.trim(), GuildStore.getGuildIds(), beforeId)
            : session.current;
        if (!search) return;
        session.current = search;
        if (cached) prepareRefresh(search, beforeId);
        setRestored(Boolean(cached) || (!fresh && restored));
        if (retry) for (const source of search.sources) source.error = undefined;
        const request = new AbortController();
        controller.current = activeController = request;
        setBusy(true);
        setStopped(false);
        setError("");
        if (fresh) {
            setPage(0);
            update(search);
        }
        try {
            await searchRound(search, dependencies, request.signal, guildId => {
                if (!mounted.current || request.signal.aborted) return;
                setCurrentGuild(guildId);
                update(search);
                if (UserStore.getCurrentUser().id === accountId) saveSession(accountId, search);
            });
        } catch {
            if (mounted.current && !request.signal.aborted) setError("The search could not finish. Use Start fresh to try again.");
        } finally {
            if (mounted.current) {
                update(search);
                setBusy(false);
                setCurrentGuild("");
            }
            if (activeController === request) activeController = undefined;
            controller.current = undefined;
        }
    }

    function stop() {
        controller.current?.abort();
        setStopped(true);
    }

    return (
        <Modal {...modalProps} size="xl" title="Cross Server Search"
            subtitle="Search a person's messages across the servers you have joined."
            actions={[{ text: "Close", variant: "secondary", onClick: modalProps.onClose }]}>
            <div className="vc-cross-server-search-root">
                <label>User ID
                    <TextInput value={userId} onChange={setUserId} placeholder="Enter a user ID" disabled={busy} aria-label="User ID" />
                </label>
                <label>Message text (optional)
                    <TextInput value={content} onChange={setContent} maxLength={1024} placeholder="Words to search for" disabled={busy} aria-label="Message text" />
                </label>
                <div className="vc-cross-server-search-actions">
                    <Button disabled={busy || !validUser} onClick={() => void run(true)}>Search all servers</Button>
                    {session.current && !busy ? <>
                        <Button variant="secondary" disabled={Boolean(changed)} onClick={() => void run(true)}>Refresh newer messages</Button>
                        <Button variant="secondary" disabled={!validUser} onClick={() => void run(true, false, true)}>Start fresh</Button>
                        <Button variant="secondary" onClick={() => {
                            clearCache();
                            setRestored(false);
                        }}>Clear cache</Button>
                    </> : null}
                    {busy ? <Button variant="secondary" onClick={stop} disabled={stopped}>{stopped ? "Stopping…" : "Stop"}</Button> : null}
                    {!busy && more ? <Button variant="secondary" disabled={Boolean(changed)} onClick={() => void run(false)}>Load more</Button> : null}
                    {!busy && failed.length ? <Button variant="secondary" disabled={Boolean(changed)} onClick={() => void run(false, true)}>Retry failed servers</Button> : null}
                </div>
                <p>Only history Discord lets you search is included. DMs and deleted messages are not searched. Searches run one server at a time and may take a while.</p>
                <p>Recent searches stay in memory for 10 minutes, up to 5 searches with 1,000 messages each. Larger searches are not cached. Cached text may be edited or deleted since it was fetched. Use Start fresh to recheck older results.</p>
                <div role="status" aria-live="polite">
                    {restored ? "Recent search restored. Refresh checks newer messages without downloading old pages again. " : null}
                    {sources.some(source => source.refresh) ? "Newer message pages remain to be loaded. " : null}
                    {session.current ? `${results.length} messages loaded. ${sources.filter(source => source.searched).length}/${sources.length} servers searched. ${failed.length} failed.` : "Enter a user ID or open this window by right clicking a user."}
                    {busy && currentGuild ? ` Searching ${GuildStore.getGuild(currentGuild)?.name ?? currentGuild}.` : null}
                    {stopped ? " Search stopped. Results are incomplete. Use Load more to continue." : null}
                    {more || busy ? " Loaded results are sorted newest first. More matches may remain in unsearched pages." : null}
                    {limited ? ` ${limited} servers reached Discord's 10,000 result pagination limit. Narrow the message text to find more.` : null}
                    {changed ? " Filters changed. Start a new search to apply them." : null}
                </div>
                {error ? <p role="alert">{error}</p> : null}
                {failed.length ? <details>
                    <summary>Servers that could not be searched</summary>
                    {failed.map(source => <p key={source.guildId}>{GuildStore.getGuild(source.guildId)?.name ?? source.guildId}: {source.error}</p>)}
                </details> : null}
                <ScrollerThin className="vc-cross-server-search-results" fade>
                    {results.slice(page * 50, (page + 1) * 50).map(message => <SafeResult key={message.id} message={message} onClose={modalProps.onClose} />)}
                    {session.current && !busy && results.length === 0 ? <p>No matching messages were returned.{failed.length || more ? " Some servers or pages have not been searched." : ""}</p> : null}
                </ScrollerThin>
                <div className="vc-cross-server-search-actions">
                    <Button size="small" variant="secondary" disabled={busy || page === 0} onClick={() => setPage(value => value - 1)}>Previous</Button>
                    <span>Page {page + 1} of {Math.max(1, Math.ceil(results.length / 50))}</span>
                    <Button size="small" variant="secondary" disabled={busy || (page + 1) * 50 >= results.length} onClick={() => setPage(value => value + 1)}>Next</Button>
                </div>
            </div>
        </Modal>
    );
}

const SafeSearchModal = ErrorBoundary.wrap(SearchModal, { noop: true });

function openSearch(initialUserId = "") {
    openModal(modalProps => <SafeSearchModal modalProps={modalProps} initialUserId={initialUserId} />, {
        modalKey: MODAL_KEY,
        onCloseCallback: () => activeController?.abort()
    });
}

export default definePlugin({
    name: "CrossServerSearch",
    description: "Search a user's message history across all servers you have joined.",
    authors: [Devs.clrxxo],
    tags: ["Chat", "Utility"],
    contextMenus: {
        "user-context"(children, { user }: { user: User; }) {
            children.push(<Menu.MenuItem id="vc-cross-server-search" label="Search messages across servers" action={() => openSearch(user.id)} />);
        }
    },
    commands: [{
        name: "cross-server-search",
        description: "Search a user's messages across your servers.",
        options: [{ name: "user", description: "The user whose messages to search.", type: ApplicationCommandOptionType.USER }],
        execute(args) {
            openSearch(findOption(args, "user", ""));
        }
    }],
    toolboxActions: {
        "Search messages across servers": () => openSearch()
    },
    flux: {
        CONNECTION_OPEN: resetCache,
        LOGOUT: resetCache
    },
    stop: resetCache
});
