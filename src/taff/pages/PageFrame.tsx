import { convertFileSrc } from "@tauri-apps/api/core";
import type { TaffDocument } from "../documents/api";
import "./pages.css";

/**
 * A page made by Claaky, isolated: its scripts run, but reach neither the app, nor the files, nor the network.
 * `still` makes it a picture: it cannot be clicked or focused.
 */
export function PageFrame({ doc, still = false }: { doc: TaffDocument; still?: boolean }) {
  return (
    <iframe className="taff-page" title={doc.name} sandbox="allow-scripts allow-forms allow-modals"
      src={`${convertFileSrc(doc.fullPath, "claake-page")}?v=${doc.modifiedMs}`}
      data-still={still || undefined} tabIndex={still ? -1 : undefined} aria-hidden={still || undefined} />
  );
}
