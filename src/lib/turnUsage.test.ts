import { test } from "node:test";
import assert from "node:assert/strict";
import { addTurnUsage, cacheHitShare, effectiveRates, turnCostUsd } from "./turnUsage";

const call = (input: number, output: number, cacheRead: number, cacheCreation: number) => ({
  provider: "anthropic",
  model: "m",
  usage: {
    input_tokens: input,
    output_tokens: output,
    total_tokens: input + output + cacheRead + cacheCreation,
    reasoning_tokens: 0,
    cache_read_tokens: cacheRead,
    cache_creation_tokens: cacheCreation,
  },
});

test("turn usage sums the model calls", () => {
  const usage = addTurnUsage(addTurnUsage(undefined, call(100, 10, 400, 50)), call(200, 20, 600, 0));
  assert.deepEqual(
    { calls: usage.calls, input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheCreation: usage.cacheCreation },
    { calls: 2, input: 300, output: 30, cacheRead: 1000, cacheCreation: 50 },
  );
});

test("cache share is cache_read over the whole prompt", () => {
  const usage = addTurnUsage(undefined, call(100, 5, 300, 100));
  assert.equal(cacheHitShare(usage), 0.6);
});

test("cache share is unknown without prompt tokens", () => {
  assert.equal(cacheHitShare(addTurnUsage(undefined, call(0, 5, 0, 0))), null);
});

test("invalid counters count as zero", () => {
  const usage = addTurnUsage(undefined, call(Number.NaN, -5, 10, 0));
  assert.equal(usage.input, 0);
  assert.equal(usage.output, 0);
});

test("cost uses per-million rates for each token class", () => {
  const usage = addTurnUsage(undefined, call(1_000_000, 1_000_000, 1_000_000, 1_000_000));
  assert.equal(turnCostUsd(usage, { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }), 22.05);
});

test("cost is unknown without a price", () => {
  assert.equal(turnCostUsd(addTurnUsage(undefined, call(1, 1, 1, 1)), null), null);
});

test("a user price wins over the catalog price", () => {
  const user = [{ provider: "anthropic", model: "m", input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }];
  assert.deepEqual(effectiveRates(user, { input: 9, output: 9 }, "anthropic", "m"), {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
  });
  assert.deepEqual(effectiveRates(user, { input: 9, output: 9 }, "anthropic", "other"), { input: 9, output: 9 });
  assert.equal(effectiveRates([], null, "anthropic", "m"), null);
});
