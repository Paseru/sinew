import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatBlock } from "../../components/chat/stream";
import { remembered } from "./remembered";

const line = (kind: "added" | "removed" | "context", text: string) => ({ kind, text });
const tool = (relativePath: string, ...lines: ReturnType<typeof line>[]) =>
  ({ kind: "tool", fileChanges: [{ relativePath, kind: "modified", summary: "", binary: false, truncated: false, lines }] }) as unknown as ChatBlock;
const asks = { kind: "user-text" } as unknown as ChatBlock;

test("only what the last turn added to the memory is told", () => {
  const blocks = [
    asks,
    tool("AGENTS.md", line("added", "- Vieux fait")),
    asks,
    tool("Creations/liste.md", line("added", "- Lait")),
    tool("AGENTS.md", line("context", "## À retenir"), line("removed", "- Réponses courtes"), line("added", "- Réponses courtes"), line("added", "- Paul est coach"), line("added", "")),
  ];
  assert.deepEqual(remembered(blocks), ["Paul est coach"]);
  assert.deepEqual(remembered([asks]), []);
});
