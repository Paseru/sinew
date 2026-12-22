import type { ChatBlock } from "../../components/chat/stream";
import type { Step } from "./text";

const STEP_BY_TOOL: Record<string, Step> = {
  read: "read",
  read_document: "read",
  grep: "read",
  glob: "read",
  mgrep: "read",
  write_file: "write",
  edit_file: "write",
  create_document: "write",
  bash: "compute",
  bash_input: "compute",
  python: "compute",
  web_search: "web",
  web_fetch: "web",
  create_image: "image",
  search_papers: "papers",
  read_paper: "source",
};

/** Taff shows words, questions, approvals and images. Tools and measurements stay out of the chat. */
export function showsInTaff(block: ChatBlock): boolean {
  switch (block.kind) {
    case "user-text":
    case "assistant-text":
    case "plan":
    case "compaction-failed":
      return true;
    case "tool":
      return block.name === "question" || Boolean(block.approvalPending) || Boolean(block.images?.length);
    default:
      return false;
  }
}

/** Everyday name of what the assistant is doing right now. */
export function currentStep(blocks: ChatBlock[]): Step {
  const running = blocks.filter((block) => block.kind === "tool" && block.status === "running").at(-1);
  if (running?.kind === "tool" && running.approvalPending) return "wait";
  return (running?.kind === "tool" && STEP_BY_TOOL[running.name]) || "think";
}
