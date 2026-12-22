import { createLocalSwitch } from "./localSwitch";

/** Settings > Tools > RLM details: Python cells, turn usage, finished sub-agents and the full trust notice. Off by default. */
const rlmDetails = createLocalSwitch("claake.rlmDetails", false);

export const readRlmDetails = rlmDetails.read;
export const setRlmDetails = rlmDetails.set;
export const useRlmDetails = rlmDetails.useSwitch;

type ToolBlock = { name: string; isError?: boolean; approvalPending?: boolean; images?: unknown[] };

/** A Python cell the quiet view leaves out. Failures, approvals and images still need the user's eyes. */
export function isQuietPythonCell(block: ToolBlock): boolean {
  return block.name === "ipython" && !block.isError && !block.approvalPending && !block.images?.length;
}
