import type { ChatCostEstimate, ChatUsageWindow } from "../shared/protocol.js";

/** How far through a rate-limit window we are, 0–100, or null when the harness
 * didn't report enough to say (no reset time, or no window length).
 *
 * Paired with a window's `utilization` this is the whole point of the pace
 * marker: 60% used at 30% elapsed is burning too fast, at 90% elapsed it's
 * fine. Clamped, so a stale snapshot whose window already reset reads 100 (and
 * a clock skew reads 0) rather than drawing the tick outside the track. */
export function windowElapsedPct(
  w: ChatUsageWindow,
  now = Date.now(),
): number | null {
  if (!w.resetsAt || w.windowMs === null || w.windowMs <= 0) return null;
  const resets = new Date(w.resetsAt).getTime();
  if (Number.isNaN(resets)) return null;
  const remaining = resets - now;
  return clampPct(100 * (1 - remaining / w.windowMs));
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(100, n));
}

/** Headline of an estimated cost. Never "$0" for usage we couldn't price. */
export function costLine(usd: number, { tokens, unpriced }: ChatCostEstimate): string {
  if (!Object.values(tokens).some(Boolean)) return "No usage recorded yet.";
  const missing = unpriced.join(", ");
  if (missing && usd === 0) return `No price known for ${missing}.`;
  const cost = usd < 0.01 ? "under $0.01" : `≈ $${usd.toFixed(2)}`;
  return `Session cost: ${cost}${missing ? `, plus usage of ${missing} (no price known)` : ""}`;
}

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export function tokenLine(t: ChatCostEstimate["tokens"]): string {
  return [
    ["input", t.input],
    ["cached", t.cached],
    ["cache write", t.cacheWrite],
    ["output", t.output],
  ]
    .filter(([, n]) => n)
    .map(([label, n]) => `${compact.format(n as number)} ${label}`)
    .join(" · ");
}
