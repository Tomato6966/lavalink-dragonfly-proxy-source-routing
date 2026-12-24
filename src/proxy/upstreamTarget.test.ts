/**
 * The configured node alone decides where a forwarded request goes. Real servers on free loopback ports:
 * a configured "node" and a "foreign" host that must never be contacted.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

type Seen = { path: string; search: string; auth: string | null };
const nodeLog: Seen[] = [];
const foreignLog: Seen[] = [];
let node: ReturnType<typeof Bun.serve>;
let foreign: ReturnType<typeof Bun.serve>;
let front: ReturnType<typeof Bun.serve>;
let foreignHost = "";

const record = (log: Seen[], req: Request) => {
    const url = new URL(req.url);
    log.push({ path: url.pathname, search: url.search, auth: req.headers.get("authorization") });
    return url;
};

beforeAll(() => {
    foreign = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
            record(foreignLog, req);
            return Response.json({ loadType: "empty", data: {} });
        },
    });
    foreignHost = `127.0.0.1:${foreign.port}`;
    node = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
            const url = record(nodeLog, req);
            if (url.search.includes("redirect") || url.pathname.includes("redirect")) {
                return new Response(null, { status: 302, headers: { location: `http://${foreignHost}/redirected` } });
            }
            return Response.json({ loadType: "empty", data: {} });
        },
    });
    const config: LavalinkProxyConfig = {
        server: { port: 0, host: "127.0.0.1", password: "secret", upstreamRequestTimeoutMs: 1000 },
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
        upstreams: { default: { id: "default", url: `http://127.0.0.1:${node.port}`, password: "upstream" } },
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
    const handler = new HttpProxyHandler(config, cache as any, new UpstreamRouter(config), {
        connectedEventHubClients: 0,
    } as any);
    front = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => handler.handleRequest(req) });
});

afterAll(() => {
    front.stop(true);
    node.stop(true);
    foreign.stop(true);
});

beforeEach(() => {
    nodeLog.length = 0;
    foreignLog.length = 0;
});

/** Send the request line as written: fetch() would normalise the hostile targets away. */
async function raw(method: string, target: string, body = ""): Promise<string> {
    let answer = "";
    const request =
        `${method} ${target} HTTP/1.1\r\nHost: proxy\r\nAuthorization: secret\r\nConnection: close\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    await new Promise<void>((resolve, reject) => {
        Bun.connect({
            hostname: "127.0.0.1",
            port: front.port!,
            socket: {
                open(socket) {
                    socket.write(request);
                },
                data(socket, chunk) {
                    answer += chunk.toString();
                    socket.end();
                    resolve();
                },
                close: () => resolve(),
                error: (_socket, error) => reject(error),
            },
        }).catch(reject);
    });
    return answer;
}

describe("a request can never change the upstream host", () => {
    const targets = () => [
        `//${foreignHost}/steal`,
        `///${foreignHost}/steal`,
        `////${foreignHost}/steal`,
        `/\\\\${foreignHost}/steal`,
        `/\\/${foreignHost}/steal`,
        `//\\${foreignHost}/steal`,
        `///user:pw@${foreignHost}/steal`,
        `/%2F%2F${foreignHost}/steal`,
        `/%5C%5C${foreignHost}/steal`,
        `http://${foreignHost}/steal`,
        `http://${foreignHost}//${foreignHost}/steal`,
        `/v4/..//${foreignHost}/steal`,
        `/%2e%2e//${foreignHost}/steal`,
    ];

    for (const method of ["GET", "POST"]) {
        it(`keeps ${method} forwards on the configured node`, async () => {
            for (const target of targets()) await raw(method, target, method === "POST" ? "{}" : "");
            expect(foreignLog).toEqual([]);
        });
    }

    it("keeps player updates on the configured node", async () => {
        await raw("PATCH", `//${foreignHost}/v4/sessions/s/players/1`, "{}");
        await raw("PATCH", `/v4/sessions/s/players/1`, "{}");
        expect(foreignLog).toEqual([]);
        expect(nodeLog.map((entry) => entry.path)).toContain("/v4/sessions/s/players/1");
    });

    it("forwards ordinary paths and query strings unchanged", async () => {
        await raw("GET", "/v4/sessions/abc/players?noReplace=true&x=a%2Fb");
        await raw("GET", "/v4/some%2Fplugin/route");
        expect(nodeLog.map(({ path, search }) => path + search)).toEqual([
            "/v4/sessions/abc/players?noReplace=true&x=a%2Fb",
            "/v4/some%2Fplugin/route",
        ]);
    });

    it("never follows a redirect from the upstream", async () => {
        const forwarded = await raw("GET", "/v4/redirect");
        await raw("PATCH", "/v4/sessions/redirect/players/1", "{}");
        await raw("POST", "/v4/decodetracks?redirect=1", '["abc"]');
        await raw("GET", "/v4/loadtracks?identifier=redirect");
        expect(foreignLog).toEqual([]);
        expect(forwarded).toStartWith("HTTP/1.1 302");
    });
});

describe("createUpstreamUrl", () => {
    it("keeps a path prefix of the node URL and takes nothing but path and query from the request", () => {
        const build = (HttpProxyHandler.prototype as any).createUpstreamUrl;
        const url: URL = build({ url: "http://node:1/lavalink/" }, "//other/v4/x", "?a=1");
        expect(url.href).toBe("http://node:1/lavalink/other/v4/x?a=1");
    });
});
