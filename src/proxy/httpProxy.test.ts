import { afterEach, describe, expect, it } from "bun:test";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import type { LavalinkProxyConfig } from "../types";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

function makeConfig(): LavalinkProxyConfig {
    return {
        server: {
            port: 2332,
            host: "127.0.0.1",
            password: "secret",
            upstreamRequestTimeoutMs: 500,
            maxInFlightRequests: 10,
        },
        dragonfly: {
            enabled: false,
            url: "redis://127.0.0.1:6379",
            keyPrefix: "test",
            searchTtlSeconds: 60,
            trackTtlSeconds: 60,
            lyricsTtlSeconds: 60,
            maxCachedEntries: 0,
        },
        eventHub: { enabled: false, path: "/proxy/events", authToken: "secret", defaultTimeoutMs: 100 },
        remapping: { enabled: true, maxRecursionDepth: 1, preRequest: [], postRequestOnFail: [] },
        upstreams: { default: { id: "default", url: "http://127.0.0.1:2333", password: "upstream" } },
        logging: { debug: false, logHits: false, logMisses: false, logRoutes: false, logFallbacks: false },
    };
}

function createHandler(config = makeConfig()) {
    let clears = 0;
    let writes = 0;
    const cache = {
        isConnected: false,
        stats: {},
        get: async () => null,
        set: async () => { writes++; },
        clear: async () => ++clears,
        getLearnedRoute: async () => null,
        setLearnedRoute: async () => undefined,
        delLearnedRoute: async () => undefined,
    };
    const eventHub = { connectedClientCount: 0, callHandler: async () => null };
    const handler = new HttpProxyHandler(
        config,
        cache as any,
        new UpstreamRouter(config),
        eventHub as any
    );
    return { handler, getClears: () => clears, getWrites: () => writes };
}

function request(path: string, options: RequestInit = {}): Request {
    const headers = new Headers(options.headers);
    headers.set("authorization", "secret");
    return new Request(`http://proxy${path}`, { ...options, headers });
}

describe("HTTP proxy controls and coalescing", () => {
    it("keeps health minimal/public and protects stats", async () => {
        const { handler } = createHandler();
        expect((await handler.handleRequest(new Request("http://proxy/proxy/health"))).status).toBe(200);
        expect((await handler.handleRequest(new Request("http://proxy/proxy/stats"))).status).toBe(401);
        expect((await handler.handleRequest(request("/proxy/stats"))).status).toBe(200);
    });

    it("exposes an authenticated combined monitoring snapshot", async () => {
        const { handler } = createHandler();
        expect((await handler.handleRequest(new Request("http://proxy/proxy/monitoring"))).status).toBe(401);

        const response = await handler.handleRequest(request("/proxy/monitoring"));
        const body = await response.json() as {
            service: string;
            health: { status: string; cacheReady: boolean };
            stats: { cacheConnected: boolean; configuredUpstreams: string[] };
            traces: unknown[];
        };

        expect(response.status).toBe(200);
        expect(body.service).toBe("lavalink-dragonfly-proxy");
        expect(body.health.status).toBe("ok");
        expect(body.health.cacheReady).toBe(true);
        expect(body.stats.cacheConnected).toBe(false);
        expect(body.stats.configuredUpstreams).toEqual(["default"]);
        expect(Array.isArray(body.traces)).toBe(true);

        const tracesRes = await handler.handleRequest(request("/proxy/traces?limit=10"));
        expect(tracesRes.status).toBe(200);
        const tracesBody = await tracesRes.json() as { traces: unknown[] };
        expect(Array.isArray(tracesBody.traces)).toBe(true);
    });

    it("makes cache clearing an authenticated POST with real deletion", async () => {
        const { handler, getClears } = createHandler();
        expect((await handler.handleRequest(request("/proxy/cache/clear"))).status).toBe(405);
        const response = await handler.handleRequest(request("/proxy/cache/clear", { method: "POST" }));
        expect(response.status).toBe(200);
        expect(getClears()).toBe(1);
    });

    it("coalesces concurrent identical loadtracks misses", async () => {
        const { handler } = createHandler();
        let calls = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        globalThis.fetch = (async () => {
            calls++;
            await gate;
            return Response.json({
                loadType: "track",
                data: { encoded: "real_backend_encoded_track", info: {} },
            });
        }) as unknown as typeof fetch;

        const path = "/v4/loadtracks?identifier=ytsearch%3Atest";
        const first = handler.handleRequest(request(path));
        const second = handler.handleRequest(request(path));
        release();
        const [firstResponse, secondResponse] = await Promise.all([first, second]);

        expect(firstResponse.status).toBe(200);
        expect(secondResponse.status).toBe(200);
        expect(calls).toBe(1);
        expect(secondResponse.headers.get("x-proxy-coalesced")).toBe("HIT");
    });

    it("rejects malformed nested load results without throwing", async () => {
        const { handler, getWrites } = createHandler();
        globalThis.fetch = (async () => Response.json({ loadType: "search", data: null })) as unknown as typeof fetch;

        const response = await handler.handleRequest(request("/v4/loadtracks?identifier=ytsearch%3Atest"));
        const body = await response.json() as { data: { cause?: string } };

        expect(response.status).toBe(502);
        expect(body.data.cause).toContain("Invalid Lavalink load result");
        expect(getWrites()).toBe(0);
    });

    it("does not return structurally valid tracks with unusable encodings", async () => {
        const { handler, getWrites } = createHandler();
        globalThis.fetch = (async () => Response.json({
            loadType: "track",
            data: { encoded: "x", info: {} },
        })) as unknown as typeof fetch;

        const response = await handler.handleRequest(request("/v4/loadtracks?identifier=ytsearch%3Atest"));
        const body = await response.json() as { data: { cause?: string } };

        expect(response.status).toBe(502);
        expect(body.data.cause).toContain("non-playable encoded tracks");
        expect(getWrites()).toBe(0);
    });

    it("does not cache or return tracks from an incompatible encoding scope", async () => {
        const config = makeConfig();
        config.upstreams.default.encodingScope = "lavalink-main";
        config.upstreams.nodelink = {
            id: "nodelink",
            url: "http://127.0.0.1:2334",
            password: "upstream",
            encodingScope: "nodelink",
        };
        config.remapping.preRequest = [{ name: "route-nodelink", match: "^ytsearch:", routeToNode: "nodelink" }];
        const { handler, getWrites } = createHandler(config);
        globalThis.fetch = (async () => Response.json({
            loadType: "track",
            data: { encoded: "nodelink_encoded_track", info: {} },
        })) as unknown as typeof fetch;

        const response = await handler.handleRequest(request("/v4/loadtracks?identifier=ytsearch%3Atest"));
        const body = await response.json() as { data: { cause?: string } };

        expect(response.status).toBe(502);
        expect(body.data.cause).toContain("incompatible with playback scope");
        expect(getWrites()).toBe(0);
    });

    it("intercepts direct identifier in player PATCH and resolves encoded track", async () => {
        const { handler } = createHandler();
        let lastUpstreamBody: any = null;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.includes("/v4/loadtracks")) {
                return Response.json({
                    loadType: "track",
                    data: {
                        encoded: "resolved_direct_playable_encoded_base64_track_data",
                        info: { title: "Test Song", author: "Artist" },
                    },
                });
            }
            if (url.includes("/players/123456")) {
                lastUpstreamBody = JSON.parse(String(init?.body || "{}"));
                return Response.json({ guildId: "123456", track: lastUpstreamBody.track });
            }
            return Response.json({});
        }) as unknown as typeof fetch;

        const response = await handler.handleRequest(request("/v4/sessions/session1/players/123456", {
            method: "PATCH",
            body: JSON.stringify({
                track: {
                    identifier: "dzsearch:Shape of You",
                    userData: { requesterId: "987654" },
                },
                volume: 80,
            }),
        }));

        expect(response.status).toBe(200);
        expect(response.headers.get("x-proxy-direct-playback")).toBe("RESOLVED");
        expect(lastUpstreamBody).not.toBeNull();
        expect(lastUpstreamBody.track.encoded).toBe("resolved_direct_playable_encoded_base64_track_data");
        expect(lastUpstreamBody.track.userData.requesterId).toBe("987654");
    });

    it("sends the resolved encoding without the identifier, as a player update allows only one", async () => {
        const { handler } = createHandler();
        let forwarded: any = null;
        let forwardedUrl = "";
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.includes("/v4/loadtracks")) {
                return Response.json({
                    loadType: "track",
                    data: { encoded: "resolved_encoding_from_backend", info: { title: "Song", author: "Artist" } },
                });
            }
            forwarded = JSON.parse(String(init?.body));
            forwardedUrl = url;
            // Lavalink's rule: `encoded` and `identifier` are mutually exclusive.
            const both = forwarded.track.encoded !== undefined && forwarded.track.identifier !== undefined;
            return Response.json({}, { status: both ? 400 : 200 });
        }) as unknown as typeof fetch;

        const response = await handler.handleRequest(request("/v4/sessions/s/players/1?noReplace=true", {
            method: "PATCH",
            body: JSON.stringify({
                track: { identifier: "ytsearch:song", userData: { requesterId: "7" } },
                position: 61000,
                volume: 80,
                paused: true,
            }),
        }));

        expect(response.status).toBe(200);
        expect(forwardedUrl).toEndWith("/v4/sessions/s/players/1?noReplace=true");
        expect(forwarded).toEqual({
            track: { encoded: "resolved_encoding_from_backend", userData: { requesterId: "7" } },
            position: 61000,
            volume: 80,
            paused: true,
        });
    });

    it("handles batch prefetch of upcoming tracks", async () => {
        const { handler } = createHandler();
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/v4/loadtracks")) {
                return Response.json({
                    loadType: "track",
                    data: {
                        encoded: "prefetched_playable_track_encoded_string_123",
                        info: { title: "Track", author: "Artist" },
                    },
                });
            }
            return Response.json({});
        }) as unknown as typeof fetch;

        const response = await handler.handleRequest(request("/proxy/cache/prefetch", {
            method: "POST",
            body: JSON.stringify({
                identifiers: ["ytsearch:song1", "ytsearch:song2"],
            }),
        }));

        expect(response.status).toBe(200);
        const body = await response.json() as { status: string; prefetched: number; results: any[] };
        expect(body.status).toBe("ok");
        expect(body.prefetched).toBe(2);
        expect(body.results[0].status).toBe("ok");
    });

    it("handles decode tracks with cache integration", async () => {
        const { handler } = createHandler();
        let decodeCalls = 0;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes("/v4/decodetrack")) {
                decodeCalls++;
                return Response.json({
                    identifier: "track_id_123",
                    title: "Decoded Title",
                    author: "Decoded Author",
                });
            }
            return Response.json({});
        }) as unknown as typeof fetch;

        const res1 = await handler.handleRequest(request("/v4/decodetrack?encodedTrack=sample_encoded"));
        expect(res1.status).toBe(200);
        expect(decodeCalls).toBe(1);
    });

    it("serves live configuration snapshot via GET /proxy/config", async () => {
        const { handler } = createHandler();
        const response = await handler.handleRequest(request("/proxy/config"));
        expect(response.status).toBe(200);
        const body = await response.json() as any;
        expect(body.server.port).toBe(2332);
        expect(body.remapping.enabled).toBe(true);
        expect(body.upstreams.default.id).toBe("default");
    });

    it("updates configuration live at runtime via PATCH /proxy/config", async () => {
        const { handler } = createHandler();
        let notifiedConfig: any = null;
        handler.onConfigUpdated = (cfg) => {
            notifiedConfig = cfg;
        };

        const response = await handler.handleRequest(request("/proxy/config", {
            method: "PATCH",
            body: JSON.stringify({
                mode: "temporary",
                server: { primaryPlaybackNode: "nodelink_backup" },
                remapping: { deezerYtmBridgeEnabled: true, maskSourceToRequested: true },
            }),
        }));

        expect(response.status).toBe(200);
        const body = await response.json() as any;
        expect(body.success).toBe(true);
        expect(body.mode).toBe("temporary");
        expect(body.config.server.primaryPlaybackNode).toBe("nodelink_backup");
        expect(body.config.remapping.deezerYtmBridgeEnabled).toBe(true);
        expect(notifiedConfig?.server?.primaryPlaybackNode).toBe("nodelink_backup");
    });

    it("routes playback to designated primaryPlaybackNode and playerRouting rules", () => {
        const config = makeConfig();
        config.upstreams.nodelink = { id: "nodelink_node", url: "http://127.0.0.1:2334" };
        config.upstreams.vip_node = { id: "vip_lavalink", url: "http://127.0.0.1:2335" };
        config.server.primaryPlaybackNode = "nodelink";
        config.server.playerRouting = [
            { guildId: "999999999", routeToNode: "vip_node" },
            { guildIdMatch: "^vip_", routeToNode: "vip_node" },
        ];

        const { handler } = createHandler(config);

        // 1. Guild ID match -> VIP node
        expect(handler.getPlaybackNode("/v4/sessions/sess1/players/999999999").id).toBe("vip_lavalink");
        expect(handler.getPlaybackNode("/v4/sessions/sess1/players/vip_guild_123").id).toBe("vip_lavalink");

        // 2. Unmatched guild ID -> primary playback node (nodelink)
        expect(handler.getPlaybackNode("/v4/sessions/sess1/players/123456").id).toBe("nodelink_node");
        expect(handler.getPlaybackNode().id).toBe("nodelink_node");
    });

    it("bridges spsearch queries via YTM-Deezer bridge with Spotify source masking", async () => {
        const config = makeConfig();
        config.remapping.deezerYtmBridgeEnabled = true;
        config.remapping.maskSourceToRequested = true;
        const { handler } = createHandler(config);

        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            const id = url.searchParams.get("identifier");
            if (id === "ytmsearch:lose yourself" || id === "ytmsearch:loose yourself") {
                return Response.json({
                    loadType: "search",
                    data: [
                        {
                            encoded: "ytm_playable_encoded_data",
                            info: { title: "Lose Yourself", author: "Eminem", length: 326000, sourceName: "youtube", isSeekable: true, isStream: false, position: 0, uri: "https://music.youtube.com/watch?v=123" },
                        },
                    ],
                });
            }
            if (id === "dzsearch:Eminem - Lose Yourself") {
                return Response.json({
                    loadType: "search",
                    data: [
                        {
                            encoded: "deezer_playable_encoded_data",
                            info: { title: "Lose Yourself", author: "Eminem", length: 326000, sourceName: "deezer", isSeekable: true, isStream: false, position: 0, uri: "https://deezer.com/track/123" },
                        },
                    ],
                });
            }
            return Response.json({ loadType: "empty", data: {} });
        }) as unknown as typeof fetch;

        const res = await handler.handleRequest(request("/v4/loadtracks?identifier=spsearch%3Aloose%20yourself"));
        expect(res.status).toBe(200);
        expect(res.headers.get("x-proxy-bridge")).toBe("ytm-deezer");

        const body = await res.json() as any;
        expect(body.loadType).toBe("search");
        expect(body.data[0].info.author).toBe("Eminem");
        expect(body.data[0].info.sourceName).toBe("spotify"); // Masked to requested Spotify
        expect(body.data[0].pluginInfo?.actualSource).toBe("deezer"); // True Deezer audio
        expect(body.data[0].pluginInfo?.originalRequestedSource).toBe("spotify");
        expect(body.data[0].pluginInfo?.isSourceMasked).toBe(true);
    });

    it("aggregates /v4/stats across all active cluster nodes in parallel", async () => {
        const config = makeConfig();
        config.upstreams = {
            default: {
                id: "node_1",
                url: "http://127.0.0.1:2333",
            },
            node_2: {
                id: "node_2",
                url: "http://127.0.0.1:2334",
            },
        };
        const { handler } = createHandler(config);

        globalThis.fetch = (async (input: RequestInfo | URL) => {
            const urlStr = String(input);
            if (urlStr.includes("2333/v4/stats")) {
                return Response.json({
                    players: 10,
                    playingPlayers: 8,
                    uptime: 5000,
                    memory: { free: 1000, used: 2000, allocated: 3000, reservable: 4000 },
                    cpu: { cores: 4, lavalinkLoad: 0.1, systemLoad: 0.2 },
                });
            }
            if (urlStr.includes("2334/v4/stats")) {
                return Response.json({
                    players: 15,
                    playingPlayers: 12,
                    uptime: 7000,
                    memory: { free: 2000, used: 3000, allocated: 5000, reservable: 6000 },
                    cpu: { cores: 8, lavalinkLoad: 0.2, systemLoad: 0.3 },
                });
            }
            return Response.json({ status: 404 }, { status: 404 });
        }) as unknown as typeof fetch;

        const res = await handler.handleRequest(request("/v4/stats"));
        expect(res.status).toBe(200);
        expect(res.headers.get("x-proxy-cluster-nodes")).toBe("2");

        const stats = await res.json() as any;
        expect(stats.players).toBe(25);
        expect(stats.playingPlayers).toBe(20);
        expect(stats.uptime).toBe(7000);
        expect(stats.memory.used).toBe(5000);
        expect(stats.memory.allocated).toBe(8000);
        expect(stats.cpu.cores).toBe(8);
        expect(stats.cpu.lavalinkLoad).toBe(0.15); // Average of 0.1 and 0.2
        expect(stats.cpu.systemLoad).toBe(0.25);   // Average of 0.2 and 0.3
    });
});
