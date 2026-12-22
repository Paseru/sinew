import { test } from "node:test";
import assert from "node:assert/strict";
import { describeSchedule } from "./format";

const at = (repeat: Parameters<typeof describeSchedule>[0]["repeat"]) => ({ repeat, hour: 8, minute: 0 });

test("a schedule reads like a sentence in both languages", () => {
  assert.equal(describeSchedule(at({ kind: "weekly", days: [1] }), "fr"), "Chaque lundi à 08:00");
  assert.equal(describeSchedule(at({ kind: "weekly", days: [4, 1] }), "fr"), "Chaque lundi et jeudi à 08:00");
  assert.equal(describeSchedule(at({ kind: "daily" }), "en"), "Every day at 08:00");
  assert.equal(describeSchedule(at({ kind: "monthly", day: 1 }), "fr"), "Le 1er de chaque mois à 08:00");
  assert.equal(describeSchedule(at({ kind: "monthly", day: 22 }), "en"), "On the 22nd of each month at 08:00");
});
