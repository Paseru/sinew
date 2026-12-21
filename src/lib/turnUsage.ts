import type { ModelPrice } from "./ipc";
import type { StreamTokenUsage } from "../types";

/** Token counters summed over the model calls of one turn. `input` excludes cached tokens. */
export type TurnUsage = {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  provider: string;
  model: string;
};

/** USD per million tokens. */
export type TokenRates = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

const count = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0);

export function addTurnUsage(
  previous: TurnUsage | undefined,
  event: { provider: string; model: string; usage: StreamTokenUsage },
): TurnUsage {
  const base: TurnUsage = previous ?? {
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheCreation: 0,
    provider: event.provider,
    model: event.model,
  };
  return {
    calls: base.calls + 1,
    input: base.input + count(event.usage.input_tokens),
    output: base.output + count(event.usage.output_tokens),
    cacheRead: base.cacheRead + count(event.usage.cache_read_tokens),
    cacheCreation: base.cacheCreation + count(event.usage.cache_creation_tokens),
    provider: event.provider,
    model: event.model,
  };
}

/** Share of prompt tokens served from cache, or null before any prompt token is known. */
export function cacheHitShare(usage: TurnUsage): number | null {
  const prompt = usage.input + usage.cacheRead + usage.cacheCreation;
  return prompt > 0 ? usage.cacheRead / prompt : null;
}

/** The user's own price wins over the catalog list price, like the stats screens. */
export function effectiveRates(
  userPrices: readonly ModelPrice[],
  catalog: TokenRates | null,
  provider: string,
  model: string,
): TokenRates | null {
  const own = userPrices.find((p) => p.provider === provider && p.model === model);
  if (own) {
    return { input: own.input, output: own.output, cacheRead: own.cacheRead, cacheWrite: own.cacheCreation };
  }
  return catalog;
}

/** Estimated cost at API rates; null when the price is unknown. */
export function turnCostUsd(usage: TurnUsage, rates: TokenRates | null): number | null {
  if (!rates) return null;
  const cost =
    usage.input * rates.input +
    usage.output * rates.output +
    usage.cacheRead * (rates.cacheRead ?? 0) +
    usage.cacheCreation * (rates.cacheWrite ?? 0);
  return Number.isFinite(cost) ? cost / 1_000_000 : null;
}
