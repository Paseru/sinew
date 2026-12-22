import { invoke } from "@tauri-apps/api/core";

export type Link = { id: string; url: string; /** False when the file changed after it was sent. */ upToDate: boolean };
export type Links = { current: Link | null; others: { id: string; name: string }[] };

export const linksApi = {
  get: (space: string, path: string) => invoke<Links>("taff_links", { space, path }),
  /** Creates the link, or sends the latest version behind the same link. */
  share: (space: string, path: string) => invoke<Link>("taff_share", { space, path }),
  stop: (id: string) => invoke<void>("taff_unshare", { id }),
};
