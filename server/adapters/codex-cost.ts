import { open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatCostEstimate } from "../../shared/protocol.js";

// API-key Codex sessions have no cost on the wire, so price the token counts in
// Codex's own rollout files. Not the live `thread/tokenUsage/updated` totals:
// those repeat every turn and reset on a rewind.

/** USD per 1M tokens, Standard tier. From developers.openai.com/api/docs/pricing. */
interface Price {
  in: number;
  cached: number;
  out: number;
  /** 30-minute cache write (the 12h one costs double; rollouts don't say which). */
  write?: number;
  /** Requests over LONG_TOKENS: everything ×2, output ×1.5. */
  long?: boolean;
  /** Fast tier multiplier. */
  fast: number;
}

export const PRICES_AS_OF = "2026-12-31";
const PRICES: Record<string, Price> = {
  "gpt-6.3-astra": { in: 8, cached: 0.4, out: 40, write: 10, long: true, fast: 2 },
  "gpt-6.2-astra": { in: 8, cached: 0.4, out: 40, write: 10, long: true, fast: 2 },
  "gpt-6-astra": { in: 10, cached: 1, out: 50, write: 12.5, long: true, fast: 2 },
  "gpt-6.2-sol": { in: 2, cached: 0.1, out: 10, write: 2.5, long: true, fast: 2 },
  "gpt-6.1-sol": { in: 2, cached: 0.1, out: 10, write: 2.5, long: true, fast: 2 },
  "gpt-6-sol": { in: 2, cached: 0.2, out: 10, write: 2.5, long: true, fast: 2 },
  "gpt-6.1-terra": { in: 1, cached: 0.05, out: 5, write: 1.25, long: true, fast: 2 },
  "gpt-6-luna": { in: 0.1, cached: 0.01, out: 0.5, write: 0.125, long: true, fast: 2 },
  "gpt-5.6-sol": { in: 5, cached: 0.5, out: 30, write: 6.25, long: true, fast: 2 },
  "gpt-5.6-terra": { in: 2, cached: 0.2, out: 12, write: 2.5, long: true, fast: 2 },
  "gpt-5.6-luna": { in: 0.2, cached: 0.02, out: 1.2, write: 0.25, long: true, fast: 2 },
  "gpt-5.5": { in: 5, cached: 0.5, out: 30, long: true, fast: 2.5 },
  "gpt-5.4": { in: 2.5, cached: 0.25, out: 15, long: true, fast: 2 },
  "gpt-5.4-mini": { in: 0.75, cached: 0.075, out: 4.5, fast: 2 },
  "gpt-5.3-codex": { in: 1.75, cached: 0.175, out: 14, fast: 2 },
  "gpt-5.2": { in: 1.75, cached: 0.175, out: 14, fast: 2 },
  "gpt-5.1": { in: 1.25, cached: 0.125, out: 10, fast: 2 },
};
const LONG_TOKENS = 272_000;

interface Usage {
  /** Includes the cached and cache-write tokens. */
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
}

/** One API request's cost, or null when there's no published price for it. */
export function requestCost(model: string, tier: string | undefined, u: Usage): number | null {
  const p = PRICES[model.replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  const fast = tier === "priority" || tier === "fast";
  if (!p || (tier && tier !== "default" && !fast)) return null;
  const { input_tokens: input = 0, cached_input_tokens: cached = 0, cache_write_input_tokens: write = 0 } = u;
  const long = !!p.long && input > LONG_TOKENS;
  // Only the models with a cache-write price publish a long-context Fast rate.
  if (long && fast && p.write === undefined) return null;
  const inputs =
    Math.max(0, input - cached - write) * p.in + cached * p.cached + write * (p.write ?? p.in);
  const output = (u.output_tokens ?? 0) * p.out;
  return ((inputs * (long ? 2 : 1) + output * (long ? 1.5 : 1)) * (fast ? p.fast : 1)) / 1e6;
}

/** Sum the requests in some rollout files, each counted once (files can share history). */
export function estimateCost(rollouts: string[]): { usd: number; estimate: ChatCostEstimate } {
  const tokens = { input: 0, cached: 0, cacheWrite: 0, output: 0 };
  const unpriced = new Set<string>();
  const seen = new Set<string>();
  let usd = 0;
  for (const text of rollouts) {
    let tier: string | undefined;
    for (const line of text.split("\n")) {
      // Cheap filter: most lines are large and irrelevant.
      if (!line.includes('"token_usage_record"') && !line.includes('"thread_settings_applied"')) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // half-written last line
      }
      const p = entry.payload;
      if (p?.type === "thread_settings_applied") tier = p.thread_settings?.service_tier ?? undefined;
      if (entry.type !== "token_usage_record" || !p?.usage) continue;
      if (p.response_id) {
        if (seen.has(p.response_id)) continue;
        seen.add(p.response_id);
      }
      const u = p.usage as Usage;
      const cached = u.cached_input_tokens ?? 0;
      const cacheWrite = u.cache_write_input_tokens ?? 0;
      tokens.input += Math.max(0, (u.input_tokens ?? 0) - cached - cacheWrite);
      tokens.cached += cached;
      tokens.cacheWrite += cacheWrite;
      tokens.output += u.output_tokens ?? 0;
      const model = String(p.model ?? "unknown model");
      const cost = requestCost(model, tier, u);
      if (cost === null) unpriced.add(tier ? `${model} (${tier})` : model);
      else usd += cost;
    }
  }
  return {
    usd,
    estimate: {
      tokens,
      unpriced: [...unpriced],
      basis: `OpenAI API list prices, ${PRICES_AS_OF}`,
    },
  };
}

/** Every rollout of a session: its own (a rewind starts another) + its sub-agents'. */
export async function sessionRollouts(codexHome: string, threadId: string): Promise<string[]> {
  const root = join(codexHome, "sessions");
  const all = await readdir(root, { recursive: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return []; // codex creates it with the first turn
    throw e;
  });
  const files = all.filter((f) => {
    const id = /rollout-.{19}-([0-9a-f-]{36})(?:_[0-9a-f-]{36})?\.jsonl$/.exec(f)?.[1];
    // Ids are UUIDv7, i.e. sort by time: a sub-agent's is never older.
    return id !== undefined && id >= threadId;
  });
  const own = await Promise.all(
    files.map(async (f) => {
      if (f.includes(threadId)) return true;
      // session_meta opens the file, with the root session's id up front.
      const fd = await open(join(root, f));
      try {
        const { buffer, bytesRead } = await fd.read(Buffer.alloc(1024), 0, 1024, 0);
        return buffer.toString("utf8", 0, bytesRead).includes(`"session_id":"${threadId}"`);
      } finally {
        await fd.close();
      }
    }),
  );
  return Promise.all(files.filter((_, i) => own[i]).map((f) => readFile(join(root, f), "utf8")));
}
