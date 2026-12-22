import { test } from "node:test";
import assert from "node:assert/strict";
import { coopSummary, rootTurnVerified } from "./coop";
import type { RlmAgentInfo } from "../types";

const agent = (id: string, status: RlmAgentInfo["status"]): RlmAgentInfo => ({
  id,
  name: `agent-${id}`,
  model: "p/m",
  status,
  activity: null,
});

test("co-op needs at least two sub-agents", () => {
  assert.equal(coopSummary(undefined, true), null);
  assert.equal(coopSummary([agent("a", "completed")], true), null);
});

test("counts every status, including agents the room does not draw", () => {
  const agents = ["r", "r", "c", "c", "c", "e"].map((s, i) =>
    agent(String(i), s === "r" ? "running" : s === "c" ? "completed" : "error"),
  );
  assert.deepEqual(coopSummary(agents, false), { total: 6, running: 2, completed: 3, failed: 1, celebrate: false });
});

test("celebrates only a verified turn with nothing still running", () => {
  const done = [agent("a", "completed"), agent("b", "error")];
  assert.equal(coopSummary(done, true)?.celebrate, true);
  assert.equal(coopSummary(done, false)?.celebrate, false);
  assert.equal(coopSummary([agent("a", "completed"), agent("b", "running")], true)?.celebrate, false);
  assert.equal(coopSummary([agent("a", "error"), agent("b", "error")], true)?.celebrate, false);
});

test("the root turn is verified only by a passed check at the end of the turn", () => {
  const passed = [{ kind: "assistant-text" }, { kind: "turn-verify", state: "passed" }];
  assert.equal(rootTurnVerified(passed, false), true);
  assert.equal(rootTurnVerified([...passed, { kind: "turn-duration" }, { kind: "turn-grade" }], false), true);
  assert.equal(rootTurnVerified(passed, true), false);
  assert.equal(rootTurnVerified([{ kind: "turn-verify", state: "failed" }], false), false);
  assert.equal(rootTurnVerified([{ kind: "turn-verify", state: "running" }], false), false);
  assert.equal(rootTurnVerified([...passed, { kind: "user-text" }], false), false);
  assert.equal(rootTurnVerified([], false), false);
});
