import { test } from "node:test";
import assert from "node:assert/strict";
import { advise, evidenceOf, type DuelEvidence } from "./autoTune";
import { duels } from "./duelPairs";
import type { BenchRunReport, BenchTaskOutcome } from "./ipc";

const evidence = (over: Partial<DuelEvidence> = {}): DuelEvidence => ({
  provider: "anthropic", model: "m1", tags: ["bug"], startedAtMs: 100, runs: 4, keptPassed: 2, droppedPassed: 4,
  compactions: { kept: 3, dropped: 3 }, verdict: "better", ...over,
});

test("a conclusive win for dropping recommends dropping, and a loss recommends keeping", () => {
  assert.deepEqual(advise([evidence()], "default").kind, "apply");
  assert.equal((advise([evidence()], "default") as { choice: string }).choice, "drop");
  assert.equal((advise([evidence({ verdict: "worse" })], "default") as { choice: string }).choice, "keep");
});

test("nothing is offered when the setting already matches", () => {
  assert.equal(advise([evidence()], "drop").kind, "already");
  assert.equal(advise([evidence({ verdict: "worse" })], "keep").kind, "already");
});

test("no duel, or only duels that prove nothing, gives no advice", () => {
  assert.deepEqual(advise([], "default"), { kind: "none", reason: "noDuel" });
  for (const verdict of ["noCompaction", "incomplete"] as const) {
    assert.deepEqual(advise([evidence({ verdict })], "default"), { kind: "none", reason: "noDuel" });
  }
  assert.deepEqual(advise([evidence({ verdict: "noConclusion" })], "default"), { kind: "none", reason: "inconclusive" });
});

test("duels of different models that disagree give no advice", () => {
  const found = advise([evidence(), evidence({ model: "m2", verdict: "worse" })], "default");
  assert.deepEqual(found, { kind: "none", reason: "conflict" });
});

test("only the newest usable duel of a model and task set counts; a stopped one is skipped", () => {
  const old = evidence({ startedAtMs: 100 });
  assert.equal((advise([old, evidence({ startedAtMs: 200, verdict: "worse" })], "default") as { choice: string }).choice, "keep");
  assert.equal(advise([old, evidence({ startedAtMs: 200, verdict: "noConclusion" })], "default").kind, "none");
  assert.equal((advise([old, evidence({ startedAtMs: 200, verdict: "incomplete" })], "default") as { choice: string }).choice, "drop");
});

test("agreeing duels keep all their evidence, so the reason can be shown", () => {
  const found = advise([evidence(), evidence({ model: "m2" })], "keep");
  assert.equal(found.kind, "apply");
  assert.equal((found as { evidence: DuelEvidence[] }).evidence.length, 2);
});

const outcome = (taskId: string, passed: boolean): BenchTaskOutcome => ({ taskId, passed, compactions: 2, toolRounds: 3, inputTokens: 1, outputTokens: 1,
  cacheReadTokens: 0, cacheCreationTokens: 0, promptTokens: 1, usage: "complete", durationMs: 10, error: null });
const run = (engine: BenchRunReport["engine"], startedAtMs: number, passes: boolean[], model = "m1"): BenchRunReport => ({
  provider: "anthropic", model, harness: "rlm", engine, tags: ["bug"], startedAtMs, stopped: false, apiCostUsd: null,
  outcomes: passes.map((p, i) => outcome(`t${i}`, p)),
} as BenchRunReport);

test("evidence is built from the two paired reports and the bench verdict", () => {
  const first = run("earlyKeepReasoning", 1, [true, false, false, true]);
  const second = run("earlyDropReasoning", 2, [true, true, true, true]);
  const [pair] = duels([second, first], "compaction");
  const e = evidenceOf(pair.first, pair.second, { verdict: "better", firstCompactions: 5, secondCompactions: 6 });
  assert.deepEqual([e.runs, e.keptPassed, e.droppedPassed, e.compactions, e.startedAtMs], [4, 2, 4, { kept: 5, dropped: 6 }, 2]);
});

test("a drop run is only paired with an earlier keep run on the same model", () => {
  const keep = run("earlyKeepReasoning", 1, [true]);
  assert.equal(duels([keep, run("earlyDropReasoning", 2, [true], "other")], "compaction").length, 0);
  assert.equal(duels([run("earlyDropReasoning", 0, [true]), keep], "compaction").length, 0);
  assert.equal(duels([keep, run("earlyDropReasoning", 2, [true])], "compaction").length, 1);
});
