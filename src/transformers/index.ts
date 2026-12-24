import type { LavalinkLoadResult } from "../types";
import { buildEmptyResult } from "../builders";

export * from "./searchReRanker";

/**
 * Extract YouTube Video ID from any YouTube / YouTube Music URL
 */
export function extractYouTubeVideoId(identifier: string): string | null {
    if (!identifier.startsWith("http://") && !identifier.startsWith("https://")) {
        return null;
    }
    try {
        const url = new URL(identifier);
        if (url.hostname.includes("youtu.be")) {
            const pathId = url.pathname.slice(1).split("/")[0].split("?")[0];
            if (pathId && /^[\w-]{11}$/.test(pathId)) return pathId;
        }
        if (url.hostname.includes("youtube.com")) {
            const v = url.searchParams.get("v");
            if (v && /^[\w-]{11}$/.test(v)) return v;
            if (url.pathname.startsWith("/shorts/") || url.pathname.startsWith("/embed/")) {
                const parts = url.pathname.split("/");
                const id = parts[2]?.split("?")[0];
                if (id && /^[\w-]{11}$/.test(id)) return id;
            }
        }
    } catch {}
    return null;
}

/**
 * Fetch official YouTube title via public oEmbed API (Fast, Free, No API Key needed)
 */
export async function fetchYouTubeOEmbedTitle(urlOrId: string): Promise<{ title: string; author: string } | null> {
    try {
        let videoUrl = urlOrId;
        if (!urlOrId.startsWith("http://") && !urlOrId.startsWith("https://")) {
            videoUrl = `https://www.youtube.com/watch?v=${urlOrId}`;
        }
        const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`;
        const res = await fetch(oembedUrl, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return null;
        const data = (await res.json()) as any;
        if (data.title) {
            const cleanTitle = data.title.replace(/^@/, "").trim();
            return { title: cleanTitle, author: data.author_name || "" };
        }
    } catch {}
    return null;
}

const YOUTUBE_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;
const SPOTIFY_LINK_HOSTS = /^(open|play)\.spotify\.com$/i;

/**
 * Remove known tracking parameters, each only where it is known to be one. Everything else stays byte
 * for byte: `list` and `index` select a playlist, and other hosts may sign their query.
 */
export function stripTrackingParameters(identifier: string): string {
    if (!identifier.startsWith("http://") && !identifier.startsWith("https://")) return identifier;
    let host: string;
    try {
        host = new URL(identifier).hostname;
    } catch {
        return identifier;
    }
    const isTracking = (name: string) =>
        /^utm_/i.test(name) ||
        name === "fbclid" ||
        (name === "si" && (YOUTUBE_HOSTS.test(host) || SPOTIFY_LINK_HOSTS.test(host))) ||
        (name === "pp" && YOUTUBE_HOSTS.test(host));

    const [, base, query, fragment] = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(identifier)!;
    if (!query) return identifier;
    const parts = query.slice(1).split("&");
    const kept = parts.filter((part) => !isTracking(part.split("=", 1)[0]!));
    if (kept.length === parts.length) return identifier;
    return base + (kept.length ? `?${kept.join("&")}` : "") + (fragment ?? "");
}

/**
 * In-Process Transformation and Fallback Function Registry
 */
export type QueryTransformerFn = (identifier: string, context?: Record<string, any>) => string | Promise<string>;
export type ResponseTransformerFn = (data: any, identifier: string, context?: Record<string, any>) => any | Promise<any>;
export type InProcessFallbackFn = (identifier: string, context?: Record<string, any>) => LavalinkLoadResult | Promise<LavalinkLoadResult>;

export class TransformerRegistry {
    private queryTransformers: Map<string, QueryTransformerFn> = new Map();
    private responseTransformers: Map<string, ResponseTransformerFn> = new Map();
    private fallbackFunctions: Map<string, InProcessFallbackFn> = new Map();

    constructor() {
        this.registerDefaultTransformers();
    }

    private registerDefaultTransformers(): void {
        // Strip tracking parameters from URLs
        this.registerQueryTransformer("cleanUrlTracking", stripTrackingParameters);

        // Force normalized ISRC
        this.registerQueryTransformer("normalizeIsrc", (identifier: string) => {
            if (identifier.includes("isrc:")) {
                const parts = identifier.split("isrc:");
                return `${parts[0]}isrc:${parts[1].replace(/[^a-zA-Z0-9]/g, "").toUpperCase()}`;
            }
            return identifier;
        });

        // Rewrite YouTube Music URLs to standard YouTube
        this.registerQueryTransformer("ytmToYoutube", (identifier: string) => {
            if (identifier.includes("music.youtube.com/watch?v=")) {
                return identifier.replace("music.youtube.com", "www.youtube.com");
            }
            return identifier;
        });

        // Convert YouTube URL to raw Lavalink track identifier (e.g. Fm9kbWFUXys) according to Lavalink spec
        this.registerQueryTransformer("youtubeUrlToIdentifier", (identifier: string) => {
            const videoId = extractYouTubeVideoId(identifier);
            if (videoId) {
                return videoId;
            }
            return identifier;
        });

        // Convert YouTube URL to accurate title-based search using official YouTube oEmbed metadata
        this.registerQueryTransformer("youtubeUrlToTitleSearch", async (identifier: string) => {
            const oembed = await fetchYouTubeOEmbedTitle(identifier);
            if (oembed && oembed.title) {
                return `ytsearch:${oembed.title}`;
            }
            const videoId = extractYouTubeVideoId(identifier);
            if (videoId) {
                return `ytsearch:${videoId}`;
            }
            return identifier;
        });

        // Convert YouTube URL to Deezer search by title
        this.registerQueryTransformer("youtubeUrlToDeezerSearch", async (identifier: string) => {
            const oembed = await fetchYouTubeOEmbedTitle(identifier);
            if (oembed && oembed.title) {
                return `dzsearch:${oembed.title}`;
            }
            return identifier;
        });

        // Convert YouTube URL to raw YouTube search query by videoId
        this.registerQueryTransformer("youtubeUrlToSearch", (identifier: string) => {
            const videoId = extractYouTubeVideoId(identifier);
            if (videoId) {
                return `ytsearch:${videoId}`;
            }
            return identifier;
        });

        // Safe empty response transformer
        this.registerResponseTransformer("safeEmptyResponse", (data: any) => {
            if (!data || typeof data !== "object") {
                return buildEmptyResult();
            }
            return data;
        });

    }

    public registerQueryTransformer(name: string, fn: QueryTransformerFn): void {
        this.queryTransformers.set(name, fn);
    }

    public registerResponseTransformer(name: string, fn: ResponseTransformerFn): void {
        this.responseTransformers.set(name, fn);
    }

    public registerFallbackFunction(name: string, fn: InProcessFallbackFn): void {
        this.fallbackFunctions.set(name, fn);
    }

    public async transformQuery(transformerName: string, identifier: string, context?: Record<string, any>): Promise<string> {
        const fn = this.queryTransformers.get(transformerName);
        if (!fn) return identifier;
        try {
            return await fn(identifier, context);
        } catch (err: any) {
            console.error(`[Transformer] Error in query transformer "${transformerName}":`, err?.message);
            return identifier;
        }
    }

    public async transformResponse(transformerName: string, data: any, identifier: string, context?: Record<string, any>): Promise<any> {
        const fn = this.responseTransformers.get(transformerName);
        if (!fn) return data;
        try {
            return await fn(data, identifier, context);
        } catch (err: any) {
            console.error(`[Transformer] Error in response transformer "${transformerName}":`, err?.message);
            return data;
        }
    }

    public async executeFallbackFunction(fnName: string, identifier: string, context?: Record<string, any>): Promise<LavalinkLoadResult | null> {
        const fn = this.fallbackFunctions.get(fnName);
        if (!fn) return null;
        try {
            return await fn(identifier, context);
        } catch (err: any) {
            console.error(`[Transformer] Error in fallback function "${fnName}":`, err?.message);
            return null;
        }
    }
}
