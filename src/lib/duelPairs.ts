import type { BenchEngine, BenchHarness, BenchRunReport } from "./ipc";

export type Mode = "engines" | "compaction";
export type Arm = { harness: BenchHarness; engine: BenchEngine };
/** The two sides of each comparison, baseline first. Same tasks and repetitions on both. */
export const ARMS: Record<Mode, [Arm, Arm]> = {
  engines: [{ harness: "classic", engine: "standard" }, { harness: "rlm", engine: "standard" }],
  compaction: [{ harness: "rlm", engine: "earlyKeepReasoning" }, { harness: "rlm", engine: "earlyDropReasoning" }],
};

export type Duel = { mode: Mode; first: BenchRunReport; second: BenchRunReport };

/** Each second-side report paired with the latest earlier first-side report on the same model and tags. */
export function duels(runs: BenchRunReport[], mode: Mode): Duel[] {
  const [a, b] = ARMS[mode];
  const is = (r: BenchRunReport, arm: Arm) => r.harness === arm.harness && r.engine === arm.engine;
  const same = (x: BenchRunReport, y: BenchRunReport) => x.provider === y.provider && x.model === y.model && [...x.tags].sort().join() === [...y.tags].sort().join();
  const sorted = [...runs].sort((x, y) => x.startedAtMs - y.startedAtMs);
  return sorted.flatMap((second, i) => {
    if (!is(second, b)) return [];
    const first = sorted.slice(0, i).reverse().find((c) => is(c, a) && same(c, second));
    return first ? [{ mode, first, second }] : [];
  }).reverse();
}
