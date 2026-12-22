import { invoke } from "@tauri-apps/api/core";

export type MemoryGroup = { title: string; lines: string[] };
export type ProjectMemoryData = { goal: string; items: string[]; groups: MemoryGroup[]; version: string };
/** `saved` is false when Claaky wrote in the memory meanwhile: nothing was written, `memory` is the fresh content. */
export type SaveOutcome = { saved: boolean; memory: ProjectMemoryData };

export const memoryApi = {
  project: (projectId: string) => invoke<ProjectMemoryData>("taff_project_memory", { projectId }),
  saveProject: (projectId: string, goal: string, items: string[], version: string) =>
    invoke<SaveOutcome>("taff_save_project_memory", { projectId, goal, items, version }),
  personal: () => invoke<string[]>("taff_personal_memory"),
  savePersonal: (items: string[]) => invoke<string[]>("taff_save_personal_memory", { items }),
};
