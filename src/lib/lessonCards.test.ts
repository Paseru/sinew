import { test } from "node:test";
import assert from "node:assert/strict";
import { lessonGainPoints, lessonRarity } from "./lessonCards";

const lesson = (scoreWithout: number | null, scoreWith: number | null, status = "validated", benchRuns = 3) => ({
  status: status as "validated",
  scoreWithout,
  scoreWith,
  benchRuns,
});

test("gain is the score difference in whole points", () => {
  assert.equal(lessonGainPoints(lesson(0.5, 0.75)), 25);
  assert.equal(lessonGainPoints(lesson(2 / 3, 1)), 33);
});

test("a lesson never measured has no gain", () => {
  assert.equal(lessonGainPoints(lesson(null, null)), null);
  assert.equal(lessonGainPoints(lesson(0.2, 0.9, "validated", 0)), null);
});

test("rarity thresholds: common > 0, rare >= 20 points, epic >= 40 points", () => {
  assert.equal(lessonRarity(lesson(0.5, 0.5)), null);
  assert.equal(lessonRarity(lesson(0.5, 0.6)), "common");
  assert.equal(lessonRarity(lesson(0.6, 0.8)), "rare");
  assert.equal(lessonRarity(lesson(0.3, 0.7)), "epic");
  assert.equal(lessonRarity(lesson(0, 1)), "epic");
});

test("floating point noise does not move a lesson below a threshold", () => {
  assert.equal(lessonRarity(lesson(0.8, 1)), "rare");
  assert.equal(lessonRarity(lesson(0.1, 0.5)), "epic");
});

test("only validated lessons with a measured positive gain get a rarity", () => {
  assert.equal(lessonRarity(lesson(0, 1, "candidate")), null);
  assert.equal(lessonRarity(lesson(0, 1, "rejected")), null);
  assert.equal(lessonRarity(lesson(null, null)), null);
  assert.equal(lessonRarity(lesson(0.9, 0.5)), null);
});
