import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, initialStateFromHistory } from "../components/chat/stream";
import { dungeonFromTurns, lastCheckFailed, settledChecks, shownRooms } from "./dungeon";
import type { AgentEvent } from "../types";

const verify = (state: "running" | "passed" | "failed" | "cancelled"): AgentEvent => ({
  type: "turn_verification",
  state,
  command: "npm test",
  output: "",
});
const grade: AgentEvent = { type: "turn_grade", grade: "A", ratio: 0.8, calibration: null, weight: "output" };
const blocks = (events: AgentEvent[]) => events.reduce(applyEvent, initialStateFromHistory([])).blocks;

test("no verified turn, no room", () => {
  assert.deepEqual(dungeonFromTurns([], false), { rooms: [], retry: false });
});

test("rooms are rebuilt from the stored verified turns, in order, with their grade", () => {
  const { rooms } = dungeonFromTurns(["A", null, "S", "?"], false);
  assert.deepEqual(rooms.map((r) => [r.number, r.name, r.grade]), [
    [1, "gate", "A"],
    [2, "hall", null],
    [3, "library", "S"],
    [4, "forge", null],
  ]);
});

test("a failed check keeps every room and asks for a retry; a retry that passes clears the hint", () => {
  assert.equal(lastCheckFailed(blocks([verify("passed"), verify("running"), verify("failed")])), true);
  assert.equal(lastCheckFailed(blocks([verify("failed"), verify("running"), verify("passed")])), false);
  assert.equal(dungeonFromTurns(["A"], true).rooms.length, 1);
});

test("a stopped or running check changes nothing", () => {
  assert.equal(lastCheckFailed(blocks([verify("failed"), verify("running"), verify("cancelled")])), true);
  assert.equal(lastCheckFailed(blocks([verify("running")])), false);
  assert.equal(settledChecks(blocks([verify("running"), verify("cancelled")])), 0);
});

test("stored turns are read again when a check passes or a grade arrives, not when one fails", () => {
  assert.equal(settledChecks(blocks([verify("failed")])), 0);
  assert.equal(settledChecks(blocks([verify("passed")])), 1);
  assert.equal(settledChecks(blocks([verify("passed"), grade])), 2);
});

test("room names cycle and only the latest rooms are shown", () => {
  const result = dungeonFromTurns(Array(10).fill(null), false);
  assert.equal(result.rooms[6].name, "gate");
  const shown = shownRooms(result);
  assert.deepEqual([shown.rooms.length, shown.earlier, shown.rooms[0].number], [8, 2, 3]);
});
