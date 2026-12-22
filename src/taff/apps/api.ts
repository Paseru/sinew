import { invoke } from "@tauri-apps/api/core";

export type Access = { everywhere: boolean; spaces: string[] };
export type ConnectedApp = { id: string; name: string; access: Access; signedIn: boolean };
export type CatalogueApp = {
  id: string;
  serverId: string;
  name: string;
  benefitFr: string;
  benefitEn: string;
  category: "notes" | "tasks" | "calendar" | "boards";
  connected: boolean;
};
/** `free` is the free conversations; its name is empty. */
export type SpaceChoice = { id: string; name: string };
export type AppsView = { connected: ConnectedApp[]; catalogue: CatalogueApp[]; spaces: SpaceChoice[] };
export type ConnectInput = { appId?: string; name?: string; url?: string };

export const FREE_SPACE = "free";

export const appsApi = {
  list: () => invoke<AppsView>("taff_apps_list"),
  prepare: (input: ConnectInput) => invoke<string>("taff_apps_prepare", { input }),
  allow: (id: string, access: Access) => invoke<Access>("taff_apps_allow", { id, ...access }),
  remove: (id: string) => invoke<void>("taff_apps_remove", { id }),
};
