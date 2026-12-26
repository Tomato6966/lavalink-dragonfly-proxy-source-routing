/** The bridge swaps to Deezer only for the same song, and artist names survive the cleanup. */
import { describe, expect, it } from "bun:test";
import { buildTargetedQuery, resolveYtmToDeezerBridge } from "./searchBridge";
import { optimizeSearchOrder } from "../transformers/searchReRanker";
import type { LavalinkTrack } from "../types";

const track = (title: string, author: string, length = 200000, extra: Partial<LavalinkTrack["info"]> = {}) =>
    ({
        encoded: `encoded_${title}_${author}`,
        info: { title, author, length, sourceName: "youtube", ...extra },
        pluginInfo: {},
        userData: {},
    }) as unknown as LavalinkTrack;
const search = (...tracks: LavalinkTrack[]) => ({ loadType: "search" as const, data: tracks });

const bridged = async (youtube: LavalinkTrack[], deezer: LavalinkTrack[], query = "dzsearch:get lucky") => {
    const result = await resolveYtmToDeezerBridge(query, async (id) =>
        id.startsWith("dzsearch:") ? search(...deezer) : search(...youtube)
    );
    return { target: result.finalTarget, top: (result.result as any).data[0] as LavalinkTrack };
};

const YT = track("Daft Punk - Get Lucky (Official Audio)", "Daft Punk", 248000);

describe("same song check", () => {
    it("rejects what Deezer returns for another song, artist, version or length", async () => {
        for (const wrong of [
            track("Completely Different Track", "Somebody Else", 248000),
            track("Get Lucky", "Tribute All Stars", 248000),
            track("Get Lucky (Remix)", "Daft Punk", 248000),
            track("Get Lucky (Live)", "Daft Punk", 248000),
            track("Get Lucky", "Daft Punk", 369000),
        ]) {
            const { target, top } = await bridged([YT], [wrong]);
            expect(target).toBe("youtube");
            expect(top.encoded).toBe(YT.encoded);
        }
    });

    it("takes the matching Deezer track, wherever it stands", async () => {
        const right = track("Get Lucky (feat. Pharrell Williams) - Radio Edit", "Daft Punk", 249000);
        const { target, top } = await bridged([YT], [track("Get Lucky", "Cover Band", 248000), right]);
        expect(target).toBe("deezer");
        expect(top.encoded).toBe(right.encoded);
    });

    it("accepts the length of another upload of the song, and an equal ISRC", async () => {
        const video = track("Daft Punk - Get Lucky (Official Video)", "Daft Punk", 300000);
        const audio = track("Get Lucky", "Daft Punk - Topic", 248000);
        expect((await bridged([video, audio], [track("Get Lucky", "Daft Punk", 249000)])).target).toBe("deezer");

        const withIsrc = track("Daft Punk - Get Lucky", "Daft Punk", 248000, { isrc: "GBDUW1300064" });
        const renamed = track("Lucky (Get)", "D.P.", 100000, { isrc: "GB-DUW-13-00064" });
        expect((await bridged([withIsrc], [renamed])).target).toBe("deezer");
    });
});

describe("artist names and cover words", () => {
    it("does not cut names that contain a credit word", () => {
        for (const name of ["Daft Punk", "Max Richter", "Alex Clare", "Phoenix Rising", "Craft Spells"]) {
            expect(buildTargetedQuery(track("Song", name))).toBe(`${name} - Song`);
        }
        expect(buildTargetedQuery(track("Song ft. Someone", "Simon feat. Other"))).toBe("Simon - Song");
    });

    const top = (query: string, ...tracks: LavalinkTrack[]) =>
        (optimizeSearchOrder(query, search(...tracks)).result as any).data[0].info.author;

    it("matches an artist whose name holds a credit word", () => {
        const wrong = track("Alive", "Da");
        for (const name of ["Daft Punk", "Max Richter", "Phoenix Rising", "Alex x Other"]) {
            expect(top(`ytsearch:${name.split(" x ")[0]} - alive`, wrong, track("Alive", name))).toBe(name);
        }
    });

    it("reads kids and cover as song words, unless a cover is asked for", () => {
        const original = track("Kids", "MGMT");
        const lullaby = track("Kids (Lullaby Version)", "Baby Sleep Music");
        expect(top("ytsearch:kids mgmt", lullaby, original)).toBe("MGMT");
        expect(top("ytsearch:kids", lullaby, original)).toBe("MGMT");
        const song = track("Cover Me", "Bruce Springsteen");
        expect(top("ytsearch:cover me", track("Cover Me (Karaoke)", "Sing King"), song)).toBe("Bruce Springsteen");
        expect(top("ytsearch:hello cover", track("Hello", "Adele"), track("Hello (Cover)", "Band"))).toBe("Band");
    });
});
