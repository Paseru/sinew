import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatBlock } from "../../components/chat/stream";
import { currentStep, showsInTaff } from "./simpleView";

const tool = (name: string, extra: object = {}): ChatBlock => ({ kind: "tool", id: name, name, status: "running", ...extra });

test("Taff hides tools but keeps what needs the user", () => {
  assert.equal(showsInTaff(tool("bash")), false);
  assert.equal(showsInTaff(tool("bash", { approvalPending: true })), true);
  assert.equal(showsInTaff(tool("question")), true);
  assert.equal(showsInTaff({ kind: "thinking", id: "t", text: "…" }), false);
  assert.equal(showsInTaff({ kind: "assistant-text", id: "a", text: "Voici." }), true);
});

test("the step names the tool still running, and falls back to thinking", () => {
  assert.equal(currentStep([tool("read"), tool("python")]), "compute");
  assert.equal(currentStep([tool("read"), tool("python", { status: "done" })]), "read");
  assert.equal(currentStep([tool("read_document")]), "read");
  assert.equal(currentStep([tool("create_document")]), "write");
  assert.equal(currentStep([tool("unknown_tool")]), "think");
  assert.equal(currentStep([]), "think");
});
