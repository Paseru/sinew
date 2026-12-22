import { invoke } from "@tauri-apps/api/core";

export type Repeat = { kind: "once"; date: string } | { kind: "daily" } | { kind: "weekly"; days: number[] } | { kind: "monthly"; day: number };
export type Schedule = { repeat: Repeat; hour: number; minute: number };

export type Automation = {
  id: string;
  title: string;
  request: string;
  spacePath: string;
  schedule: Schedule;
  enabled: boolean;
  lastRunMs: number | null;
  lastResult: "done" | "failed" | "missed" | null;
  lastConversation: string | null;
  offReason: "failures" | null;
  nextRunMs: number | null;
};

export type Draft = Pick<Automation, "title" | "request" | "spacePath" | "schedule">;

export const automationsApi = {
  list: () => invoke<Automation[]>("taff_automations"),
  create: (draft: Draft) => invoke<Automation>("taff_create_automation", { draft }),
  update: (id: string, draft: Draft) => invoke<void>("taff_update_automation", { id, draft }),
  remove: (id: string) => invoke<void>("taff_delete_automation", { id }),
  enable: (id: string, enabled: boolean) => invoke<void>("taff_enable_automation", { id, enabled }),
  run: (id: string) => invoke<"started" | "busy" | "limit">("taff_run_automation", { id }),
};
