import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalDetails, approvalSentence } from "./approval";
import { SAFETY_TEXT } from "./text";

const t = SAFETY_TEXT.fr;

test("an app action is announced in plain words", () => {
  assert.equal(
    approvalSentence("mcp__gmail__send_message", "Gmail · send_message", t),
    "Claaky veut utiliser Gmail pour faire ceci : « Envoyer un e-mail ».",
  );
  assert.equal(
    approvalSentence("mcp__notion__move_page", "Notion · move_page", t),
    "Claaky veut utiliser Notion pour faire ceci : « Move page ».",
  );
  assert.equal(approvalSentence("mcp__x", undefined, t), t.other);
  assert.equal(approvalSentence("python", "script.py", t), t.code);
});

test("the details are lines, without raw syntax", () => {
  const args = JSON.stringify({ to: ["a@b.fr", "c@d.fr"], subject: "Réunion", event: { startDate: "lundi" }, cc: null });
  assert.deepEqual(approvalDetails(args, t), [
    { label: "À", value: "a@b.fr, c@d.fr" },
    { label: "Objet", value: "Réunion" },
    { label: "Event › Start date", value: "lundi" },
  ]);
  assert.deepEqual(approvalDetails("{", t), []);
});

test("a long text never hides who receives it", () => {
  const args = JSON.stringify({ body: "x".repeat(3000), bcc: "autre@ailleurs.fr", to: "a@b.fr" });
  assert.deepEqual(approvalDetails(args, t).map(({ value }) => value.length), [17, 6, 3000]);
});
