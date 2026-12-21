import type { RlmAgentInfo } from "../types";

export const MAX_VISITORS = 4;

export type VisitorPose = "working" | "done" | "error";
export type Visitor = { id: string; name: string; status: RlmAgentInfo["status"]; pose: VisitorPose };

const POSE: Record<RlmAgentInfo["status"], VisitorPose> = { running: "working", completed: "done", error: "error" };
/** Lower is shown first when the room is full: failures and live work beat finished work. */
const PRIORITY: Record<RlmAgentInfo["status"], number> = { error: 0, running: 1, completed: 2 };

/**
 * Sub-agents shown in Claaky's room: at most `max`, in list order, plus how many are left out.
 * When the list is longer, errors then running agents take the places first.
 */
export function roomVisitors(
  agents: readonly RlmAgentInfo[] | undefined,
  max = MAX_VISITORS,
): { visitors: Visitor[]; more: number } {
  const list = agents ?? [];
  const kept = new Set(
    list
      .map((agent, index) => ({ index, rank: PRIORITY[agent.status] }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .slice(0, max)
      .map((entry) => entry.index),
  );
  const visitors = list
    .filter((_, index) => kept.has(index))
    .map((agent) => ({ id: agent.id, name: agent.name, status: agent.status, pose: POSE[agent.status] }));
  return { visitors, more: list.length - visitors.length };
}
