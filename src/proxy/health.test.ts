/** Health names an unreachable node, stats show each source, and coalesced loads are traced. */
import { afterEach, describe, expect, it } from "bun:test";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

function setup(node: (identifier: string) => Promise<Response>) {
    globalThis.fetch = (async (input: RequestInfo | URL) =>
        node(new URL(String(input)).searchParams.get("identifier") ?? "")) as unknown as typeof fetch;
    const config: LavalinkProxyConfig = {
        server: { port: 0, host: "127.0.0.1", password: "secret" },
        dragonfly: {
            enabled: false,
            url: "redis://127.0.0.1:1",
            keyPrefix: "test",
            searchTtlSeconds: 60,
            trackTtlSeconds: 60,
            lyricsTtlSeconds: 60,
            maxCachedEntries: 0,
        },
        eventHub: { enabled: false, path: "/proxy/events", authToken: "secret", defaultTimeoutMs: 100 },
        remapping: {
            enabled: true,
            maxRecursionDepth: 3,
            deezerYtmBridgeEnabled: false,
            preRequest: [],
            postRequestOnFail: [{ name: "toSoundCloud", match: "^ytsearch:", targetPrefix: "scsearch:" }],
        },
        upstreams: { default: { id: "main", url: "http://127.0.0.1:1" } },
        logging: { debug: false, logHits: false, logMisses: false, logRoutes: false, logFallbacks: false },
    };
    const cache = {
        isConnected: false,
        stats: {},
        get: async () => null,
        set: async () => undefined,
        getLearnedRoute: async () => null,
        setLearnedRoute: async () => undefined,
        delLearnedRoute: async () => undefined,
    };
    const handler = new HttpProxyHandler(config, cache as any, new UpstreamRouter(config), { connectedClientCount: 0 } as any);
    const get = async (path: string) =>
        (await (await handler.handleRequest(new Request(`http://proxy${path}`, { headers: { authorization: "secret" } }))).json()) as any;
    return { handler, get };
}

const empty = { loadType: "empty", data: {} };
const found = { loadType: "search", data: [{ encoded: "a", info: { title: "a", author: "b", sourceName: "soundcloud" } }] };

describe("health and stats", () => {
    it("is degraded while the default node does not answer", async () => {
        let up = false;
        const { handler, get } = setup(async () => {
            if (!up) throw new Error("refused");
            return new Response("4.0.0");
        });
        expect(await get("/proxy/health")).toMatchObject({ status: "ok", nodeReady: true, cacheReady: true });
        await handler.nodePool.checkAllNodesHealth();
        expect(await get("/proxy/health")).toMatchObject({ status: "degraded", nodeReady: false, ready: true });
        up = true;
        await handler.nodePool.checkAllNodesHealth();
        expect(await get("/proxy/health")).toMatchObject({ status: "ok", nodeReady: true });
    });

    it("counts latency, fallbacks and timeouts per source", async () => {
        const { get } = setup(async (id) => {
            if (id.startsWith("dzsearch:")) throw new DOMException("late", "TimeoutError");
            return Response.json(id.startsWith("ytsearch:") ? empty : found);
        });
        await get("/v4/loadtracks?identifier=ytsearch:a");
        await get("/v4/loadtracks?identifier=dzsearch:a");
        const { sources } = await get("/proxy/stats");
        expect(sources.ytsearch).toMatchObject({ fallbacks: 1, timeouts: 0, miss: { count: 1 }, hit: { count: 0 } });
        expect(sources.dzsearch).toMatchObject({ timeouts: 1, miss: { count: 1 } });
        expect(sources.ytsearch.miss.p95Ms).toBeGreaterThanOrEqual(sources.ytsearch.miss.p50Ms);
    });

    it("traces a coalesced request", async () => {
        const { handler, get } = setup(async () => {
            await Bun.sleep(20);
            return Response.json(found);
        });
        await Promise.all([get("/v4/loadtracks?identifier=scsearch:a"), get("/v4/loadtracks?identifier=scsearch:a")]);
        expect(handler.getTraces().map((trace) => trace.cacheStatus).sort()).toEqual(["COALESCED", "MISS"]);
    });
});
