import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clampIdle, handleFactoryText, parseFactoryCommand, runActions, upsertRun, visibleRuns,
  type FactoryRun, type FactoryState,
} from "./factory";

const run = (id: string, state: FactoryState): FactoryRun => ({
  id, workspace: "/w", mode: "feature", intent: "x", state, activity: "", attempt: 0, reviewRounds: 0,
  artifact: "", question: "", error: "", verdict: "", branch: "", worktree: "", proof: "", policySha256: "",
});

test("parseFactoryCommand recognises both commands and trims the intent", () => {
  assert.deepEqual(parseFactoryCommand("/factory  add login \n"), { kind: "start", mode: "feature", intent: "add login" });
  assert.deepEqual(parseFactoryCommand("  /factory-bug crash on save"), { kind: "start", mode: "bug", intent: "crash on save" });
  assert.deepEqual(parseFactoryCommand("/factory a\nb"), { kind: "start", mode: "feature", intent: "a\nb" });
});

test("parseFactoryCommand reports empty intents and ignores other text", () => {
  assert.deepEqual(parseFactoryCommand("/factory"), { kind: "empty", mode: "feature" });
  assert.deepEqual(parseFactoryCommand("/factory-bug   "), { kind: "empty", mode: "bug" });
  assert.equal(parseFactoryCommand("/factoryx hi"), null);
  assert.equal(parseFactoryCommand("please /factory x"), null);
  assert.equal(parseFactoryCommand("/fix-bug x"), null);
});

test("handleFactoryText starts a run and never lets a command through as a message", async () => {
  const calls: unknown[][] = [];
  const start = async (...a: [string, "feature" | "bug", string]) => { calls.push(a); return run("r1", "Spec"); };
  assert.deepEqual(await handleFactoryText("hello", "/w", start), { handled: false });
  const ok = await handleFactoryText("/factory-bug boom", "/w", start);
  assert.equal(ok.handled, true);
  assert.deepEqual(calls, [["/w", "bug", "boom"]]);
  const empty = await handleFactoryText("/factory", "/w", start);
  assert.deepEqual(empty, { handled: true, error: "empty", mode: "feature" });
  assert.equal(calls.length, 1);
  const failing = await handleFactoryText("/factory x", "/w", async () => { throw new Error("nope"); });
  assert.equal(failing.handled && failing.error, "Error: nope");
});

test("runActions per state", () => {
  assert.deepEqual(runActions(run("a", "AwaitingSpecApproval")), { approve: true, approvePolicy: false, amend: true, abort: true });
  assert.deepEqual(runActions(run("a", "AwaitingPolicyApproval")), { approve: false, approvePolicy: true, amend: false, abort: true });
  assert.deepEqual(runActions(run("a", "Escalated")), { approve: false, approvePolicy: false, amend: true, abort: true });
  assert.deepEqual(runActions(run("a", "Implement")), { approve: false, approvePolicy: false, amend: false, abort: true });
  assert.deepEqual(runActions(run("a", "Done")), { approve: false, approvePolicy: false, amend: false, abort: false });
});

test("upsertRun replaces in place or prepends; visibleRuns keeps 3 finished", () => {
  const a = run("a", "Spec"), b = run("b", "Done");
  const list = upsertRun(upsertRun([], a), b);
  assert.deepEqual(list.map((r) => r.id), ["b", "a"]);
  assert.deepEqual(upsertRun(list, { ...a, state: "Review" }).map((r) => r.state), ["Done", "Review"]);
  const many = [run("1", "Done"), run("2", "Aborted"), run("3", "Done"), run("4", "Done"), run("5", "Implement")];
  assert.deepEqual(visibleRuns(many).map((r) => r.id), ["5", "1", "2", "3"]);
});

test("clampIdle keeps 60..3600 and defaults to 600", () => {
  assert.equal(clampIdle(10), 60);
  assert.equal(clampIdle(99999), 3600);
  assert.equal(clampIdle(120.4), 120);
  assert.equal(clampIdle(Number.NaN), 600);
});
