/** Forwarded calls (player updates, lyrics, decoding) have their own limit, longer than a load attempt's. */
import { afterAll, describe, expect, it } from "bun:test";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

const node = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
        await Bun.sleep(250);
        const path = new URL(req.url).pathname;
        if (path === "/v4/decodetracks") return Response.json([{ encoded: "abc", info: {} }]);
        if (path === "/v4/loadtracks") return Response.json({ loadType: "empty", data: {} });
        return Response.json({ from: "node" });
    },
});
afterAll(() => {
    node.stop(true);
});

function createHandler(server: Partial<LavalinkProxyConfig["server"]> = {}) {
    const config: LavalinkProxyConfig = {
        server: { port: 0, host: "127.0.0.1", password: "secret", upstreamRequestTimeoutMs: 60, ...server },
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
        remapping: { enabled: true, maxRecursionDepth: 1, preRequest: [], postRequestOnFail: [] },
        upstreams: {
            default: { id: "default", url: `http://127.0.0.1:${node.port}`, password: "upstream", requestTimeoutMs: 60 },
        },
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
    return new HttpProxyHandler(config, cache as any, new UpstreamRouter(config), {} as any);
}

const call = (handler: HttpProxyHandler, method: string, path: string, body?: string) =>
    handler.handleRequest(new Request(`http://proxy${path}`, { method, body, headers: { authorization: "secret" } }));

const forwarded: Array<[string, string, string?]> = [
    ["PATCH", "/v4/sessions/s/players/1", '{"track":{"encoded":"abc"}}'],
    ["PATCH", "/v4/sessions/s/players/1", ""],
    ["GET", "/v4/loadlyrics?encodedTrack=abc"],
    ["DELETE", "/v4/sessions/s/players/1"],
    ["POST", "/v4/decodetracks", '["abc"]'],
];

describe("forwarding timeout", () => {
    it("lets forwarded calls outlast the load-attempt timeout", async () => {
        const handler = createHandler();
        const statuses = await Promise.all(forwarded.map(async (args) => (await call(handler, ...args)).status));
        expect(statuses).toEqual(forwarded.map(() => 200));
    });

    it("keeps load attempts on the short timeout", async () => {
        const response = await call(createHandler(), "GET", "/v4/loadtracks?identifier=ytsearch:x");
        expect(response.status).toBe(502);
    });

    it("is set by server.forwardTimeoutMs", async () => {
        const handler = createHandler({ forwardTimeoutMs: 60 });
        const statuses = await Promise.all(forwarded.map(async (args) => (await call(handler, ...args)).status));
        expect(statuses).toEqual(forwarded.map(() => 502));
    });
});
