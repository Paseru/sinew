import { test } from "node:test";
import assert from "node:assert/strict";
import { describeSchedule } from "./format";

const at = (repeat: Parameters<typeof describeSchedule>[0]["repeat"]) => ({ repeat, hour: 8, minute: 0 });

test("a schedule reads like a sentence in both languages", () => {
  const once = { repeat: { kind: "once" as const, date: "2026-12-24" }, hour: 10, minute: 0 };
  assert.equal(describeSchedule(once, "fr"), "Une fois, jeudi 24 décembre à 10:00");
  assert.equal(describeSchedule(at({ kind: "weekly", days: [1] }), "fr"), "Chaque lundi à 08:00");
  assert.equal(describeSchedule(at({ kind: "weekly", days: [4, 1] }), "fr"), "Chaque lundi et jeudi à 08:00");
  assert.equal(describeSchedule(at({ kind: "daily" }), "en"), "Every day at 08:00");
  assert.equal(describeSchedule(at({ kind: "monthly", day: 1 }), "fr"), "Le 1er de chaque mois à 08:00");
  assert.equal(describeSchedule(at({ kind: "monthly", day: 22 }), "en"), "On the 22nd of each month at 08:00");
});
