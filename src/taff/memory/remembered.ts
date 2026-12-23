import type { ChatBlock } from "../../components/chat/stream";

const MEMORY_FILE = "AGENTS.md";

/** What the last turn added to the memory: the user must see it, since the work of Claaky stays out of the chat. */
export function remembered(blocks: ChatBlock[]): string[] {
  const asked = blocks.map((block) => block.kind).lastIndexOf("user-text");
  const lines = blocks
    .slice(asked + 1)
    .flatMap((block) => (block.kind === "tool" ? block.fileChanges ?? [] : []))
    .filter((change) => change.relativePath === MEMORY_FILE)
    .flatMap((change) => change.lines);
  const facts = (kind: "added" | "removed") =>
    lines.filter((line) => line.kind === kind).flatMap((line) => /^\s*[-*]\s+(.+)$/.exec(line.text)?.[1].trim() ?? []);
  const removed = new Set(facts("removed"));
  return [...new Set(facts("added"))].filter((fact) => !removed.has(fact));
}
