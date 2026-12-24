import type { LavalinkProxyConfig, UpstreamNodeConfig, LavalinkLoadResult, LavalinkTrack, RoutingTrace, CascadeAttemptTrace, RuntimeConfigUpdateRequest } from "../types";
import type { DragonflyCacheManager } from "../cache";
import { classifyIdentifier, type FallbackFailureContext, type UpstreamRouter, UpstreamNodePool } from "../routing";
import type { EventHubManager } from "../eventHub";
import { buildEmptyResult, buildErrorResult } from "../builders";
import { isLavalinkLoadResult, isPlayableLoadResult } from "../validation/lavalink";
import { optimizeSearchOrder } from "../transformers";
import { resolveYtmToDeezerBridge, applySourceMasking, extractRequestedSource } from "../resolvers";
import { SourceStats, sourceOf } from "./sourceStats";

function formatTimestamp(): string {
    const date = new Date();
    const pad = (value: number, width = 2) => String(value).padStart(width, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

interface ProxyResult {
    data: unknown;
    status: number;
    headers?: Record<string, string>;
}

interface CircuitState {
    consecutiveFailures: number;
    openUntil: number;
    halfOpenProbe: boolean;
}

/** Source breakers are keyed by what a caller sends, so their number is bounded. */
const MAX_CIRCUITS = 200;

class ResponseTooLargeError extends Error {}

interface RuntimeStats {
    coalescedRequests: number;
    rejectedRequests: number;
    upstreamTimeouts: number;
    upstreamFailures: number;
    circuitBreakerRejects: number;
}

export class HttpProxyHandler {
    private config: LavalinkProxyConfig;
    private readonly cache: DragonflyCacheManager;
    private readonly router: UpstreamRouter;
    private readonly eventHub: EventHubManager;
    public readonly nodePool: UpstreamNodePool;
    private readonly startTime = Date.now();
    private readonly inFlightLoads = new Map<string, Promise<ProxyResult>>();
    private readonly inFlightDirectPlaybacks = new Map<string, Promise<{ result: LavalinkLoadResult | null; cacheStatus: "HIT" | "MISS"; httpStatus: number }>>();
    private readonly circuits = new Map<string, CircuitState>();
    private readonly sourceStats = new SourceStats();
    private readonly traces: RoutingTrace[] = [];
    private readonly runtimeStats: RuntimeStats = {
        coalescedRequests: 0,
        rejectedRequests: 0,
        upstreamTimeouts: 0,
        upstreamFailures: 0,
        circuitBreakerRejects: 0,
    };

    constructor(
        config: LavalinkProxyConfig,
        cache: DragonflyCacheManager,
        router: UpstreamRouter,
        eventHub: EventHubManager,
        nodePool?: UpstreamNodePool
    ) {
        this.config = config;
        this.cache = cache;
        this.router = router;
        this.eventHub = eventHub;
        this.nodePool = nodePool || router.nodePool || new UpstreamNodePool(config);
    }

    public onConfigUpdated?: (newConfig: LavalinkProxyConfig) => void;

    public updateConfig(newConfig: LavalinkProxyConfig): void {
        this.config = newConfig;
        this.nodePool.updateConfig(newConfig);
    }

    /**
     * Resolve the target upstream node for player sessions, voice audio, or playback
     * based on primaryPlaybackNode, dynamic playerRouting rules, and Consistent Hashing.
     */
    public getPlaybackNode(pathname?: string, guildId?: string): UpstreamNodeConfig {
        let gId = guildId;
        if (!gId && pathname) {
            const match = pathname.match(/\/players\/([^/?#]+)/);
            if (match) gId = match[1];
        }
        return this.nodePool.getNodeForPlayback(gId);
    }

    private recordTrace(trace: RoutingTrace): void {
        const max = this.config.logging.maxTraces ?? 100;
        this.traces.unshift(trace);
        if (this.traces.length > max) {
            this.traces.length = max;
        }
    }

    public getTraces(limit: number = 50): RoutingTrace[] {
        return this.traces.slice(0, Math.max(1, Math.min(limit, 200)));
    }

    private summarizeLoadResult(resultData: LavalinkLoadResult | null): RoutingTrace["resultSummary"] {
        if (!resultData) return undefined;
        if (resultData.loadType === "track") {
            const track = (resultData as any).data;
            return {
                loadType: "track",
                trackCount: 1,
                title: track?.info?.title,
                author: track?.info?.author,
                sourceName: track?.info?.sourceName,
            };
        }
        if (resultData.loadType === "search") {
            const tracks = Array.isArray((resultData as any).data) ? (resultData as any).data : [];
            const first = tracks[0];
            return {
                loadType: "search",
                trackCount: tracks.length,
                title: first?.info?.title,
                author: first?.info?.author,
                sourceName: first?.info?.sourceName,
            };
        }
        if (resultData.loadType === "playlist") {
            const pl = (resultData as any).data;
            const tracks = pl?.tracks || [];
            const first = tracks[0];
            return {
                loadType: "playlist",
                trackCount: tracks.length,
                title: pl?.info?.name || first?.info?.title,
                author: first?.info?.author,
                sourceName: first?.info?.sourceName,
            };
        }
        return {
            loadType: resultData.loadType,
        };
    }

    public async handleRequest(req: Request): Promise<Response> {
        const requestStartedAt = performance.now();
        const url = new URL(req.url);
        const pathname = url.pathname;

        if (pathname === "/proxy/health") {
            return Response.json(this.healthSnapshot());
        }

        const unauthorized = this.authenticate(req, pathname);
        if (unauthorized) return unauthorized;

        if (pathname === "/proxy/stats") {
            return Response.json(this.statsSnapshot());
        }

        if (pathname === "/proxy/config") {
            if (req.method === "GET") {
                return Response.json(this.getConfigSnapshot());
            }
            if (req.method === "PATCH" || req.method === "POST") {
                return this.handleConfigUpdate(req);
            }
            return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: { Allow: "GET, PATCH, POST" } });
        }

        if (pathname === "/proxy/config/reset") {
            if (req.method !== "POST") {
                return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: { Allow: "POST" } });
            }
            return this.handleConfigReset();
        }

        if (pathname === "/proxy/monitoring") {
            if (req.method !== "GET") {
                return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: { Allow: "GET" } });
            }
            return Response.json({
                service: "lavalink-dragonfly-proxy",
                timestamp: Date.now(),
                health: this.healthSnapshot(),
                stats: this.statsSnapshot(),
                config: this.getConfigSnapshot(),
                traces: this.getTraces(50),
            });
        }

        if (pathname === "/proxy/traces") {
            if (req.method !== "GET") {
                return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: { Allow: "GET" } });
            }
            const limit = Math.min(Math.max(1, Number(url.searchParams.get("limit") || 50)), 200);
            return Response.json({
                service: "lavalink-dragonfly-proxy",
                timestamp: Date.now(),
                traces: this.getTraces(limit),
            });
        }

        if (pathname === "/proxy/cache/clear") {
            if (req.method !== "POST") {
                return Response.json({ error: "Method Not Allowed" }, { status: 405, headers: { Allow: "POST" } });
            }
            const deleted = await this.cache.clear();
            return Response.json({ success: true, deleted });
        }

        if (pathname === "/v4/loadtracks" && req.method === "GET") {
            const result = await this.handleCoalescedLoad(req, url, requestStartedAt);
            return this.toResponse(result);
        }

        if ((pathname === "/proxy/cache/prefetch" || pathname === "/v4/loadtracks/prefetch") && req.method === "POST") {
            return this.handlePrefetch(req, requestStartedAt);
        }

        if (pathname === "/v4/decodetrack" && req.method === "GET") {
            return this.handleDecodeTrack(req, url);
        }

        if (pathname === "/v4/decodetracks" && req.method === "POST") {
            return this.handleDecodeTracks(req, url);
        }

        if (pathname === "/v4/stats" && req.method === "GET") {
            return this.handleClusterStats(req, url);
        }

        const isPlayerUpdate = req.method === "PATCH" && /^\/v4\/sessions\/[^/]+\/players\/[^/]+$/.test(pathname);
        if (isPlayerUpdate) {
            const response = await this.handlePlayerUpdate(req, url, requestStartedAt);
            if (this.config.logging.logRoutes) {
                const took = (performance.now() - requestStartedAt).toFixed(2);
                console.log(`[${formatTimestamp()}] [Proxy:Player:PATCH] ${pathname} -> ${response.status} (${took}ms)`);
            }
            return response;
        }

        const targetNode = pathname.startsWith("/v4/sessions") ? this.getPlaybackNode(pathname) : this.nodePool.getDefaultNode();
        const response = await this.forwardGenericRequest(req, targetNode, url);
        if (this.config.logging.logRoutes) {
            const took = (performance.now() - requestStartedAt).toFixed(2);
            console.log(`[${formatTimestamp()}] [Proxy:REST] ${req.method} ${pathname} -> ${response.status} (${took}ms)`);
        }
        return response;
    }

    private healthSnapshot() {
        const cacheReady = !this.config.dragonfly.enabled || this.cache.isConnected;
        const node = this.nodePool.getHealthSnapshot()[this.nodePool.getDefaultNode().id];
        // The last probe counts, not only the failure threshold.
        const nodeReady = node ? node.isHealthy && !node.error : true;
        return {
            status: cacheReady && nodeReady ? "ok" : "degraded",
            ready: true,
            cacheReady,
            nodeReady,
            uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
        };
    }

    private statsSnapshot() {
        return {
            status: "ok",
            runtime: "Bun",
            uptimeSeconds: Math.floor((Date.now() - this.startTime) / 1000),
            cacheConnected: this.cache.isConnected,
            cacheStats: this.cache.stats,
            proxyStats: this.runtimeStats,
            inFlightLoadRequests: this.inFlightLoads.size,
            connectedEventHubClients: this.eventHub.connectedClientCount,
            configuredUpstreams: Object.keys(this.config.upstreams),
            circuitBreakers: this.circuitSnapshot(),
            sources: this.sourceStats.snapshot(),
            remappingEnabled: this.config.remapping.enabled,
        };
    }

    public getConfigSnapshot(): Record<string, any> {
        const sanitizedUpstreams: Record<string, any> = {};
        for (const [name, node] of Object.entries(this.config.upstreams)) {
            sanitizedUpstreams[name] = {
                id: node.id,
                url: node.url,
                wsUrl: node.wsUrl,
                priority: node.priority,
                enabled: node.enabled !== false,
                encodingScope: node.encodingScope,
                requestTimeoutMs: node.requestTimeoutMs,
                failureThreshold: node.failureThreshold,
                circuitBreakerResetMs: node.circuitBreakerResetMs,
                hasPassword: Boolean(node.password),
            };
        }

        return {
            server: {
                port: this.config.server.port,
                host: this.config.server.host,
                primaryPlaybackNode: this.config.server.primaryPlaybackNode || "default",
                playerRouting: this.config.server.playerRouting || [],
                upstreamRequestTimeoutMs: this.config.server.upstreamRequestTimeoutMs,
                forwardTimeoutMs: this.forwardTimeoutMs(),
                maxLoadResultBytes: this.config.server.maxLoadResultBytes,
                maxInFlightRequests: this.config.server.maxInFlightRequests,
                searchBudgetMs: this.config.server.searchBudgetMs ?? 6000,
                linkBudgetMs: this.config.server.linkBudgetMs ?? 8000,
            },
            dragonfly: {
                enabled: this.config.dragonfly.enabled,
                url: this.config.dragonfly.url,
                keyPrefix: this.config.dragonfly.keyPrefix,
                searchTtlSeconds: this.config.dragonfly.searchTtlSeconds,
                trackTtlSeconds: this.config.dragonfly.trackTtlSeconds,
                lyricsTtlSeconds: this.config.dragonfly.lyricsTtlSeconds,
                fallbackTtlSeconds: this.config.dragonfly.fallbackTtlSeconds ?? 600,
                playlistTtlSeconds: this.config.dragonfly.playlistTtlSeconds ?? 21_600,
                fuzzySearchEnabled: this.config.dragonfly.fuzzySearchEnabled,
                fuzzySearchThreshold: this.config.dragonfly.fuzzySearchThreshold,
                maxCachedEntries: this.config.dragonfly.maxCachedEntries,
            },
            remapping: {
                enabled: this.config.remapping.enabled,
                deezerYtmBridgeEnabled: this.config.remapping.deezerYtmBridgeEnabled !== false,
                searchReRankingEnabled: this.config.remapping.searchReRankingEnabled !== false,
                maskSourceToRequested: this.config.remapping.maskSourceToRequested !== false,
                routeLearning: this.config.remapping.routeLearning !== false,
                routeLearningTtlSeconds: this.config.remapping.routeLearningTtlSeconds,
                maxRecursionDepth: this.config.remapping.maxRecursionDepth,
                preRequestRuleCount: this.config.remapping.preRequest?.length || 0,
                postRequestRuleCount: this.config.remapping.postRequestOnFail?.length || 0,
            },
            upstreams: sanitizedUpstreams,
            logging: this.config.logging,
        };
    }

    private async handleConfigUpdate(req: Request): Promise<Response> {
        let body: RuntimeConfigUpdateRequest;
        try {
            body = await req.json();
        } catch {
            return Response.json({ error: "Invalid JSON request body" }, { status: 400 });
        }

        const mode = body.mode || "temporary";
        const { deepMerge, validateConfig, saveConfigOverwrites } = await import("../config");

        try {
            const updatedConfig = validateConfig(deepMerge(this.config, body as any));
            this.updateConfig(updatedConfig);
            this.router.updateConfig(updatedConfig);
            if (this.onConfigUpdated) {
                this.onConfigUpdated(updatedConfig);
            }

            if (mode === "permanent") {
                await saveConfigOverwrites(body as any);
                console.log(`[${formatTimestamp()}] [Proxy:Config:PERM] Saved permanent configuration overrides to config.overwrites.ts`);
            } else {
                console.log(`[${formatTimestamp()}] [Proxy:Config:TEMP] Applied temporary runtime configuration overrides`);
            }

            return Response.json({
                success: true,
                mode,
                message: mode === "permanent"
                    ? "Configuration updated and saved permanently to config.overwrites.ts"
                    : "Configuration updated temporarily in runtime memory",
                config: this.getConfigSnapshot(),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return Response.json({ error: `Config update failed: ${message}` }, { status: 400 });
        }
    }

    private async handleConfigReset(): Promise<Response> {
        const { loadConfig, clearConfigOverwrites } = await import("../config");
        try {
            await clearConfigOverwrites();
            const reloaded = await loadConfig();
            this.updateConfig(reloaded);
            this.router.updateConfig(reloaded);
            if (this.onConfigUpdated) {
                this.onConfigUpdated(reloaded);
            }
            console.log(`[${formatTimestamp()}] [Proxy:Config:RESET] Reverted configuration to base config.ts`);
            return Response.json({
                success: true,
                message: "Configuration reset to base config.ts and overrides cleared",
                config: this.getConfigSnapshot(),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return Response.json({ error: `Config reset failed: ${message}` }, { status: 500 });
        }
    }

    private authenticate(req: Request, pathname: string): Response | null {
        if (!this.config.server.password) return null;
        if (req.headers.get("authorization") === this.config.server.password) return null;
        console.warn(`[${formatTimestamp()}] [Proxy:Auth:FAIL] Unauthorized request to ${pathname}`);
        return Response.json({
            timestamp: Date.now(),
            status: 401,
            error: "Unauthorized",
            message: "Invalid authorization password",
            path: pathname,
        }, { status: 401 });
    }

    private async handleCoalescedLoad(req: Request, url: URL, requestStartedAt: number): Promise<ProxyResult> {
        const cacheKey = Array.from(url.searchParams.entries())
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([key, value]) => `${key}=${value}`)
            .join("&");
        const identifier = url.searchParams.get("identifier");
        const measure = (result: ProxyResult) => {
            const kind = result.headers?.["X-Proxy-Cache"] === "HIT" ? "hit" : "miss";
            if (identifier) this.sourceStats.latency(identifier, kind, performance.now() - requestStartedAt);
        };
        const existing = this.inFlightLoads.get(cacheKey);
        if (existing) {
            this.runtimeStats.coalescedRequests++;
            const result = await existing;
            measure(result);
            if (identifier) this.recordCoalescedTrace(identifier, result, requestStartedAt);
            return { ...result, headers: { ...result.headers, "X-Proxy-Coalesced": "HIT" } };
        }

        const maxInFlight = this.config.server.maxInFlightRequests ?? 1000;
        if (this.inFlightLoads.size >= maxInFlight) {
            this.runtimeStats.rejectedRequests++;
            return {
                data: buildErrorResult("Proxy is at its in-flight request limit", "fault"),
                status: 503,
                headers: { "Retry-After": "1" },
            };
        }

        const promise = this.resolveLoadTracks(req, url, requestStartedAt);
        this.inFlightLoads.set(cacheKey, promise);
        try {
            const result = await promise;
            measure(result);
            return result;
        } finally {
            if (this.inFlightLoads.get(cacheKey) === promise) this.inFlightLoads.delete(cacheKey);
        }
    }

    private recordCoalescedTrace(identifier: string, result: ProxyResult, requestStartedAt: number): void {
        this.recordTrace({
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            rawIdentifier: identifier,
            finalIdentifier: identifier,
            category: classifyIdentifier(identifier),
            cacheStatus: "COALESCED",
            appliedRules: [],
            attempts: [],
            finalTarget: "coalesced",
            success: result.status < 400,
            status: result.status,
            durationMs: Math.round(performance.now() - requestStartedAt),
            resultSummary: this.summarizeLoadResult(result.data as LavalinkLoadResult),
        });
    }

    private async handlePrefetch(req: Request, requestStartedAt: number): Promise<Response> {
        let body: any;
        try {
            body = await req.json();
        } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }
        const rawList = Array.isArray(body?.identifiers)
            ? body.identifiers
            : typeof body?.identifier === "string"
                ? [body.identifier]
                : [];
        if (rawList.length === 0) {
            return Response.json({ error: "No identifiers provided for prefetch" }, { status: 400 });
        }
        const limit = Math.min(rawList.length, 50);
        const batch = rawList.slice(0, limit);
        const results = await Promise.all(
            batch.map(async (identifier: unknown) => {
                const trimmed = String(identifier || "").trim();
                if (!trimmed) return { identifier: trimmed, status: "skipped", cached: false };
                try {
                    const dummyUrl = new URL(`http://proxy/v4/loadtracks?identifier=${encodeURIComponent(trimmed)}`);
                    const dummyReq = new Request(dummyUrl, { headers: { authorization: this.config.server.password || "" } });
                    const res = await this.handleCoalescedLoad(dummyReq, dummyUrl, requestStartedAt);
                    return {
                        identifier: trimmed,
                        status: res.status === 200 ? "ok" : "error",
                        loadType: (res.data as any)?.loadType,
                        cached: res.headers?.["X-Proxy-Cache"] === "HIT",
                    };
                } catch (err) {
                    return { identifier: trimmed, status: "error", error: String(err), cached: false };
                }
            })
        );
        return Response.json({
            status: "ok",
            prefetched: results.length,
            results,
        });
    }

    private async handleClusterStats(req: Request, url: URL): Promise<Response> {
        const nodes = this.nodePool.getHealthyNodes(n => n.enabled !== false);
        if (nodes.length <= 1) {
            return this.forwardGenericRequest(req, this.nodePool.getDefaultNode(), url);
        }

        const timeoutMs = this.config.server.upstreamRequestTimeoutMs ?? 3500;
        const statPromises = nodes.map(async (node) => {
            try {
                const targetUrl = this.createUpstreamUrl(node, "/v4/stats");
                const res = await fetch(targetUrl, {
                    headers: {
                        Authorization: node.password || this.config.server.password,
                        Accept: "application/json",
                    },
                    redirect: "manual",
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (res.ok) {
                    return (await res.json()) as any;
                }
            } catch {}
            return null;
        });

        const settled = await Promise.all(statPromises);
        const stats = settled.filter(Boolean);

        if (stats.length === 0) {
            return this.forwardGenericRequest(req, this.nodePool.getDefaultNode(), url);
        }

        let totalPlayers = 0;
        let totalPlaying = 0;
        let maxUptime = 0;
        let memAllocated = 0;
        let memUsed = 0;
        let memFree = 0;
        let memReservable = 0;
        let totalCores = 0;
        let sumLavalinkLoad = 0;
        let sumSystemLoad = 0;
        let framesSent = 0;
        let framesNulled = 0;
        let framesDeficit = 0;
        let hasFrames = false;

        for (const s of stats) {
            totalPlayers += s.players || 0;
            totalPlaying += s.playingPlayers || 0;
            maxUptime = Math.max(maxUptime, s.uptime || 0);

            if (s.memory) {
                memAllocated += s.memory.allocated || 0;
                memUsed += s.memory.used || 0;
                memFree += s.memory.free || 0;
                memReservable += s.memory.reservable || 0;
            }

            if (s.cpu) {
                totalCores = Math.max(totalCores, s.cpu.cores || 0);
                sumLavalinkLoad += s.cpu.lavalinkLoad || 0;
                sumSystemLoad += s.cpu.systemLoad || 0;
            }

            if (s.frameStats) {
                hasFrames = true;
                framesSent += s.frameStats.sent || 0;
                framesNulled += s.frameStats.nulled || 0;
                framesDeficit += s.frameStats.deficit || 0;
            }
        }

        const count = stats.length;
        const aggregated: Record<string, any> = {
            players: totalPlayers,
            playingPlayers: totalPlaying,
            uptime: maxUptime,
            memory: {
                free: memFree,
                used: memUsed,
                allocated: memAllocated,
                reservable: memReservable,
            },
            cpu: {
                cores: totalCores,
                lavalinkLoad: count > 0 ? Number((sumLavalinkLoad / count).toFixed(4)) : 0,
                systemLoad: count > 0 ? Number((sumSystemLoad / count).toFixed(4)) : 0,
            },
        };

        if (hasFrames) {
            aggregated.frameStats = {
                sent: framesSent,
                nulled: framesNulled,
                deficit: framesDeficit,
            };
        }

        return Response.json(aggregated, {
            headers: { "X-Proxy-Cluster-Nodes": String(count) },
        });
    }

    private async handleDecodeTrack(req: Request, url: URL): Promise<Response> {
        const encodedTrack = url.searchParams.get("encodedTrack")?.trim();
        if (encodedTrack) {
            const cached = await this.cache.get("decoded", encodedTrack);
            if (cached) {
                return Response.json(cached, {
                    headers: { "X-Proxy-Cache": "HIT", "X-Proxy-Node": "cache" },
                });
            }
        }
        const decodeNode = this.nodePool.getNodeForDecode();
        const response = await this.forwardGenericRequest(req, decodeNode, url);
        if (response.ok && encodedTrack) {
            try {
                const cloned = response.clone();
                const json = await cloned.json();
                void this.cache.set("decoded", encodedTrack, json, this.config.dragonfly.trackTtlSeconds);
            } catch {
                // Ignore parse errors on decode caching
            }
        }
        return response;
    }

    private async handleDecodeTracks(req: Request, url: URL): Promise<Response> {
        let rawTracks: string[] = [];
        try {
            const body = await req.json();
            if (Array.isArray(body)) rawTracks = body;
        } catch {
            return Response.json({ error: "Invalid JSON array" }, { status: 400 });
        }

        if (rawTracks.length === 0) return Response.json([]);

        const results = Array.from<any>({ length: rawTracks.length });
        const missIndexes: number[] = [];
        const missTracks: string[] = [];

        await Promise.all(
            rawTracks.map(async (encodedTrack, index) => {
                if (typeof encodedTrack !== "string" || !encodedTrack) return;
                const cached = await this.cache.get("decoded", encodedTrack);
                if (cached) {
                    results[index] = cached;
                } else {
                    missIndexes.push(index);
                    missTracks.push(encodedTrack);
                }
            })
        );

        if (missTracks.length === 0) {
            return Response.json(results, { headers: { "X-Proxy-Cache": "HIT" } });
        }

        const decodeNode = this.nodePool.getNodeForDecode();
        try {
            const upstreamTarget = this.createUpstreamUrl(decodeNode, "/v4/decodetracks");
            const headers = new Headers(req.headers);
            headers.set("authorization", decodeNode.password || this.config.server.password);
            headers.set("content-type", "application/json");

            const response = await fetch(upstreamTarget, {
                method: "POST",
                headers,
                body: JSON.stringify(missTracks),
                redirect: "manual",
                signal: AbortSignal.timeout(this.forwardTimeoutMs()),
            });

            if (response.ok) {
                const upstreamResults = (await response.json()) as any[];
                if (Array.isArray(upstreamResults)) {
                    for (let i = 0; i < missIndexes.length; i++) {
                        const originalIndex = missIndexes[i];
                        const trackData = upstreamResults[i];
                        if (trackData) {
                            results[originalIndex] = trackData;
                            void this.cache.set("decoded", missTracks[i], trackData, this.config.dragonfly.trackTtlSeconds);
                        }
                    }
                }
                return Response.json(results, {
                    headers: { "X-Proxy-Cache": missIndexes.length < rawTracks.length ? "PARTIAL" : "MISS" },
                });
            }
        } catch (error) {
            console.error(`[${formatTimestamp()}] [Proxy:DecodeTracks:ERR] ${error instanceof Error ? error.message : error}`);
        }

        return this.forwardGenericRequest(req, decodeNode, url);
    }

    private extractPlayableTrack(loadResult: LavalinkLoadResult): LavalinkTrack | null {
        if (!loadResult) return null;
        if (loadResult.loadType === "track") {
            return loadResult.data?.encoded ? loadResult.data : null;
        }
        if (loadResult.loadType === "search") {
            return Array.isArray(loadResult.data) && loadResult.data.length > 0 && loadResult.data[0].encoded
                ? loadResult.data[0]
                : null;
        }
        if (loadResult.loadType === "playlist") {
            // The track the link points at, e.g. the video of `watch?v=…&list=…`.
            const tracks = loadResult.data?.tracks ?? [];
            const track = tracks[loadResult.data?.info?.selectedTrack ?? -1] ?? tracks[0];
            return track?.encoded ? track : null;
        }
        return null;
    }

    private async resolveTrackForDirectPlayback(
        rawIdentifier: string,
        requestStartedAt: number
    ): Promise<{ result: LavalinkLoadResult | null; cacheStatus: "HIT" | "MISS"; httpStatus: number }> {
        const cacheKey = `direct:${rawIdentifier}`;
        if (this.inFlightDirectPlaybacks.has(cacheKey)) return this.inFlightDirectPlaybacks.get(cacheKey)!;

        const promise = (async () => {
            const dummyUrl = new URL(`http://proxy/v4/loadtracks?identifier=${encodeURIComponent(rawIdentifier)}`);
            const dummyReq = new Request(dummyUrl, {
                headers: { authorization: this.config.server.password || "" },
            });
            const loadResult = await this.handleCoalescedLoad(dummyReq, dummyUrl, requestStartedAt);
            const data = loadResult.data as LavalinkLoadResult;
            const cacheHit = loadResult.headers?.["X-Proxy-Cache"] === "HIT";
            const cacheStatus: "HIT" | "MISS" = cacheHit ? "HIT" : "MISS";
            return {
                result: isLavalinkLoadResult(data) ? data : null,
                cacheStatus,
                httpStatus: loadResult.status,
            };
        })();

        this.inFlightDirectPlaybacks.set(cacheKey, promise);
        try {
            return await promise;
        } finally {
            this.inFlightDirectPlaybacks.delete(cacheKey);
        }
    }

    private async handlePlayerUpdate(req: Request, url: URL, requestStartedAt: number): Promise<Response> {
        let bodyText = "";
        try {
            bodyText = await req.text();
        } catch {
            return Response.json({ error: "Failed to read request body" }, { status: 400 });
        }

        if (!bodyText || bodyText.trim() === "") {
            return this.forwardWithBody(req, this.nodePool.getDefaultNode(), url, bodyText);
        }

        let body: Record<string, any>;
        try {
            body = JSON.parse(bodyText);
        } catch {
            return Response.json({ error: "Invalid JSON body" }, { status: 400 });
        }

        let cacheStatus: "HIT" | "MISS" | "BYPASS" = "BYPASS";
        let resolvedTrackEncoded: string | null = null;

        if (body?.track && typeof body.track === "object") {
            const hasEncoded = typeof body.track.encoded === "string" && body.track.encoded.trim() !== "";
            const identifier = typeof body.track.identifier === "string" ? body.track.identifier.trim() : "";

            if (!hasEncoded && identifier) {
                const loadResult = await this.resolveTrackForDirectPlayback(identifier, requestStartedAt);
                if (loadResult.result) {
                    const playableTrack = this.extractPlayableTrack(loadResult.result);
                    if (playableTrack) {
                        resolvedTrackEncoded = playableTrack.encoded;
                        body.track.encoded = playableTrack.encoded;
                        // Lavalink refuses a track that carries both.
                        delete body.track.identifier;
                        cacheStatus = loadResult.cacheStatus;
                        if (!body.track.userData && playableTrack.userData) {
                            body.track.userData = playableTrack.userData;
                        }
                    } else {
                        return Response.json({
                            timestamp: Date.now(),
                            status: 404,
                            error: "Not Found",
                            message: `Direct playback resolving returned no playable tracks for identifier: ${identifier}`,
                            path: url.pathname,
                        }, { status: 404 });
                    }
                } else {
                    return Response.json({
                        timestamp: Date.now(),
                        status: loadResult.httpStatus || 502,
                        error: "Bad Gateway",
                        message: `Direct playback resolving failed for identifier: ${identifier}`,
                        path: url.pathname,
                    }, { status: loadResult.httpStatus || 502 });
                }
            }
        }

        const serialized = JSON.stringify(body);
        const upstreamResponse = await this.forwardWithBody(req, this.getPlaybackNode(url.pathname), url, serialized);

        if (resolvedTrackEncoded) {
            const headers = new Headers(upstreamResponse.headers);
            headers.set("X-Proxy-Direct-Playback", "RESOLVED");
            headers.set("X-Proxy-Cache", cacheStatus);
            return new Response(upstreamResponse.body, {
                status: upstreamResponse.status,
                headers,
            });
        }

        return upstreamResponse;
    }

    private async forwardWithBody(
        req: Request,
        targetNode: UpstreamNodeConfig,
        url: URL,
        bodyText: string
    ): Promise<Response> {
        try {
            const upstreamTarget = this.createUpstreamUrl(targetNode, url.pathname, url.search);
            const headers = new Headers(req.headers);
            headers.set("authorization", targetNode.password || this.config.server.password);
            headers.set("accept-encoding", "identity");
            for (const header of ["host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) {
                headers.delete(header);
            }

            const response = await fetch(upstreamTarget, {
                method: req.method,
                headers,
                body: bodyText,
                redirect: "manual",
                signal: AbortSignal.timeout(this.forwardTimeoutMs()),
            });

            const responseHeaders = new Headers(response.headers);
            for (const header of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) {
                responseHeaders.delete(header);
            }
            return new Response(response.body, { status: response.status, headers: responseHeaders });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[${formatTimestamp()}] [Proxy:REST:ERR] ${req.method} ${url.pathname}: ${message}`);
            return Response.json({ error: `Bad Gateway: ${message}` }, { status: 502 });
        }
    }

    private async resolveLoadTracks(req: Request, url: URL, requestStartedAt: number): Promise<ProxyResult> {
        const rawIdentifier = url.searchParams.get("identifier")?.trim() ?? "";
        if (!rawIdentifier) {
            return { data: { error: "Missing identifier parameter" }, status: 400 };
        }

        const traceId = `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const cascadeAttempts: CascadeAttemptTrace[] = [];
        const playbackEncodingScope = this.encodingScope(this.nodePool.getDefaultNode());
        const rawCategory = classifyIdentifier(rawIdentifier);
        // One limit for everything this request asks for: the client stops waiting at its own.
        const deadline = requestStartedAt + (rawCategory === "search"
            ? this.config.server.searchBudgetMs ?? 6000
            : this.config.server.linkBudgetMs ?? 8000);
        const sent = new Map<string, Awaited<ReturnType<HttpProxyHandler["loadFromUpstream"]>>>();
        let sawEmpty = false;
        let sawFailure = false;

        const initialCached = await this.cache.get(rawCategory, rawIdentifier, playbackEncodingScope) as LavalinkLoadResult | null;
        if (initialCached && this.isValidLoadResult(initialCached)) {
            const took = (performance.now() - requestStartedAt).toFixed(2);
            if (this.config.logging.logHits) {
                console.log(`[${formatTimestamp()}] [Proxy:Cache:HIT] ${rawCategory} "${rawIdentifier}" (${took}ms)`);
            }
            this.recordTrace({
                id: traceId,
                timestamp: Date.now(),
                rawIdentifier,
                finalIdentifier: rawIdentifier,
                category: rawCategory,
                cacheStatus: "HIT",
                appliedRules: [],
                attempts: [],
                finalTarget: "cache",
                success: true,
                status: 200,
                durationMs: Math.round(performance.now() - requestStartedAt),
                resultSummary: this.summarizeLoadResult(initialCached),
            });
            return {
                data: initialCached,
                status: 200,
                headers: { "X-Proxy-Cache": "HIT", "X-Proxy-Node": "cache" },
            };
        }

        let remappedCached: LavalinkLoadResult | null = null;
        const preResult = await this.router.applyPreRequest(rawIdentifier);
        let currentIdentifier = preResult.transformedIdentifier;
        let targetNode = preResult.targetNode;
        let appliedRules: string[] = preResult.appliedRules.map((r) => r.name || "unnamed");
        let isEventHub = false;
        let isInProcess = false;
        let handlerName: string | undefined;
        let attemptTimeoutMs: number | undefined;
        let attemptEncodingScope: string | undefined = this.encodingScope(targetNode);

        if (preResult.isRemapped && currentIdentifier !== rawIdentifier) {
            remappedCached = await this.cache.get(preResult.cacheCategory, currentIdentifier, attemptEncodingScope) as LavalinkLoadResult | null;
            if (remappedCached && this.isValidLoadResult(remappedCached)) {
                const took = (performance.now() - requestStartedAt).toFixed(2);
                if (this.config.logging.logHits) {
                    console.log(`[${formatTimestamp()}] [Proxy:Cache:HIT:Remapped] ${preResult.cacheCategory} "${currentIdentifier}" (for "${rawIdentifier}") (${took}ms)`);
                }
                await this.cache.set(rawCategory, rawIdentifier, remappedCached, this.resultTtl(remappedCached, false), playbackEncodingScope);
                this.recordTrace({
                    id: traceId,
                    timestamp: Date.now(),
                    rawIdentifier,
                    finalIdentifier: currentIdentifier,
                    category: rawCategory,
                    cacheStatus: "HIT",
                    appliedRules,
                    attempts: [],
                    finalTarget: "cache",
                    success: true,
                    status: 200,
                    durationMs: Math.round(performance.now() - requestStartedAt),
                    resultSummary: this.summarizeLoadResult(remappedCached),
                });
                return {
                    data: remappedCached,
                    status: 200,
                    headers: { "X-Proxy-Cache": "HIT", "X-Proxy-Node": "cache" },
                };
            }
        }

        if (this.config.logging.logMisses) {
            console.log(`[${formatTimestamp()}] [Proxy:Cache:MISS] ${rawCategory} "${rawIdentifier}"`);
        }

        let usedLearnedFastPath = false;
        if (this.config.remapping.routeLearning !== false) {
            const learned = await this.cache.getLearnedRoute(rawIdentifier, playbackEncodingScope);
            const learnedNode = learned ? this.nodePool.getNodeByName(learned.targetNodeName) : undefined;
            const learnedEncodingScope = learned?.encodingScope || (learnedNode ? this.encodingScope(learnedNode) : undefined);
            if (learned && learnedEncodingScope === playbackEncodingScope &&
                ((learnedNode && learnedNode.enabled !== false) || learned.isEventHub || learned.isInProcess)) {
                currentIdentifier = learned.transformedIdentifier;
                targetNode = learnedNode ?? targetNode;
                isEventHub = learned.isEventHub;
                isInProcess = learned.isInProcess;
                handlerName = learned.handlerName;
                attemptEncodingScope = learnedEncodingScope;
                usedLearnedFastPath = true;
                if (this.config.logging.logRoutes) {
                    console.log(`[${formatTimestamp()}] [Proxy:RouteLearning:HIT] "${rawIdentifier}" fast-routed to ${learned.targetNodeName} as "${currentIdentifier}"`);
                }
            } else if (learned && learnedEncodingScope !== playbackEncodingScope) {
                await this.cache.delLearnedRoute(rawIdentifier, playbackEncodingScope);
            }
        }

        // Intelligent Search Bridge: on dzsearch: or spsearch: queries (when NodeLink not active),
        // route through YTM for popularity-ranked metadata, then resolve Deezer
        const lowerRaw = rawIdentifier.toLowerCase();
        const isDzSearch = lowerRaw.startsWith("dzsearch:");
        const isSpSearch = lowerRaw.startsWith("spsearch:");
        const isNodeLinkEnabled = (this.nodePool.hasCapability("nodelink") || Boolean(this.config.upstreams.nodelink_node?.enabled)) &&
            process.env.UPSTREAM_NODELINK_ENABLED === "true";

        if (
            this.config.remapping.deezerYtmBridgeEnabled !== false &&
            (isDzSearch || (isSpSearch && !isNodeLinkEnabled)) &&
            !usedLearnedFastPath
        ) {
            const bridgeStart = performance.now();
            const bridgeTarget = this.nodePool.getDefaultNode();
            const bridge = await resolveYtmToDeezerBridge(rawIdentifier, async (id) => {
                if (!this.canAttempt(bridgeTarget, id)) {
                    this.runtimeStats.circuitBreakerRejects++;
                    return null;
                }
                const up = await this.loadFromUpstream(req, url, bridgeTarget, id, deadline);
                sent.set(`${bridgeTarget.id}\n${id}`, up);
                return up.data;
            }, { durationToleranceMs: this.config.remapping.bridgeDurationToleranceMs });

            if (bridge.success && bridge.result && this.isValidLoadResult(bridge.result)) {
                if (bridge.finalTarget !== "deezer") this.sourceStats.count(rawIdentifier, "fallbacks");
                let resultData = bridge.result;
                const totalDuration = Math.round(performance.now() - requestStartedAt);
                const bridgeDuration = Math.round(performance.now() - bridgeStart);

                // Source Masking ("Source Illusion")
                const maskEnabled = this.config.remapping.maskSourceToRequested !== false;
                resultData = applySourceMasking(resultData, rawIdentifier, maskEnabled);

                // Cache the raw identifier, and the targeted Deezer query only if Deezer answered it
                const ttl = this.resultTtl(resultData, bridge.finalTarget !== "deezer");
                await Promise.all([
                    this.cache.set(rawCategory, rawIdentifier, resultData, ttl, playbackEncodingScope),
                    bridge.finalTarget === "deezer" && bridge.intermediateQuery && this.sameMasking(rawIdentifier, bridge.intermediateQuery)
                        ? this.cache.set(classifyIdentifier(bridge.intermediateQuery), bridge.intermediateQuery, resultData, ttl, playbackEncodingScope)
                        : Promise.resolve(),
                ]);

                const summary = this.summarizeLoadResult(resultData);
                if (this.config.logging.logRoutes) {
                    console.log(`[${formatTimestamp()}] [Proxy:Bridge] "${rawIdentifier}" resolved via ${bridge.finalTarget} (from ${bridge.bridgedFrom} -> ${bridge.intermediateQuery || 'direct'}) in ${bridgeDuration}ms -> "${summary?.title || ''}" by "${summary?.author || ''}"`);
                }

                const originalReqSource = isSpSearch ? "spotify" : "deezer";

                const trace: RoutingTrace = {
                    id: traceId,
                    timestamp: Date.now(),
                    rawIdentifier,
                    finalIdentifier: bridge.intermediateQuery || rawIdentifier,
                    category: rawCategory,
                    cacheStatus: "MISS",
                    appliedRules: [isSpSearch ? "spotifyYtmBridge" : "deezerYtmBridge", ...appliedRules],
                    attempts: [
                        {
                            attempt: 1,
                            target: "ytm_search",
                            identifier: bridge.bridgedFrom,
                            durationMs: Math.round(bridgeDuration / 2),
                            status: 200,
                            success: true,
                            loadType: "search",
                        },
                        {
                            attempt: 2,
                            target: bridge.finalTarget === "deezer" ? "lavalink_deezer" : "lavalink_ytm_fallback",
                            identifier: bridge.intermediateQuery || rawIdentifier,
                            durationMs: Math.round(bridgeDuration / 2),
                            status: 200,
                            success: true,
                            loadType: resultData.loadType,
                        },
                    ],
                    finalTarget: bridge.finalTarget,
                    success: true,
                    status: 200,
                    durationMs: totalDuration,
                    bridgeFlow: {
                        bridgedFrom: bridge.bridgedFrom,
                        intermediateQuery: bridge.intermediateQuery,
                        intermediateResult: bridge.intermediateResultTitle,
                        finalTarget: bridge.finalTarget,
                        isSourceMasked: maskEnabled,
                        originalSource: originalReqSource,
                        actualSource: bridge.finalTarget,
                    },
                    resultSummary: summary,
                };
                this.recordTrace(trace);

                return {
                    data: resultData,
                    status: 200,
                    headers: {
                        "X-Proxy-Cache": "MISS",
                        "X-Proxy-Node": bridge.finalTarget,
                        "X-Proxy-Bridge": "ytm-deezer",
                        "X-Proxy-Resolved-Identifier": encodeURIComponent(bridge.intermediateQuery || rawIdentifier).slice(0, 512),
                    },
                };
            }
        }

        const maxDepth = Math.max(1, this.config.remapping.maxRecursionDepth || 4);
        const usedRuleNames = new Set<string>();
        let lastResponseData: LavalinkLoadResult | null = null;
        let lastHttpStatus = 502;
        let failure: FallbackFailureContext = {
            originalIdentifier: rawIdentifier,
            message: "",
            isEmpty: false,
        };
        let attempt = 0;

        while (attempt < maxDepth && performance.now() < deadline) {
            attempt++;
            let resultData: LavalinkLoadResult | null = null;
            let attemptSucceeded = false;
            const attemptStart = performance.now();
            const targetName = isEventHub ? `eventhub:${handlerName}` : isInProcess ? `inprocess:${handlerName}` : targetNode.id;

            if (this.config.logging.logRoutes) {
                console.log(`[${formatTimestamp()}] [Proxy:Cascade:${attempt}] Target: ${targetName} | Query: "${currentIdentifier}"`);
            }

            if (isEventHub && handlerName) {
                resultData = await this.eventHub.callHandler(handlerName, {
                    identifier: currentIdentifier,
                    originalIdentifier: rawIdentifier,
                    attempt,
                    lastError: failure.message,
                }, Math.min(attemptTimeoutMs ?? this.config.eventHub.defaultTimeoutMs, Math.max(1, deadline - performance.now())));
            } else if (isInProcess && handlerName) {
                resultData = await this.router.transformers.executeFallbackFunction(handlerName, currentIdentifier, {
                    rawIdentifier,
                    attempt,
                });
            } else if (!this.canAttempt(targetNode, currentIdentifier)) {
                failure = {
                    originalIdentifier: rawIdentifier,
                    message: `Circuit breaker open for ${targetNode.id}`,
                    isEmpty: false,
                    httpStatus: 503,
                };
                this.runtimeStats.circuitBreakerRejects++;
            } else {
                // The bridge may already have asked exactly this; its answer stands.
                const upstream = sent.get(`${targetNode.id}\n${currentIdentifier}`) ??
                    await this.loadFromUpstream(req, url, targetNode, currentIdentifier, deadline);
                sent.set(`${targetNode.id}\n${currentIdentifier}`, upstream);
                resultData = upstream.data;
                lastHttpStatus = upstream.status;
                failure = upstream.failure;
            }

            if (resultData && !isLavalinkLoadResult(resultData)) {
                resultData = null;
                failure = {
                    originalIdentifier: rawIdentifier,
                    message: `Invalid Lavalink load result from ${targetName}`,
                    isEmpty: false,
                    httpStatus: 502,
                };
                lastHttpStatus = 502;
            }

            if (resultData && isLavalinkLoadResult(resultData)) {
                attemptSucceeded = this.isValidLoadResult(resultData);
                if (!attemptSucceeded) {
                    const isEmptyResult = resultData.loadType === "empty" ||
                        (resultData.loadType === "search" && resultData.data.length === 0) ||
                        (resultData.loadType === "playlist" && resultData.data.tracks.length === 0);
                    const loadType = resultData.loadType === "error" ? "error" : isEmptyResult ? "empty" : undefined;
                    failure = {
                        originalIdentifier: rawIdentifier,
                        message: resultData.loadType === "error"
                            ? resultData.data.message
                            : isEmptyResult ? failure.message || "Empty track result" : "Backend returned non-playable encoded tracks",
                        isEmpty: isEmptyResult,
                        httpStatus: lastHttpStatus,
                        loadType,
                    };

                    if (isEmptyResult && resultData.loadType !== "empty") {
                        resultData = buildEmptyResult();
                    } else if (resultData.loadType !== "empty" && resultData.loadType !== "error") {
                        resultData = null;
                    }
                }
            }

            if (attemptSucceeded && attemptEncodingScope !== playbackEncodingScope) {
                attemptSucceeded = false;
                resultData = null;
                failure = {
                    originalIdentifier: rawIdentifier,
                    message: `Encoding scope ${attemptEncodingScope} is incompatible with playback scope ${playbackEncodingScope}`,
                    isEmpty: false,
                    httpStatus: 502,
                };
                lastHttpStatus = 502;
            }

            if (resultData?.loadType === "empty") sawEmpty = true;
            else if (resultData?.loadType === "error" || (!resultData && !isEventHub && !isInProcess)) sawFailure = true;

            const attemptDuration = Math.round(performance.now() - attemptStart);
            cascadeAttempts.push({
                attempt,
                target: targetName,
                identifier: currentIdentifier,
                durationMs: attemptDuration,
                status: lastHttpStatus,
                success: attemptSucceeded,
                loadType: (resultData as any)?.loadType,
                error: attemptSucceeded ? undefined : failure.message,
            });

            if (attemptSucceeded && resultData) {
                // Mid-Request Search Algorithm Optimization (re-rank cover/tribute/remix noise)
                if (
                    this.config.remapping.searchReRankingEnabled !== false &&
                    resultData.loadType === "search"
                ) {
                    // A link that fell back to a search is ranked against that search, not its address.
                    const rankQuery = classifyIdentifier(rawIdentifier) === "search" ? rawIdentifier : currentIdentifier;
                    const reRank = optimizeSearchOrder(rankQuery, resultData);
                    if (reRank.reOrdered) {
                        resultData = reRank.result;
                        if (reRank.topTrackChanged && this.config.logging.logRoutes) {
                            const newTop = this.summarizeLoadResult(resultData);
                            console.log(`[${formatTimestamp()}] [Proxy:ReRank] Optimized search order for "${rawIdentifier}" -> Promoted top track: "${newTop?.title || ''}" by "${newTop?.author || ''}"`);
                        }
                    }
                }

                // Source Masking ("Source Illusion")
                const maskEnabled = this.config.remapping.maskSourceToRequested !== false;
                resultData = applySourceMasking(resultData, rawIdentifier, maskEnabled);

                const currentCategory = classifyIdentifier(currentIdentifier);
                const isFallback = usedRuleNames.size > 0 ||
                    (usedLearnedFastPath && currentIdentifier !== preResult.transformedIdentifier);
                const ttl = this.resultTtl(resultData, isFallback);
                await Promise.all([
                    this.cache.set(rawCategory, rawIdentifier, resultData, ttl, playbackEncodingScope),
                    // A fallback is kept only for the request that needed it.
                    rawIdentifier === currentIdentifier || isFallback || !this.sameMasking(rawIdentifier, currentIdentifier)
                        ? Promise.resolve()
                        : this.cache.set(currentCategory, currentIdentifier, resultData, ttl, playbackEncodingScope),
                ]);

                if (this.config.remapping.routeLearning !== false && !usedLearnedFastPath && (attempt > 1 || preResult.isRemapped)) {
                    const targetNodeName = Object.keys(this.config.upstreams).find(
                        (name) => this.config.upstreams[name] === targetNode || this.config.upstreams[name].url === targetNode.url
                    ) ?? "default";
                    await this.cache.setLearnedRoute(rawIdentifier, {
                        targetNodeName,
                        transformedIdentifier: currentIdentifier,
                        cacheCategory: currentCategory,
                        isEventHub,
                        isInProcess,
                        handlerName,
                        encodingScope: attemptEncodingScope,
                        learnedAt: Date.now(),
                        attemptsSaved: Math.max(1, attempt - 1),
                    }, Math.min(this.config.remapping.routeLearningTtlSeconds ?? 1800, ttl ?? Number.MAX_SAFE_INTEGER), playbackEncodingScope);
                }

                const totalDuration = Math.round(performance.now() - requestStartedAt);
                const summary = this.summarizeLoadResult(resultData);
                if (this.config.logging.logRoutes) {
                    const desc = summary?.title ? `"${summary.title}" (${summary.trackCount || 1} track(s))` : `${resultData.loadType}`;
                    console.log(`[${formatTimestamp()}] [Proxy:Success] "${rawIdentifier}" resolved via ${targetName} in ${totalDuration}ms -> ${desc}`);
                }

                this.recordTrace({
                    id: traceId,
                    timestamp: Date.now(),
                    rawIdentifier,
                    finalIdentifier: currentIdentifier,
                    category: currentCategory,
                    cacheStatus: "MISS",
                    appliedRules,
                    attempts: cascadeAttempts,
                    finalTarget: targetName,
                    success: true,
                    status: 200,
                    durationMs: totalDuration,
                    resultSummary: summary,
                });

                return {
                    data: resultData,
                    status: 200,
                    headers: {
                        "X-Proxy-Cache": "MISS",
                        "X-Proxy-Node": targetName,
                        "X-Proxy-Attempts": String(attempt),
                        "X-Proxy-Resolved-Identifier": encodeURIComponent(currentIdentifier).slice(0, 512),
                        ...(usedLearnedFastPath ? { "X-Proxy-Learned-Route": "HIT" } : {}),
                    },
                };
            }

            if (usedLearnedFastPath && attempt === 1) {
                await this.cache.delLearnedRoute(rawIdentifier, playbackEncodingScope);
                currentIdentifier = preResult.transformedIdentifier;
                targetNode = preResult.targetNode;
                isEventHub = false;
                isInProcess = false;
                handlerName = undefined;
                attemptTimeoutMs = undefined;
                attemptEncodingScope = this.encodingScope(targetNode);
                usedLearnedFastPath = false;
            }

            lastResponseData = resultData;
            // A rule that would ask a node the same thing again is passed over.
            let fallback = await this.beforeDeadline(this.router.getNextFallback(currentIdentifier, failure, usedRuleNames), deadline);
            while (fallback && !fallback.isEventHub && !fallback.isInProcess && sent.has(`${fallback.targetNode.id}\n${fallback.nextIdentifier}`)) {
                usedRuleNames.add(fallback.rule.name);
                fallback = await this.beforeDeadline(this.router.getNextFallback(currentIdentifier, failure, usedRuleNames), deadline);
            }
            if (!fallback) {
                if (this.config.logging.logFallbacks) {
                    console.log(`[${formatTimestamp()}] [Proxy:Fallback:End] No more fallback rules match for "${currentIdentifier}" (attempts: ${attempt})`);
                }
                break;
            }

            if (this.config.logging.logFallbacks) {
                const nextTargetName = fallback.isEventHub ? `eventhub:${fallback.handlerName}` : fallback.targetNode.id;
                console.log(`[${formatTimestamp()}] [Proxy:Fallback:${attempt}] Triggered rule "${fallback.rule.name}" -> Next Target: ${nextTargetName} | Next Query: "${fallback.nextIdentifier}" (reason: ${failure.message || (failure.isEmpty ? "empty result" : "error")})`);
            }

            usedRuleNames.add(fallback.rule.name);
            this.sourceStats.count(rawIdentifier, "fallbacks");
            currentIdentifier = fallback.nextIdentifier;
            targetNode = fallback.targetNode;
            isEventHub = fallback.isEventHub;
            isInProcess = fallback.isInProcess;
            handlerName = fallback.handlerName;
            attemptTimeoutMs = fallback.timeoutMs;
            attemptEncodingScope = fallback.encodingScope;
        }

        const totalDuration = Math.round(performance.now() - requestStartedAt);
        const finalTargetName = targetNode?.id || "unknown";
        console.error(`[${formatTimestamp()}] [Proxy:Fail] "${rawIdentifier}" failed after ${attempt} attempts (${totalDuration}ms): ${failure.message}`);

        this.recordTrace({
            id: traceId,
            timestamp: Date.now(),
            rawIdentifier,
            finalIdentifier: currentIdentifier,
            category: classifyIdentifier(currentIdentifier),
            cacheStatus: "MISS",
            appliedRules,
            attempts: cascadeAttempts,
            finalTarget: finalTargetName,
            success: false,
            status: sawEmpty && !sawFailure ? 200 : lastHttpStatus || 502,
            durationMs: totalDuration,
            error: failure.message || `Proxy failed after ${attempt} attempts`,
        });

        // "Nobody has it" is an answer, not a fault.
        if (sawEmpty && !sawFailure) return { data: buildEmptyResult(), status: 200 };
        if (lastResponseData) return { data: lastResponseData, status: lastHttpStatus };
        return {
            data: buildErrorResult(`Proxy failed after ${attempt} attempts`, "fault", failure.message),
            status: 502,
        };
    }

    private async loadFromUpstream(
        req: Request,
        originalUrl: URL,
        targetNode: UpstreamNodeConfig,
        identifier: string,
        deadline: number = Number.POSITIVE_INFINITY
    ): Promise<{ data: LavalinkLoadResult | null; status: number; failure: FallbackFailureContext }> {
        const upstreamUrl = this.createUpstreamUrl(targetNode, "/v4/loadtracks");
        upstreamUrl.searchParams.set("identifier", identifier);
        originalUrl.searchParams.forEach((value, key) => {
            if (key !== "identifier") upstreamUrl.searchParams.set(key, value);
        });

        const nodeTimeoutMs = targetNode.requestTimeoutMs ?? this.config.server.upstreamRequestTimeoutMs ?? 3500;
        const timeoutMs = Math.max(1, Math.min(nodeTimeoutMs, Math.ceil(deadline - performance.now())));
        const maxBytes = this.config.server.maxLoadResultBytes ?? 8 * 1024 * 1024;
        try {
            const response = await fetch(upstreamUrl, {
                method: "GET",
                headers: {
                    Authorization: targetNode.password || this.config.server.password,
                    Accept: "application/json",
                    "Accept-Encoding": "identity",
                    "User-Agent": req.headers.get("user-agent") || "LavalinkDragonflyProxy/2",
                },
                redirect: "manual",
                signal: AbortSignal.timeout(timeoutMs),
            });
            const responseText = await this.readBoundedText(response, maxBytes);
            let data: LavalinkLoadResult | null = null;
            let invalidPayload = false;
            try {
                const parsed: unknown = JSON.parse(responseText);
                if (isLavalinkLoadResult(parsed)) data = parsed;
                else invalidPayload = true;
            } catch {
                invalidPayload = true;
            }

            // An unreadable answer to a good status is the node's fault; a 4xx is about the request.
            const nodeFailed = response.status >= 500 || (invalidPayload && response.ok);
            const slow = response.status === 408;
            this.recordOutcome(targetNode, identifier, nodeFailed ? "node" : slow ? "timeout" : "ok");
            if (invalidPayload || nodeFailed || slow || response.status === 429) this.runtimeStats.upstreamFailures++;

            const message = invalidPayload
                ? `Invalid Lavalink load result from ${targetNode.id}`
                : data?.loadType === "error"
                    ? data.data.message
                    : response.ok ? "" : `HTTP ${response.status}: ${responseText.slice(0, 160)}`;
            const isEmpty = Boolean(data && (data.loadType === "empty" || (data.loadType === "search" && data.data.length === 0)));
            return {
                data,
                status: response.status,
                failure: {
                    originalIdentifier: originalUrl.searchParams.get("identifier") ?? identifier,
                    message,
                    isEmpty,
                    httpStatus: response.status,
                    loadType: data?.loadType === "empty" || data?.loadType === "error" ? data.loadType : undefined,
                },
            };
        } catch (error) {
            this.runtimeStats.upstreamFailures++;
            const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
            // A call cut short by the request's deadline says nothing about the node.
            if (isTimeout && timeoutMs < nodeTimeoutMs) this.releaseProbe(targetNode, identifier);
            else this.recordOutcome(targetNode, identifier, isTimeout ? "timeout" : error instanceof ResponseTooLargeError ? "ok" : "node");
            if (isTimeout) {
                this.runtimeStats.upstreamTimeouts++;
                this.sourceStats.count(identifier, "timeouts");
            }
            const message = `${isTimeout ? "Timeout" : "Connection failure"} to ${targetNode.id}: ${error instanceof Error ? error.message : error}`;
            return {
                data: null,
                status: 502,
                failure: {
                    originalIdentifier: originalUrl.searchParams.get("identifier") ?? identifier,
                    message,
                    isEmpty: false,
                    httpStatus: isTimeout ? 408 : 502,
                },
            };
        }
    }

    private async readBoundedText(response: Response, maxBytes: number): Promise<string> {
        const declaredLength = Number(response.headers.get("content-length") || 0);
        if (declaredLength > maxBytes) throw new ResponseTooLargeError(`upstream response exceeds ${maxBytes} bytes`);
        if (!response.body) return "";

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let total = 0;
        let text = "";
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel("response too large");
                throw new ResponseTooLargeError(`upstream response exceeds ${maxBytes} bytes`);
            }
            text += decoder.decode(value, { stream: true });
        }
        return text + decoder.decode();
    }

    /**
     * How long a result may be served. A fallback stands in for a source that failed just now, and a
     * playlist changes; neither keeps the long default (undefined).
     */
    private resultTtl(result: LavalinkLoadResult, isFallback: boolean): number | undefined {
        if (isFallback) return this.config.dragonfly.fallbackTtlSeconds ?? 600;
        if (result.loadType === "playlist") return this.config.dragonfly.playlistTtlSeconds ?? 21_600;
        return undefined;
    }

    /**
     * Whether an answer masked for `rawIdentifier` may also be stored under `otherIdentifier`: not if a
     * later request for that one would be told it came from somewhere else.
     */
    private sameMasking(rawIdentifier: string, otherIdentifier: string): boolean {
        if (this.config.remapping.maskSourceToRequested === false) return true;
        const masked = extractRequestedSource(rawIdentifier);
        return masked === null || masked === extractRequestedSource(otherIdentifier);
    }

    private isValidLoadResult(data: unknown): data is LavalinkLoadResult {
        return isPlayableLoadResult(data);
    }

    private encodingScope(node: UpstreamNodeConfig): string {
        return node.encodingScope?.trim() || node.id;
    }

    /**
     * Limit for calls passed through to a node (player updates, lyrics, decoding). The load-attempt
     * timeouts are shorter so a fallback can follow; here the client is the one waiting.
     */
    private forwardTimeoutMs(): number {
        return this.config.server.forwardTimeoutMs ?? 10_000;
    }

    /**
     * The one place that builds a URL for a node. Host, port and credentials always come from the node:
     * the request only fills in path and query, so `//host/x` stays a path.
     */
    private createUpstreamUrl(targetNode: UpstreamNodeConfig, path: string, search = ""): URL {
        const url = new URL(targetNode.url);
        url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
        url.search = search;
        return url;
    }

    private circuitKey(node: UpstreamNodeConfig): string {
        return node.id || node.url;
    }

    private releaseProbe(node: UpstreamNodeConfig, identifier: string): void {
        for (const key of [this.circuitKey(node), this.sourceCircuitKey(node, identifier)]) {
            const state = this.circuits.get(key);
            if (state) state.halfOpenProbe = false;
        }
    }

    /** The promise's value, or null once the request's deadline has passed. */
    private async beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T | null> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                work,
                new Promise<null>((resolve) => {
                    timer = setTimeout(() => resolve(null), Math.max(0, deadline - performance.now()));
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    /** What a timeout is counted against: the search prefix or the link's host. */
    private sourceCircuitKey(node: UpstreamNodeConfig, identifier: string): string {
        return `${this.circuitKey(node)}|${sourceOf(identifier)}`;
    }

    private canAttempt(node: UpstreamNodeConfig, identifier: string): boolean {
        const states = [this.circuitKey(node), this.sourceCircuitKey(node, identifier)]
            .map((key) => this.circuits.get(key))
            .filter((state): state is CircuitState => Boolean(state && state.openUntil !== 0));
        if (states.some((state) => state.openUntil > Date.now() || state.halfOpenProbe)) return false;
        for (const state of states) state.halfOpenProbe = true;
        return true;
    }

    /**
     * "ok": the node answered, whatever it thought of the identifier. "node": no connection or a server
     * error. "timeout": this source was too slow, which says nothing about the node's other sources.
     */
    private recordOutcome(node: UpstreamNodeConfig, identifier: string, outcome: "ok" | "node" | "timeout"): void {
        const nodeKey = this.circuitKey(node);
        const sourceKey = this.sourceCircuitKey(node, identifier);
        if (outcome === "ok") {
            this.circuits.set(nodeKey, { consecutiveFailures: 0, openUntil: 0, halfOpenProbe: false });
            this.circuits.delete(sourceKey);
        } else if (outcome === "node") {
            this.recordCircuitFailure(node, nodeKey);
            const source = this.circuits.get(sourceKey);
            if (source) source.halfOpenProbe = false;
        } else {
            this.recordCircuitFailure(node, sourceKey);
            // A node probe that times out has failed too; left pending it would block the node for good.
            if (this.circuits.get(nodeKey)?.halfOpenProbe) this.recordCircuitFailure(node, nodeKey);
        }
    }

    private recordCircuitFailure(node: UpstreamNodeConfig, key: string): void {
        const state = this.circuits.get(key) ?? { consecutiveFailures: 0, openUntil: 0, halfOpenProbe: false };
        state.consecutiveFailures++;
        const threshold = node.failureThreshold ?? 5;
        if (state.halfOpenProbe || state.consecutiveFailures >= threshold) {
            state.openUntil = Date.now() + (node.circuitBreakerResetMs ?? 15_000);
            state.halfOpenProbe = false;
        }
        this.circuits.set(key, state);
        if (this.circuits.size > MAX_CIRCUITS) {
            // Only a source breaker may be forgotten ("node|source"); a node's own stays.
            const oldest = Array.from(this.circuits.keys()).find((candidate) => candidate.includes("|"));
            if (oldest) this.circuits.delete(oldest);
        }
    }

    private circuitSnapshot(): Record<string, { failures: number; openForMs: number }> {
        return Object.fromEntries(Array.from(this.circuits.entries()).map(([key, state]) => [key, {
            failures: state.consecutiveFailures,
            openForMs: Math.max(0, state.openUntil - Date.now()),
        }]));
    }

    private async forwardGenericRequest(req: Request, targetNode: UpstreamNodeConfig, url: URL): Promise<Response> {
        try {
            const upstreamTarget = this.createUpstreamUrl(targetNode, url.pathname, url.search);
            const headers = new Headers(req.headers);
            headers.set("authorization", targetNode.password || this.config.server.password);
            headers.set("accept-encoding", "identity");
            for (const header of ["host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) {
                headers.delete(header);
            }

            const isStreamingRoute = /^\/v4\/(?:trackstream|loadstream)/.test(url.pathname);
            const response = await fetch(upstreamTarget, {
                method: req.method,
                headers,
                body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
                redirect: "manual",
                signal: isStreamingRoute
                    ? req.signal
                    : AbortSignal.timeout(this.forwardTimeoutMs()),
            });

            const responseHeaders = new Headers(response.headers);
            for (const header of ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]) {
                responseHeaders.delete(header);
            }
            return new Response(response.body, { status: response.status, headers: responseHeaders });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error(`[${formatTimestamp()}] [Proxy:REST:ERR] ${req.method} ${url.pathname}: ${message}`);
            return Response.json({ error: `Bad Gateway: ${message}` }, { status: 502 });
        }
    }

    private toResponse(result: ProxyResult): Response {
        return new Response(JSON.stringify(result.data), {
            status: result.status,
            headers: { "Content-Type": "application/json; charset=utf-8", ...result.headers },
        });
    }
}
