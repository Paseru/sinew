import type { BenchComparison, BenchRunReport } from "./ipc";

/** What the real chat does with the reasoning of messages kept across a compaction. */
export type ReasoningSetting = "default" | "keep" | "drop";

/** One finished keep-vs-drop duel with the verdict computed by the bench (`compare_arms`). */
export type DuelEvidence = {
  provider: string;
  model: string;
  tags: string[];
  startedAtMs: number;
  runs: number;
  keptPassed: number;
  droppedPassed: number;
  compactions: { kept: number | null; dropped: number | null };
  verdict: BenchComparison["verdict"];
};

export type NoAdvice = "noDuel" | "inconclusive" | "conflict";
export type Advice =
  | { kind: "apply"; choice: "keep" | "drop"; evidence: DuelEvidence[] }
  | { kind: "already"; choice: "keep" | "drop"; evidence: DuelEvidence[] }
  | { kind: "none"; reason: NoAdvice };

const passed = (r: BenchRunReport) => r.outcomes.filter((o) => o.passed).length;

export function evidenceOf(first: BenchRunReport, second: BenchRunReport, comparison: BenchComparison): DuelEvidence {
  return {
    provider: second.provider, model: second.model, tags: [...second.tags].sort(), startedAtMs: second.startedAtMs,
    runs: first.outcomes.length, keptPassed: passed(first), droppedPassed: passed(second),
    compactions: { kept: comparison.firstCompactions, dropped: comparison.secondCompactions }, verdict: comparison.verdict,
  };
}

const groupOf = (e: DuelEvidence) => `${e.provider}/${e.model}/${e.tags.join(",")}`;

/**
 * A conservative recommendation. Only the newest usable duel of each model and task set counts
 * (a duel that was stopped, failed or uneven is not data). A duel is conclusive only when both
 * sides ran the same tasks, both compacted, and one side passed at least the bench's margin more
 * runs. Duels that disagree give no advice. Nothing here depends on time or tokens spent.
 */
export function advise(evidence: DuelEvidence[], current: ReasoningSetting): Advice {
  const newestFirst = [...evidence].sort((a, b) => b.startedAtMs - a.startedAtMs);
  const latest = new Map<string, DuelEvidence>();
  for (const e of newestFirst) if (e.verdict !== "incomplete" && !latest.has(groupOf(e))) latest.set(groupOf(e), e);
  const usable = [...latest.values()].filter((e) => e.verdict !== "noCompaction");
  if (!usable.length) return { kind: "none", reason: "noDuel" };
  const conclusive = usable.filter((e) => e.verdict === "better" || e.verdict === "worse");
  if (!conclusive.length) return { kind: "none", reason: "inconclusive" };
  const choices = new Set(conclusive.map((e) => (e.verdict === "better" ? "drop" : "keep")));
  if (choices.size > 1) return { kind: "none", reason: "conflict" };
  const choice = choices.has("drop") ? "drop" : "keep";
  return { kind: current === choice ? "already" : "apply", choice, evidence: conclusive };
}
