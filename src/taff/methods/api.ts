import { invoke } from "@tauri-apps/api/core";

export type Method = {
  id: string;
  title: string;
  when: string;
  how: string;
  enabled: boolean;
  projectId: string | null;
};
/** What the form edits. No `id`: a new method. */
export type Draft = { id?: string | null; title: string; when: string; how: string; projectId: string | null };
export type MethodsView = { methods: Method[]; leftOut: string[]; maxMethodChars: number; maxPromptChars: number };
export type Pack = { id: string; title: string; description: string; methodTitles: string[]; installed: boolean };

export const methodsApi = {
  list: (projectId: string | null) => invoke<MethodsView>("taff_methods", { projectId }),
  save: (draft: Draft) => invoke<Method>("taff_save_method", { draft }),
  setEnabled: (id: string, enabled: boolean) => invoke<void>("taff_set_method_enabled", { id, enabled }),
  remove: (id: string) => invoke<void>("taff_delete_method", { id }),
  packs: (lang: string, projectId: string | null) => invoke<Pack[]>("taff_method_packs", { lang, projectId }),
  installPack: (packId: string, lang: string, projectId: string | null) =>
    invoke<void>("taff_install_pack", { packId, lang, projectId }),
  fromReply: (text: string) => invoke<Draft | null>("taff_method_from_reply", { text }),
};
