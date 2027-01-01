import { expect, it } from "vitest";
import { estimateCost, requestCost } from "./codex-cost.js";

const M = 1_000_000;
const usage = (input: number, cached: number, write: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: write,
  output_tokens: output,
});
const record = (id: string, model: string, u: object) =>
  JSON.stringify({ type: "token_usage_record", payload: { response_id: id, model, usage: u } });
const settings = (service_tier?: string) =>
  JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier } } });

it("prices each token class once: input_tokens includes cached and cache-write", () => {
  // 20k plain × $8 + 100k cached × $0.40 + 80k written × $10 + 10k out × $40
  expect(requestCost("gpt-6.3-astra", undefined, usage(200_000, 100_000, 80_000, 10_000))).toBeCloseTo(1.4);
});

it("charges the whole request at long-context rates above 272k input", () => {
  expect(requestCost("gpt-6.3-astra", undefined, usage(272_000, 0, 0, M))).toBeCloseTo(2.176 + 40);
  expect(requestCost("gpt-6.3-astra", undefined, usage(300_000, 0, 0, M))).toBeCloseTo(4.8 + 60);
  // No long-context rate published for this one.
  expect(requestCost("gpt-5.2", undefined, usage(M, 0, 0, 0))).toBeCloseTo(1.75);
});

it("knows the Fast tier, dated snapshots, and what it can't price", () => {
  expect(requestCost("gpt-5.5", "priority", usage(100_000, 0, 0, 0))).toBeCloseTo(1.25);
  expect(requestCost("gpt-5.5-2026-04-01", undefined, usage(100_000, 0, 0, 0))).toBeCloseTo(0.5);
  expect(requestCost("my-local-model", undefined, usage(1, 0, 0, 1))).toBeNull();
  expect(requestCost("gpt-6.2-sol", "ultrafast", usage(1, 0, 0, 1))).toBeNull();
  expect(requestCost("gpt-5.5", "priority", usage(300_000, 0, 0, 0))).toBeNull();
});

it("sums requests by their own model and tier, once each, across files", () => {
  const first = record("a", "gpt-5.5", usage(100_000, 0, 0, 0)); // $0.50
  const { usd, estimate } = estimateCost([
    [settings(), first, settings("priority"), record("b", "gpt-6.2-sol", usage(100_000, 0, 0, 0))].join("\n"), // $0.40
    // A later file repeating history; the tier doesn't leak into it.
    [first, record("c", "gpt-6.2-sol", usage(100_000, 50_000, 50_000, 7)), '{"type":"token_usage_record","pay'].join("\n"), // $0.13
    record("d", "mystery", usage(5, 0, 0, 5)),
  ]);
  expect(usd).toBeCloseTo(0.5 + 0.4 + 0.13 + 0.00007);
  expect(estimate.tokens).toEqual({ input: 200_005, cached: 50_000, cacheWrite: 50_000, output: 12 });
  expect(estimate.unpriced).toEqual(["mystery"]);
});
