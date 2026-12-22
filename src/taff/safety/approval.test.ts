import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalDetails, approvalSentence } from "./approval";
import { SAFETY_TEXT } from "./text";

const t = SAFETY_TEXT.fr;

test("an app action is announced in plain words", () => {
  assert.equal(
    approvalSentence("mcp__gmail__send_email", "Gmail · send_email", t),
    "Claaky veut utiliser Gmail pour faire ceci : « Send email ».",
  );
  assert.equal(approvalSentence("mcp__x", undefined, t), t.other);
  assert.equal(approvalSentence("python", "script.py", t), t.code);
});

test("the details are lines, without raw syntax", () => {
  const args = JSON.stringify({ to: ["a@b.fr", "c@d.fr"], subject: "Réunion", event: { startDate: "lundi" }, cc: null });
  assert.deepEqual(approvalDetails(args), [
    { label: "To", value: "a@b.fr, c@d.fr" },
    { label: "Subject", value: "Réunion" },
    { label: "Event › Start date", value: "lundi" },
  ]);
  assert.deepEqual(approvalDetails("{"), []);
});
