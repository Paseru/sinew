import { invoke } from "@tauri-apps/api/core";

export type SpaceKind = "everyday" | "research";
export type TaffProject = { id: string; name: string; kind: SpaceKind; path: string; createdAtMs: number };
export type TaffHome = { freePath: string; researchPath: string; companionPath: string; projects: TaffProject[] };

export const spacesApi = {
  home: () => invoke<TaffHome>("taff_home"),
  create: (kind: SpaceKind, name: string, goal: string) => invoke<TaffProject>("taff_create_project", { kind, name, goal }),
  rename: (id: string, name: string) => invoke<TaffProject>("taff_rename_project", { id, name }),
  archive: (id: string) => invoke<void>("taff_archive_project", { id }),
};
