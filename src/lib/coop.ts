import type { RlmAgentInfo } from "../types";

export type Coop = {
  total: number;
  running: number;
  completed: number;
  failed: number;
  /** The root turn passed its check, nothing still runs and at least one sub-agent finished. */
  celebrate: boolean;
};

type TurnBlock = { kind: string; state?: string };

/** True when the turn has ended and its last check passed. The check is the only thing that counts. */
export function rootTurnVerified(blocks: readonly TurnBlock[], streaming: boolean): boolean {
  if (streaming) return false;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.kind === "turn-duration" || block.kind === "turn-grade") continue;
    return block.kind === "turn-verify" && block.state === "passed";
  }
  return false;
}

/**
 * Sub-agents working on the same root turn. Only status counts: the events carry no per-agent
 * tokens or results, so nothing here ranks or credits an agent. Null below two agents.
 */
export function coopSummary(agents: readonly RlmAgentInfo[] | undefined, verified: boolean): Coop | null {
  const list = agents ?? [];
  if (list.length < 2) return null;
  const count = (status: RlmAgentInfo["status"]) => list.filter((a) => a.status === status).length;
  const running = count("running");
  const completed = count("completed");
  return {
    total: list.length,
    running,
    completed,
    failed: count("error"),
    celebrate: verified && running === 0 && completed > 0,
  };
}
