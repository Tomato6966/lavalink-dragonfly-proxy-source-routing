/** One deadline per request, nothing asked twice, and an empty answer stays empty. Uses the example rules. */
import { afterEach, describe, expect, it } from "bun:test";
import { config as example } from "../../config.example";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

/** A node that never answers: the request ends when its own signal does. */
const hangs = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    });

function setup(node: (init?: RequestInit) => Promise<Response>, server: Partial<LavalinkProxyConfig["server"]> = {}) {
    const asked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/oembed") return Response.json({ title: "Linked Title" });
        asked.push(url.searchParams.get("identifier")!);
        return node(init);
    }) as unknown as typeof fetch;
    const config: LavalinkProxyConfig = structuredClone(example);
    Object.assign(config.server, { password: "secret" }, server);
    config.dragonfly.enabled = false;
    config.logging = { debug: false, logHits: false, logMisses: false, logRoutes: false, logFallbacks: false };
    config.remapping.postRequestOnFail = config.remapping.postRequestOnFail.filter(
        (rule) => rule.metadataResolver !== "distubeYoutubeSearch"
    );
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
        callHandler: async () => null,
    } as any);
    const load = async (identifier: string) => {
        const start = performance.now();
        const response = await handler.handleRequest(
            new Request(`http://proxy/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`, {
                headers: { authorization: "secret" },
            })
        );
        const body = (await response.json()) as any;
        return { status: response.status, body, took: performance.now() - start };
    };
    return { load, asked, handler };
}

const empty = async () => Response.json({ loadType: "empty", data: {} });

describe("request budget", () => {
    it("ends a search and a link at their own limits", async () => {
        const budgets = { searchBudgetMs: 150, linkBudgetMs: 300 };
        for (const query of ["ytsearch:song", "dzsearch:song"]) {
            const { load } = setup(hangs, budgets);
            const { took, status } = await load(query);
            expect(status).toBe(502);
            expect(took).toBeLessThan(260);
        }
        const { load } = setup(hangs, budgets);
        const { took } = await load("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        expect(took).toBeGreaterThan(260);
        expect(took).toBeLessThan(420);
    });

    it("does not count a call the deadline cut short against the node", async () => {
        const { load, handler } = setup(hangs, { searchBudgetMs: 20 });
        for (let i = 0; i < 6; i++) await load(`scsearch:${i}`);
        expect((handler as any).circuits.size).toBe(0);
    });

    it("asks nothing twice, reaches the last resort and answers empty", async () => {
        for (const query of ["dzsearch:nothing", "ytsearch:nothing", "ytmsearch:nothing", "spsearch:nothing"]) {
            const { load, asked } = setup(empty);
            const { status, body } = await load(query);
            expect([query, status, body.loadType]).toEqual([query, 200, "empty"]);
            expect([query, asked]).toEqual([query, [...new Set(asked)]]);
            expect(asked).toContain("scsearch:nothing");
        }
    });

    it("still reports a failing node as a failure", async () => {
        const { load } = setup(async () => new Response("down", { status: 500 }));
        expect((await load("ytsearch:song")).status).toBeGreaterThanOrEqual(500);
    });
});
