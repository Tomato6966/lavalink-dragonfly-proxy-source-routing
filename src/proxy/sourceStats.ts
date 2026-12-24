/** Latency and trouble per source (search prefix or link host), for /proxy/stats. */

const MAX_SOURCES = 50;
const MAX_SAMPLES = 200;

interface Entry {
    hit: number[];
    miss: number[];
    fallbacks: number;
    timeouts: number;
}

export function sourceOf(identifier: string): string {
    const source = identifier.match(/^([a-z0-9_-]+):/i)?.[1]?.toLowerCase() ?? "other";
    if (source !== "http" && source !== "https") return source;
    try {
        return new URL(identifier).hostname;
    } catch {
        return "other";
    }
}

function summary(samples: number[]) {
    const sorted = [...samples].sort((a, b) => a - b);
    const at = (share: number) => sorted[Math.ceil(share * sorted.length) - 1] ?? 0;
    return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}

export class SourceStats {
    private readonly entries = new Map<string, Entry>();

    private entry(identifier: string): Entry {
        let source = sourceOf(identifier);
        // Link hosts come from users: past the limit they share one entry.
        if (!this.entries.has(source) && this.entries.size >= MAX_SOURCES) source = "other";
        let entry = this.entries.get(source);
        if (!entry) this.entries.set(source, (entry = { hit: [], miss: [], fallbacks: 0, timeouts: 0 }));
        return entry;
    }

    public latency(identifier: string, kind: "hit" | "miss", ms: number): void {
        const samples = this.entry(identifier)[kind];
        samples.push(Math.round(ms));
        if (samples.length > MAX_SAMPLES) samples.shift();
    }

    public count(identifier: string, what: "fallbacks" | "timeouts"): void {
        this.entry(identifier)[what]++;
    }

    public snapshot() {
        return Object.fromEntries(
            Array.from(this.entries, ([source, { hit, miss, fallbacks, timeouts }]) => [
                source,
                { hit: summary(hit), miss: summary(miss), fallbacks, timeouts },
            ])
        );
    }
}
