import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, initialStateFromHistory } from "../components/chat/stream";
import { formatRatio, ghostTrack, totalGrades } from "./turnGrade";
import type { AgentEvent } from "../types";

const reduce = (events: AgentEvent[]) => events.reduce(applyEvent, initialStateFromHistory([]));
const verification = (state: "running" | "passed" | "failed" | "cancelled", output = ""): AgentEvent => ({
  type: "turn_verification",
  state,
  command: "cargo check",
  output,
});

test("ratios read as 0.8x, 1.3x and 12x", () => {
  assert.deepEqual([0.8, 0.05, 1.25, 12.4].map(formatRatio), ["0.8x", "0.05x", "1.3x", "12x"]);
});

test("grades are counted by letter", () => {
  assert.equal(totalGrades({ s: 1, a: 2, b: 3, c: 4 }), 10);
});

test("a running check is replaced by its result, red keeps the end of the output", () => {
  const state = reduce([{ type: "turn_finished" }, verification("running"), verification("failed", "error[E0425]")]);
  const blocks = state.blocks.filter((block) => block.kind === "turn-verify");
  assert.equal(blocks.length, 1);
  assert.deepEqual(
    blocks[0].kind === "turn-verify" && [blocks[0].state, blocks[0].output],
    ["failed", "error[E0425]"],
  );
});

test("a stopped check leaves nothing in the chat", () => {
  const state = reduce([verification("running"), verification("cancelled")]);
  assert.equal(state.blocks.some((block) => block.kind === "turn-verify"), false);
});

test("a grade and a calibrating turn both end up as a badge", () => {
  const graded = reduce([{ type: "turn_grade", grade: "A", ratio: 0.8, calibration: null, weight: "output" }]);
  const calibrating = reduce([{ type: "turn_grade", grade: null, ratio: null, calibration: 3, weight: "output" }]);
  assert.deepEqual(graded.blocks.map((block) => block.kind), ["turn-grade"]);
  assert.deepEqual(calibrating.blocks.map((block) => block.kind === "turn-grade" && block.calibration), [3]);
});

test("the ghost sits at the median and this turn moves left when it is cheaper", () => {
  assert.deepEqual(ghostTrack(1), { ghost: 50, turn: 50 });
  assert.equal(ghostTrack(0.5).turn, 25);
  assert.ok(ghostTrack(0.8).turn < ghostTrack(1.2).turn);
});

test("the ghost track stops at its edges", () => {
  assert.equal(ghostTrack(0).turn, 0);
  assert.equal(ghostTrack(7).turn, 100);
});
