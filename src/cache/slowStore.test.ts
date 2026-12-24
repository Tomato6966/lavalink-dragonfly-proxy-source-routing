/** A slow Dragonfly costs a bounded read, and writes never hold up an answer. A fake store on loopback. */
import { afterAll, describe, expect, it } from "bun:test";
import { DragonflyCacheManager } from "./index";

/** The reply of the fake store to one command. Test values are ASCII, so string lengths are byte lengths. */
function replyTo(command: string, stored: { value: string; remainingMs: number }): string {
    const info = "redis_version:7.0.0\r\nloading:0\r\n";
    if (command === "info") return `$${info.length}\r\n${info}\r\n`;
    if (command === "get") return stored.value ? `$${stored.value.length}\r\n${stored.value}\r\n` : "$-1\r\n";
    if (command === "pttl") return `:${stored.remainingMs}\r\n`;
    return "+OK\r\n";
}

/** The next complete RESP command at the start of `text`, or null. */
function takeCommand(text: string): { args: string[]; rest: string } | null {
    const lines = text.split("\r\n");
    if (!lines[0]?.startsWith("*")) return null;
    const count = Number(lines[0].slice(1));
    const end = 1 + count * 2;
    if (lines.length <= end) return null;
    const args = lines.slice(1, end).filter((_, index) => index % 2 === 1);
    return { args, rest: lines.slice(end).join("\r\n") };
}

/** Speaks just enough RESP. After `delayMs` is set, every command is answered that late. */
function fakeStore() {
    const store = { delayMs: 0, commands: [] as string[], value: "", remainingMs: -2 };
    const server = Bun.listen<{ pending: string; order: Promise<unknown> }>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open(socket) {
                socket.data = { pending: "", order: Promise.resolve() };
            },
            data(socket, chunk) {
                let text = socket.data.pending + chunk.toString();
                for (let next = takeCommand(text); next; next = takeCommand(text)) {
                    text = next.rest;
                    const command = next.args[0]!.toLowerCase();
                    store.commands.push(command);
                    const delay = store.delayMs;
                    socket.data.order = socket.data.order
                        .then(() => (delay ? Bun.sleep(delay) : undefined))
                        .then(() => socket.write(replyTo(command, store)));
                }
                socket.data.pending = text;
            },
        },
    });
    return { store, port: server.port, stop: () => server.stop(true) };
}

const servers: Array<() => void> = [];
afterAll(() => servers.forEach((stop) => stop()));

async function connected(overrides: { readTimeoutMs?: number; commandTimeoutMs?: number } = {}) {
    const fake = fakeStore();
    servers.push(fake.stop);
    const cache = new DragonflyCacheManager({
        enabled: true,
        url: `redis://127.0.0.1:${fake.port}`,
        keyPrefix: "test",
        searchTtlSeconds: 60,
        trackTtlSeconds: 60,
        lyricsTtlSeconds: 60,
        maxCachedEntries: 0,
        ...overrides,
    });
    for (let i = 0; i < 100 && !cache.isConnected; i++) await Bun.sleep(10);
    expect(cache.isConnected).toBe(true);
    return { cache, store: fake.store };
}

async function timed(work: () => Promise<unknown>): Promise<number> {
    const start = performance.now();
    await work();
    return performance.now() - start;
}

describe("slow Dragonfly", () => {
    it("bounds reads and does not wait for writes", async () => {
        const { cache, store } = await connected();
        store.delayMs = 600;
        expect(await timed(() => cache.set("search", "ytsearch:a", { a: 1 }))).toBeLessThan(100);
        expect(await timed(() => cache.setLearnedRoute("x", {} as any))).toBeLessThan(100);
        expect(await timed(() => cache.delLearnedRoute("x"))).toBeLessThan(100);
        expect(await timed(() => cache.get("search", "ytsearch:b"))).toBeLessThan(400);
        expect(await timed(() => cache.getLearnedRoute("y"))).toBeLessThan(400);
        expect(store.commands).toContain("set");
    });

    it("takes the read limit from the config", async () => {
        const { cache, store } = await connected({ readTimeoutMs: 40 });
        store.delayMs = 600;
        expect(await timed(() => cache.get("search", "ytsearch:b"))).toBeLessThan(150);
        expect(cache.stats.errors).toBe(1);
    });

    it("counts a background write that fails", async () => {
        const { cache, store } = await connected({ commandTimeoutMs: 50 });
        store.delayMs = 300;
        await cache.set("search", "ytsearch:a", { a: 1 });
        await cache.setLearnedRoute("x", {} as any);
        await Bun.sleep(150);
        expect(cache.stats.errors).toBe(2);
        expect(cache.stats.writes).toBe(0);
    });
});

describe("L1 copy of a stored entry", () => {
    it("lives no longer than the entry has left", async () => {
        const { cache, store } = await connected();
        store.value = '{"a":1}';
        store.remainingMs = 40;
        expect(await cache.get("search", "ytsearch:a")).toEqual({ a: 1 });
        store.value = "";
        await Bun.sleep(80);
        expect(await cache.get("search", "ytsearch:a")).toBeNull();
    });
});
