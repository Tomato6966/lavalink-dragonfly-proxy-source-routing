/** A link reaches the node as sent, and what the node answers keeps its order. Uses the example config's rules. */
import { afterEach, describe, expect, it } from "bun:test";
import { config as example } from "../../config.example";
import { HttpProxyHandler } from "./httpProxy";
import { UpstreamRouter } from "../routing";
import { TransformerRegistry } from "../transformers";
import type { LavalinkProxyConfig } from "../types";

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

const track = (title: string, length = 200000) => ({
    encoded: `encoded_${title.replace(/\W/g, "_")}`,
    info: { title, author: "Artist", length, sourceName: "youtube" },
});

/** The node answers with `answer`; YouTube's oEmbed is faked. Nothing leaves the process. */
function setup(answer: (identifier: string) => unknown) {
    const asked: string[] = [];
    const players: any[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname === "/oembed") return Response.json({ title: "Linked Title", author_name: "Artist" });
        if (url.pathname.includes("/players/")) {
            players.push(JSON.parse(String(init?.body)));
            return Response.json({});
        }
        const identifier = url.searchParams.get("identifier")!;
        asked.push(identifier);
        return Response.json(answer(identifier));
    }) as unknown as typeof fetch;

    const config: LavalinkProxyConfig = structuredClone(example);
    config.server.password = "secret";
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
        const response = await handler.handleRequest(
            new Request(`http://proxy/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`, {
                headers: { authorization: "secret" },
            })
        );
        return (await response.json()) as any;
    };
    return { handler, load, asked, players };
}

const VIDEO = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
const PLAYLIST = "https://www.youtube.com/playlist?list=PL123";
const MIX = `${VIDEO}&list=RDdQw4w9WgXcQ&index=2&t=30`;
const playlist = (selectedTrack: number) => ({
    loadType: "playlist",
    data: {
        info: { name: "Album", selectedTrack },
        pluginInfo: {},
        tracks: [track("Intro", 40000), track("Song (Live)"), track("Skit", 40000), track("Song Remix"), track("Outro")],
    },
});

describe("links", () => {
    it("strips only known tracking parameters, each on its own host", async () => {
        const clean = (url: string) => new TransformerRegistry().transformQuery("cleanUrlTracking", url);
        const cases: Array<[string, string]> = [
            [`${VIDEO}&si=a&pp=b&list=L&index=3&t=9&utm_source=x&fbclid=y`, `${VIDEO}&list=L&index=3&t=9`],
            ["https://youtu.be/dQw4w9WgXcQ?si=a&t=9", "https://youtu.be/dQw4w9WgXcQ?t=9"],
            ["https://open.spotify.com/track/abc?si=a&utm_medium=m", "https://open.spotify.com/track/abc"],
            ["https://cdn.example.test/a.mp3?si=1&pp=2&list=3&feature=4&sig=a%20b+c#x", "https://cdn.example.test/a.mp3?si=1&pp=2&list=3&feature=4&sig=a%20b+c#x"],
            ["https://cdn.example.test/a.mp3?sig=a%20b&utm_term=z#x", "https://cdn.example.test/a.mp3?sig=a%20b#x"],
            ["ytsearch:what is ?si=1", "ytsearch:what is ?si=1"],
        ];
        for (const [input, expected] of cases) expect(await clean(input)).toBe(expected);
    });

    it("asks the node for a video, playlist or mix link as sent", async () => {
        for (const link of [VIDEO, PLAYLIST, MIX, "https://youtu.be/dQw4w9WgXcQ"]) {
            const { load, asked } = setup(() => ({ loadType: "track", data: track("Linked video") }));
            await load(link);
            expect(asked).toEqual([link]);
        }
    });

    it("falls back to a title search when a direct video link fails", async () => {
        const { load, asked } = setup((identifier) =>
            identifier === VIDEO ? { loadType: "empty", data: {} } : { loadType: "search", data: [track("Linked Title")] }
        );
        const result = await load(VIDEO);
        expect(asked).toEqual([VIDEO, "ytsearch:Linked Title"]);
        expect(result.loadType).toBe("search");
    });

    it("does not turn a failed playlist link into a search for its address", async () => {
        const { load, asked } = setup(() => ({ loadType: "empty", data: {} }));
        const result = await load(PLAYLIST);
        expect(asked).toEqual([PLAYLIST]);
        expect(result.loadType).toBe("empty");
    });

    it("keeps the order and selected track of a playlist", async () => {
        const { load } = setup(() => playlist(3));
        const result = await load("https://www.deezer.com/en/album/302127");
        expect(result.data.info.selectedTrack).toBe(3);
        expect(result.data.tracks.map((entry: any) => entry.info.title)).toEqual(
            playlist(3).data.tracks.map((entry) => entry.info.title)
        );
    });

    it("still re-ranks search results", async () => {
        const { load } = setup(() => ({ loadType: "search", data: [track("Hello (Karaoke Cover)"), track("Hello")] }));
        const result = await load("ytmsearch:hello");
        expect(result.data[0].info.title).toBe("Hello");
    });

    it("plays the selected track of a playlist link given to a player", async () => {
        const { handler, players } = setup(() => playlist(3));
        await handler.handleRequest(
            new Request("http://proxy/v4/sessions/s/players/1", {
                method: "PATCH",
                headers: { authorization: "secret" },
                body: JSON.stringify({ track: { identifier: MIX } }),
            })
        );
        expect(players[0].track.encoded).toBe("encoded_Song_Remix");
    });
});
