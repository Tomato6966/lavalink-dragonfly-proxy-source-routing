import { describe, expect, it } from "bun:test";
import {
    calculateLevenshteinDistance,
    calculateSimilarity,
    canonicalizeCacheIdentifier,
    DragonflyCacheManager,
    normalizeSearchQuery,
} from "./index";
import { extractYouTubeVideoId } from "../transformers";

describe("cache key safety and fuzzy matching", () => {
    it("calculates exact and typo similarity", () => {
        const canonical = normalizeSearchQuery("dzsearch:sweet dreams are made of these").cleanQuery;
        const typo = normalizeSearchQuery("dzsearch:swwet dreams are nade of these").cleanQuery;
        expect(calculateLevenshteinDistance(canonical, typo)).toBe(2);
        expect(calculateSimilarity(canonical, typo)).toBeGreaterThanOrEqual(0.85);
    });

    it("does not collapse a materially different query", () => {
        const original = normalizeSearchQuery("dzsearch:sweet dreams are made of these").cleanQuery;
        const targeted = normalizeSearchQuery("dzsearch:sweet dreams are made of these by marilyn manson").cleanQuery;
        expect(calculateSimilarity(original, targeted)).toBeLessThan(0.7);
    });

    it("preserves case-sensitive direct identifiers", () => {
        expect(canonicalizeCacheIdentifier("track", "qeMFqkcPYcg"))
            .not.toBe(canonicalizeCacheIdentifier("track", "QEmFQKCpyCG"));
    });

    it("normalizes only search text and keeps source prefixes distinct", () => {
        expect(canonicalizeCacheIdentifier("search", "YTSEARCH:  Hello,   WORLD! ")).toBe("ytsearch:hello world");
        expect(normalizeSearchQuery("ytsearch:hello world").prefix).not.toBe(
            normalizeSearchQuery("dzsearch:hello world").prefix
        );
    });

    it("canonicalizes Spotify resource type and ID without network access", () => {
        const id = "4uLU6hMCjMI75M1A2tKUQC";
        expect(canonicalizeCacheIdentifier("track", `https://open.spotify.com/track/${id}?si=test`))
            .toBe(`spotify:track:${id}`);
    });

    it("extracts case-sensitive YouTube video IDs from supported URL formats", () => {
        const id = "qeMFqkcPYcg";
        expect(extractYouTubeVideoId(`https://music.youtube.com/watch?v=${id}`)).toBe(id);
        expect(extractYouTubeVideoId(`https://youtu.be/${id}`)).toBe(id);
        expect(extractYouTubeVideoId(`https://youtube.com/shorts/${id}`)).toBe(id);
    });

    it("bounds L1 memory and skips oversized serialized entries", async () => {
        const cache = new DragonflyCacheManager({
            enabled: false,
            url: "redis://127.0.0.1:6379",
            keyPrefix: "test",
            searchTtlSeconds: 60,
            trackTtlSeconds: 60,
            lyricsTtlSeconds: 60,
            maxCachedEntries: 0,
            memoryMaxEntries: 10,
            memoryMaxBytes: 64,
            maxEntryBytes: 64,
            memoryTtlSeconds: 5,
        });

        await cache.set("search", "ytsearch:oversized", "x".repeat(100));
        expect(cache.stats.oversizedSkips).toBe(1);
        expect(cache.stats.memoryEntries).toBe(0);

        await cache.set("search", "ytsearch:first", { value: "a".repeat(30) });
        await cache.set("search", "ytsearch:second", { value: "b".repeat(30) });
        expect(cache.stats.memoryEntries).toBeLessThanOrEqual(1);
        expect(cache.stats.memoryBytes).toBeLessThanOrEqual(64);
        expect(cache.stats.memoryEvictions).toBeGreaterThanOrEqual(1);
        await cache.close();
    });

    it("keeps the hot L1 cache active without a Dragonfly connection", async () => {
        const cache = new DragonflyCacheManager({
            enabled: false,
            url: "redis://127.0.0.1:6379",
            keyPrefix: "test",
            searchTtlSeconds: 60,
            trackTtlSeconds: 60,
            lyricsTtlSeconds: 60,
            maxCachedEntries: 0,
            memoryMaxEntries: 10,
            memoryTtlSeconds: 5,
        });
        await cache.set("search", "ytsearch:l1 cache", { cached: true }, undefined, "lavalink-main");

        expect(await cache.get("search", "ytsearch:l1 cache", "lavalink-main")).toEqual({ cached: true });
        expect(cache.stats.memoryHits).toBe(1);
        await cache.close();
    });
});

describe("only real Spotify identifiers get a Spotify key", () => {
    const id = "4uLU6hMCjMI75M1A2tKUQC";
    const key = (value: string) => canonicalizeCacheIdentifier("track", value);

    it("keeps links of other sites apart", () => {
        const links = [
            "https://www.deezer.com/en/album/302127",
            "https://www.deezer.com/en/album/999999",
            "https://www.deezer.com/en/track/831211",
            "https://www.deezer.com/en/track/831212",
            "https://soundcloud.com/a/sets/one",
            "https://soundcloud.com/a/sets/two",
            "https://cdn.one.test/album/1.mp3",
            "https://cdn.two.test/album/1.mp3",
            `https://example.com/track/${id}`,
            `https://open.spotify.com.example.com/track/${id}`,
        ];
        expect(links.map(key)).toEqual(links);
        expect(links.map(key)).not.toContain(`spotify:track:${id}`);
    });

    it("still merges the spellings of one Spotify resource", () => {
        for (const spelling of [
            `spotify:track:${id}`,
            `https://open.spotify.com/track/${id}?si=abc`,
            `https://open.spotify.com/track/${id}/`,
            `https://open.spotify.com/intl-de/track/${id}`,
            `https://open.spotify.com/embed/track/${id}`,
            `http://play.spotify.com/track/${id}`,
        ]) {
            expect(key(spelling)).toBe(`spotify:track:${id}`);
        }
        expect(key(`https://open.spotify.com/user/someone/playlist/${id}`)).toBe(`spotify:user:someone:playlist:${id}`);
    });

    it("writes under a new key version, so earlier colliding entries are not read", () => {
        const manager = new DragonflyCacheManager({
            enabled: false,
            url: "redis://127.0.0.1:1",
            keyPrefix: "test",
            searchTtlSeconds: 60,
            trackTtlSeconds: 60,
            lyricsTtlSeconds: 60,
            maxCachedEntries: 0,
        });
        expect((manager as any).formatKey("track", "x")).toStartWith("test:v4:");
        expect((manager as any).formatLearnedRouteKey("x")).toStartWith("test:v4:");
        expect((manager as any).lruIndexKey).toStartWith("test:v4:");
    });
});

describe("search keys keep what changes the meaning", () => {
    const key = (query: string) => canonicalizeCacheIdentifier("search", `ytsearch:${query}`);

    it("tells apart queries that differ in symbols, inner punctuation or vowel signs", () => {
        for (const [left, right] of [
            ["C++", "C#"],
            ["C++", "C"],
            ["!!!", "???"],
            ["कम", "काम"],
            ["P!nk", "Pnk"],
            ["-ing", "ing"],
            ["$uicideboy$", "uicideboy"],
        ]) {
            expect(key(left!)).not.toBe(key(right!));
        }
    });

    it("still collapses case, spacing and sentence punctuation", () => {
        expect(key("  Hello,   WORLD! ")).toBe("ytsearch:hello world");
        expect(key("Adele - Hello (Live)")).toBe(key("adele hello live"));
        expect(key('"Who are you?"')).toBe(key("who are you"));
    });
});
