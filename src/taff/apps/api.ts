import { invoke } from "@tauri-apps/api/core";

export type Access = { everywhere: boolean; spaces: string[] };
export type ConnectedApp = { id: string; name: string; access: Access; signedIn: boolean };
export type CatalogueApp = {
  id: string;
  serverId: string;
  name: string;
  benefitFr: string;
  benefitEn: string;
  category: "google" | "notes" | "tasks" | "calendar" | "create" | "forms" | "meetings" | "business" | "research" | "everything";
  connected: boolean;
  /** Google only signs in apps it knows: the user must first create a key there. */
  needsKey: boolean;
};
/** `claaky` and `free` (conversations without project) have an empty name. */
export type SpaceChoice = { id: string; name: string };
export type AppsView = { connected: ConnectedApp[]; catalogue: CatalogueApp[]; spaces: SpaceChoice[] };
export type ConnectInput = { appId?: string; name?: string; url?: string };

export const FREE_SPACE = "free";
export const COMPANION_SPACE = "claaky";

export const appsApi = {
  list: () => invoke<AppsView>("taff_apps_list"),
  prepare: (input: ConnectInput) => invoke<string>("taff_apps_prepare", { input }),
  saveGoogleKey: (id: string, secret: string) => invoke<void>("taff_apps_save_google_key", { id, secret }),
  allow: (id: string, access: Access) => invoke<Access>("taff_apps_allow", { id, ...access }),
  remove: (id: string) => invoke<void>("taff_apps_remove", { id }),
};
