import { invoke } from "@tauri-apps/api/core";

export type TaffProject = { id: string; name: string; path: string; createdAtMs: number };
export type TaffHome = { freePath: string; projects: TaffProject[] };

export const spacesApi = {
  home: () => invoke<TaffHome>("taff_home"),
  create: (name: string, goal: string) => invoke<TaffProject>("taff_create_project", { name, goal }),
  rename: (id: string, name: string) => invoke<TaffProject>("taff_rename_project", { id, name }),
  archive: (id: string) => invoke<void>("taff_archive_project", { id }),
};
