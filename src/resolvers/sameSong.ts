/** Whether a track of one source is the recording another source found: title, artist and length. */
import type { LavalinkTrack } from "../types";

export interface WantedSong {
    artist: string;
    title: string;
    /** The tracks of the first source that may be this song; their lengths and ISRCs count. */
    references: LavalinkTrack[];
}

/** Words that make another recording of a title. */
const VERSION_WORDS = [
    /\b(remix|rmx|mashup|bootleg)\b/i,
    /\b(slowed|sped\s*up|nightcore|8d)\b/i,
    /[([-][^)\]]*\blive\b|\blive\s+(at|in|from|on|version)\b/i,
    /\b(karaoke|instrumental|backing\s*track)\b/i,
    /\b(cover|tribute)\b/i,
];

function plain(text: string): string {
    return text
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
        .trim();
}

/** A title without the additions sources disagree on: brackets, featured artists, " - Remastered" and the like. */
function coreTitle(title: string): string {
    const core = title
        .replace(/[([{][^)\]}]*[)\]}]/g, " ")
        .replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i, "")
        .replace(/\s+-\s+(?:\d{4}\s+)?(?:re-?master|single|radio edit|from\b|official).*$/i, "");
    return plain(core) || plain(title);
}

function bigramSimilarity(left: string, right: string): number {
    const pairs = (text: string) => new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2)));
    const a = pairs(left);
    const b = pairs(right);
    if (!a.size || !b.size) return left === right ? 1 : 0;
    let shared = 0;
    for (const pair of a) if (b.has(pair)) shared++;
    return (2 * shared) / (a.size + b.size);
}

const containsWords = (text: string, words: string) => ` ${text} `.includes(` ${words} `);

function sameArtist(wanted: string, candidate: string): boolean {
    const primary = (name: string) => plain(name.split(/\s*(?:,|&|\sx\s|\sfeat\.?\s|\sft\.?\s|\sfeaturing\s)\s*/i)[0] ?? name);
    const left = plain(wanted);
    const right = plain(candidate);
    if (!left || !right) return false;
    return containsWords(left, primary(candidate)) || containsWords(right, primary(wanted)) || bigramSimilarity(left, right) >= 0.8;
}

const isrcOf = (track: LavalinkTrack) => (track.info.isrc ?? "").replace(/[^a-z0-9]/gi, "").toUpperCase();

export function sameTitleAndArtist(wanted: Pick<WantedSong, "artist" | "title">, candidate: LavalinkTrack): boolean {
    const title = candidate.info.title || "";
    if (VERSION_WORDS.some((words) => words.test(title) !== words.test(wanted.title))) return false;
    const left = coreTitle(wanted.title);
    const right = coreTitle(title);
    return (left === right || bigramSimilarity(left, right) >= 0.8) && sameArtist(wanted.artist, candidate.info.author || "");
}

export function isSameSong(wanted: WantedSong, candidate: LavalinkTrack, durationToleranceMs: number): boolean {
    const isrc = isrcOf(candidate);
    if (isrc && wanted.references.some((reference) => isrcOf(reference) === isrc)) return true;
    if (!sameTitleAndArtist(wanted, candidate)) return false;
    const length = candidate.info.length || 0;
    const known = wanted.references.map((reference) => reference.info.length || 0).filter((value) => value > 0);
    return !length || !known.length || known.some((value) => Math.abs(value - length) <= durationToleranceMs);
}
