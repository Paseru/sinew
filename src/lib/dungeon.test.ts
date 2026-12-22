import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, initialStateFromHistory } from "../components/chat/stream";
import { dungeonFromBlocks, shownRooms } from "./dungeon";
import type { AgentEvent } from "../types";

const verify = (state: "running" | "passed" | "failed" | "cancelled"): AgentEvent => ({
  type: "turn_verification",
  state,
  command: "npm test",
  output: "",
});
const grade = (letter: "S" | "A" | "B" | "C" | null): AgentEvent => ({
  type: "turn_grade",
  grade: letter,
  ratio: letter ? 0.8 : null,
  calibration: letter ? null : 2,
  weight: "output",
});
const dungeon = (events: AgentEvent[]) =>
  dungeonFromBlocks(events.reduce(applyEvent, initialStateFromHistory([])).blocks);

test("no verified turn, no room", () => {
  assert.deepEqual(dungeon([]), { rooms: [], retry: false });
  assert.deepEqual(dungeon([{ type: "turn_finished" }, verify("running")]), { rooms: [], retry: false });
});

test("a passed check opens a room and keeps the grade that follows it", () => {
  const result = dungeon([verify("passed"), grade("A"), verify("passed"), grade(null)]);
  assert.deepEqual(result.rooms.map((r) => [r.number, r.name, r.grade]), [
    [1, "gate", "A"],
    [2, "hall", null],
  ]);
});

test("a failed check opens nothing, takes nothing, and a retry that passes opens the room", () => {
  const failed = dungeon([verify("passed"), verify("running"), verify("failed")]);
  assert.deepEqual([failed.rooms.length, failed.retry], [1, true]);
  const retried = dungeon([verify("passed"), verify("failed"), verify("running"), verify("passed")]);
  assert.deepEqual([retried.rooms.length, retried.retry], [2, false]);
});

test("a stopped check changes nothing", () => {
  assert.deepEqual(dungeon([verify("passed"), verify("running"), verify("cancelled")]), dungeon([verify("passed")]));
});

test("room names cycle and only the latest rooms are shown", () => {
  const passes = Array.from({ length: 10 }, () => verify("passed"));
  const result = dungeon(passes);
  assert.equal(result.rooms[6].name, "gate");
  const shown = shownRooms(result);
  assert.deepEqual([shown.rooms.length, shown.earlier, shown.rooms[0].number], [8, 2, 3]);
});
