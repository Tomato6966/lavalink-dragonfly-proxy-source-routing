/** Fallback and playlist results live shortly, and are stored only where they are true. */
import { afterEach, describe, expect, it } from "bun:test";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

const track = (title: string, source = "youtube") => ({
    encoded: `encoded_${title.replace(/\W/g, "_")}`,
    info: { title, author: "Artist", length: 200000, sourceName: source },
});
const search = (title: string, source?: string) => ({ loadType: "search", data: [track(title, source)] });
const empty = { loadType: "empty", data: {} };

function setup(node: (identifier: string) => unknown, bridge = false) {
    globalThis.fetch = (async (input: RequestInfo | URL) =>
        Response.json(node(new URL(String(input)).searchParams.get("identifier")!))) as unknown as typeof fetch;
    const config: LavalinkProxyConfig = {
        server: { port: 0, host: "127.0.0.1", password: "secret" },
        dragonfly: {
            enabled: false,
            url: "redis://127.0.0.1:1",
            keyPrefix: "test",
            searchTtlSeconds: 86400,
            trackTtlSeconds: 2678400,
            lyricsTtlSeconds: 60,
            maxCachedEntries: 0,
        },
        eventHub: { enabled: false, path: "/proxy/events", authToken: "secret", defaultTimeoutMs: 100 },
        remapping: {
            enabled: true,
            maxRecursionDepth: 3,
            deezerYtmBridgeEnabled: bridge,
            preRequest: [],
            postRequestOnFail: [{ name: "toSoundCloud", match: "^ytsearch:", targetPrefix: "scsearch:" }],
        },
        upstreams: { default: { id: "default", url: "http://127.0.0.1:1" } },
        logging: { debug: false, logHits: false, logMisses: false, logRoutes: false, logFallbacks: false },
    };
    const writes: Array<[string, number | undefined]> = [];
    const routes: Array<[string, number]> = [];
    let learned: any = null;
    const cache = {
        isConnected: false,
        stats: {},
        get: async () => null,
        set: async (_category: string, identifier: string, _data: unknown, ttl?: number) => {
            writes.push([identifier, ttl]);
        },
        getLearnedRoute: async () => learned,
        setLearnedRoute: async (identifier: string, route: unknown, ttl: number) => {
            routes.push([identifier, ttl]);
            learned = route;
        },
        delLearnedRoute: async () => undefined,
    };
    const handler = new HttpProxyHandler(config, cache as any, new UpstreamRouter(config), {} as any);
    const load = (identifier: string) =>
        handler.handleRequest(
            new Request(`http://proxy/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`, {
                headers: { authorization: "secret" },
            })
        );
    return { load, writes, routes };
}

describe("result lifetime", () => {
    it("keeps the default for a direct answer and hours for a playlist", async () => {
        const { load, writes } = setup((id) =>
            id.startsWith("http")
                ? { loadType: "playlist", data: { info: { name: "A", selectedTrack: 0 }, tracks: [track("a")] } }
                : search("a")
        );
        await load("ytmsearch:a");
        await load("https://www.deezer.com/en/album/1");
        expect(writes).toEqual([
            ["ytmsearch:a", undefined],
            ["https://www.deezer.com/en/album/1", 21600],
        ]);
    });

    it("keeps a cascade fallback for minutes, under the failed request only, and does not renew its route", async () => {
        const { load, writes, routes } = setup((id) => (id.startsWith("ytsearch:") ? empty : search("a", "soundcloud")));
        await load("ytsearch:a");
        await load("ytsearch:a");
        expect(writes).toEqual([
            ["ytsearch:a", 600],
            ["ytsearch:a", 600],
        ]);
        expect(routes).toEqual([["ytsearch:a", 600]]);
    });

    it("keeps a bridge answer from YouTube for minutes and not under the Deezer query", async () => {
        const { load, writes } = setup((id) => (id.startsWith("dzsearch:") ? empty : search("Song")), true);
        await load("dzsearch:song");
        expect(writes).toEqual([["dzsearch:song", 600]]);
    });

    it("stores a Deezer answer under the targeted query only if it is masked the same way", async () => {
        const node = (id: string) => (id.startsWith("dzsearch:") ? search("Song", "deezer") : search("Song"));
        const deezer = setup(node, true);
        await deezer.load("dzsearch:song");
        expect(deezer.writes.map(([id]) => id)).toEqual(["dzsearch:song", "dzsearch:Artist - Song"]);
        const spotify = setup(node, true);
        await spotify.load("spsearch:song");
        expect(spotify.writes.map(([id]) => id)).toEqual(["spsearch:song"]);
    });
});
