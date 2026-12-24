/** The circuit breaker opens for a failing node, not for a bad identifier or one slow source. */
import { afterEach, describe, expect, it } from "bun:test";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

const found = {
    loadType: "search",
    data: [{ encoded: "a_playable_encoding", info: { title: "Song", author: "Artist" } }],
};
const timeout = () => {
    throw new DOMException("timed out", "TimeoutError");
};
const refused = () => {
    throw new TypeError("connection refused");
};

function setup(node: (identifier: string) => Response, bridge = false) {
    const asked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const identifier = new URL(String(input)).searchParams.get("identifier")!;
        asked.push(identifier);
        return node(identifier);
    }) as unknown as typeof fetch;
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
            maxRecursionDepth: 1,
            deezerYtmBridgeEnabled: bridge,
            preRequest: [],
            postRequestOnFail: [],
        },
        upstreams: {
            default: { id: "default", url: "http://127.0.0.1:1", failureThreshold: 5, circuitBreakerResetMs: 40 },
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
    const handler = new HttpProxyHandler(config, cache as any, new UpstreamRouter(config), {} as any);
    const load = async (identifier: string) =>
        (
            await handler.handleRequest(
                new Request(`http://proxy/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`, {
                    headers: { authorization: "secret" },
                })
            )
        ).status;
    const fiveTimes = async (prefix: string) => {
        for (let i = 0; i < 5; i++) await load(`${prefix}${i}`);
    };
    return { load, fiveTimes, asked, handler };
}

const LINK = "https://www.deezer.com/track/1";

describe("circuit breaker", () => {
    it("stays closed when the node rejects identifiers", async () => {
        for (const status of [400, 404, 429]) {
            const { load, fiveTimes } = setup((id) =>
                id.startsWith("bad") ? new Response("no", { status }) : Response.json(found)
            );
            await fiveTimes("bad");
            expect(await load("good")).toBe(200);
        }
    });

    it("blocks only the source that keeps timing out", async () => {
        const { load, fiveTimes, asked } = setup((id) => (id.startsWith("ytsearch:") ? timeout() : Response.json(found)));
        await fiveTimes("ytsearch:q");
        asked.length = 0;
        expect(await load(LINK)).toBe(200);
        expect(await load("scsearch:q")).toBe(200);
        expect(await load("ytsearch:again")).toBe(502);
        expect(asked).toEqual([LINK, "scsearch:q"]);
    });

    it("opens for connection errors and server errors", async () => {
        for (const failing of [refused, () => new Response("down", { status: 503 })]) {
            const { load, fiveTimes, asked } = setup(failing);
            await fiveTimes("ytsearch:q");
            asked.length = 0;
            expect(await load(LINK)).toBe(502);
            expect(asked).toEqual([]);
        }
    });

    it("closes again after a successful probe, also when a probe timed out in between", async () => {
        let mode: () => Response = refused;
        const { load, fiveTimes } = setup(() => mode());
        await fiveTimes("ytsearch:q");
        await Bun.sleep(60);
        mode = timeout;
        expect(await load("ytsearch:probe")).toBe(502);
        await Bun.sleep(60);
        mode = () => Response.json(found);
        expect(await load("ytsearch:after")).toBe(200);
        expect(await load(LINK)).toBe(200);
    });

    it("is respected by the search bridge", async () => {
        const { load, fiveTimes, asked } = setup(refused, true);
        await fiveTimes("scsearch:q");
        asked.length = 0;
        await load("dzsearch:song");
        expect(asked).toEqual([]);
    });

    it("never forgets a node's own breaker to make room for source breakers", async () => {
        const { load, fiveTimes, handler } = setup((id) => (id.startsWith("x") ? timeout() : refused()));
        await fiveTimes("scsearch:q");
        const circuits = (handler as any).circuits as Map<string, unknown>;
        const node = { id: "default", url: "http://127.0.0.1:1" };
        for (let i = 0; i < 300; i++) (handler as any).recordOutcome(node, `x${i}:q`, "timeout");
        expect(circuits.size).toBeLessThanOrEqual(200);
        expect(circuits.has("default")).toBe(true);
        expect(await load(LINK)).toBe(502);
    });
});
