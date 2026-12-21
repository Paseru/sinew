import { test } from "node:test";
import assert from "node:assert/strict";
import { roomVisitors } from "./roomVisitors";
import type { RlmAgentInfo } from "../types";

const agent = (id: string, status: RlmAgentInfo["status"]): RlmAgentInfo => ({
  id,
  name: `agent-${id}`,
  model: "p/m",
  status,
  activity: null,
});

test("no agents, no visitors", () => {
  assert.deepEqual(roomVisitors(undefined), { visitors: [], more: 0 });
  assert.deepEqual(roomVisitors([]), { visitors: [], more: 0 });
});

test("status maps to a pose", () => {
  const { visitors } = roomVisitors([agent("a", "running"), agent("b", "completed"), agent("c", "error")]);
  assert.deepEqual(visitors.map((v) => v.pose), ["working", "done", "error"]);
});

test("at most 4 visitors, the rest is counted", () => {
  const six = ["a", "b", "c", "d", "e", "f"].map((id) => agent(id, "running"));
  const { visitors, more } = roomVisitors(six);
  assert.deepEqual(visitors.map((v) => v.id), ["a", "b", "c", "d"]);
  assert.equal(more, 2);
});

test("when full, errors and running agents keep their place; list order is kept", () => {
  const list = [
    agent("a", "completed"),
    agent("b", "completed"),
    agent("c", "running"),
    agent("d", "completed"),
    agent("e", "error"),
    agent("f", "running"),
  ];
  const { visitors, more } = roomVisitors(list);
  assert.deepEqual(visitors.map((v) => v.id), ["a", "c", "e", "f"]);
  assert.equal(more, 2);
});
