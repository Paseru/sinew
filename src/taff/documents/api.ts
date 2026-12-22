import { invoke } from "@tauri-apps/api/core";

export type DocumentKind = "document" | "sheet" | "slides" | "pdf" | "image" | "text" | "page" | "other";
export type Folder = "Documents" | "Creations";
export type TaffDocument = {
  /** Path inside the space: what the other commands take. */
  path: string;
  name: string;
  kind: DocumentKind;
  size: number;
  modifiedMs: number;
  /** Absolute path, only for the preview. */
  fullPath: string;
};

export const documentsApi = {
  list: (space: string, folder: Folder, sinceMs: number | null = null) =>
    invoke<TaffDocument[]>("taff_list_documents", { space, folder, sinceMs }),
  import: (space: string, sources: string[]) => invoke<TaffDocument[]>("taff_import_documents", { space, sources }),
  rename: (space: string, path: string, name: string) => invoke<void>("taff_rename_document", { space, path, name }),
  trash: (space: string, path: string) => invoke<void>("taff_trash_document", { space, path }),
  open: (space: string, path: string) => invoke<void>("taff_open_document", { space, path }),
  reveal: (space: string, path: string) => invoke<void>("taff_reveal_document", { space, path }),
};
