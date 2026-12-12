import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api } from "./ipc";

export type FactoryMode = "feature" | "bug";
export type FactoryState =
  | "Spec" | "AwaitingSpecApproval" | "Contract" | "AwaitingContractApproval"
  | "Implement" | "AwaitingInfraApproval" | "Review" | "Integrate"
  | "AwaitingPolicyApproval" | "Escalated" | "Done" | "Aborted";

export interface FactoryRun {
  id: string; workspace: string; mode: FactoryMode; intent: string; state: FactoryState;
  activity: string; attempt: number; reviewRounds: number; artifact: string; question: string;
  error: string; verdict: string; branch: string; worktree: string; proof: string; policySha256: string;
}
export interface FactorySettings { spec: string; implement: string; review: string; idleSeconds: number }
export interface FactoryPolicy { exists: boolean; approved: boolean; sha256: string; content: string; error: string }
export type FactoryEcosystem = "python" | "node" | "rust";

export const IDLE_DEFAULT = 600;
export const IDLE_MIN = 60;
export const IDLE_MAX = 3600;

export function clampIdle(value: number): number {
  if (!Number.isFinite(value)) return IDLE_DEFAULT;
  return Math.min(IDLE_MAX, Math.max(IDLE_MIN, Math.round(value)));
}

export type FactoryCommand =
  | { kind: "start"; mode: FactoryMode; intent: string }
  | { kind: "empty"; mode: FactoryMode };

/** `/factory <intent>` and `/factory-bug <description>`; anything else is a normal message. */
export function parseFactoryCommand(text: string): FactoryCommand | null {
  const m = /^\s*\/(factory-bug|factory)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const mode: FactoryMode = m[1] === "factory-bug" ? "bug" : "feature";
  const intent = (m[2] ?? "").trim();
  return intent ? { kind: "start", mode, intent } : { kind: "empty", mode };
}

const WAITING = new Set<FactoryState>([
  "AwaitingSpecApproval", "AwaitingContractApproval", "AwaitingInfraApproval", "AwaitingPolicyApproval",
]);

export const isTerminal = (s: FactoryState) => s === "Done" || s === "Aborted";
export const isWaitingForHuman = (s: FactoryState) => WAITING.has(s) || s === "Escalated";

export interface FactoryActions { approve: boolean; amend: boolean; abort: boolean; approvePolicy: boolean }

/** Which buttons a card shows. Approving a policy is a different command from approving a step. */
export function runActions(run: Pick<FactoryRun, "state">): FactoryActions {
  const s = run.state;
  const policy = s === "AwaitingPolicyApproval";
  return {
    approve: WAITING.has(s) && !policy,
    approvePolicy: policy,
    amend: (WAITING.has(s) && !policy) || s === "Escalated",
    abort: !isTerminal(s),
  };
}

/** Replace the run with the same id, or add it first; keeps the order of the others. */
export function upsertRun(runs: FactoryRun[], run: FactoryRun): FactoryRun[] {
  const i = runs.findIndex((r) => r.id === run.id);
  if (i < 0) return [run, ...runs];
  const next = runs.slice();
  next[i] = run;
  return next;
}

/** Active runs first, then the three most recent finished ones. */
export function visibleRuns(runs: FactoryRun[]): FactoryRun[] {
  return [...runs.filter((r) => !isTerminal(r.state)), ...runs.filter((r) => isTerminal(r.state)).slice(0, 3)];
}

/** Pure part of Workspace interception; `notify` receives the run or an error. */
export async function handleFactoryText(
  text: string,
  workspace: string,
  start: (workspace: string, mode: FactoryMode, intent: string) => Promise<FactoryRun>,
): Promise<{ handled: false } | { handled: true; run?: FactoryRun; error?: "empty" | string; mode?: FactoryMode }> {
  const cmd = parseFactoryCommand(text);
  if (!cmd) return { handled: false };
  if (cmd.kind === "empty") return { handled: true, error: "empty", mode: cmd.mode };
  try {
    return { handled: true, run: await start(workspace, cmd.mode, cmd.intent) };
  } catch (err) {
    return { handled: true, error: String(err) };
  }
}

const bus = new EventTarget();
export function publishFactoryRun(run: FactoryRun) {
  bus.dispatchEvent(new CustomEvent<FactoryRun>("run", { detail: run }));
}

export function useFactoryRuns(workspace: string): FactoryRun[] {
  const [runs, setRuns] = useState<FactoryRun[]>([]);
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    const apply = (run: FactoryRun) => {
      if (alive && run.workspace === workspace) setRuns((prev) => upsertRun(prev, run));
    };
    setRuns([]);
    api.factoryList(workspace).then((list) => alive && setRuns(list)).catch(() => {});
    void listen<FactoryRun>("factory-updated", (e) => apply(e.payload)).then((fn) => (alive ? (unlisten = fn) : fn()));
    const onBus = (e: Event) => apply((e as CustomEvent<FactoryRun>).detail);
    bus.addEventListener("run", onBus);
    return () => {
      alive = false;
      unlisten?.();
      bus.removeEventListener("run", onBus);
    };
  }, [workspace]);
  return runs;
}
