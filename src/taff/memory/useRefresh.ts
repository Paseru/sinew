import { useEffect } from "react";

/** Runs `load` now, and again each time the window gets the focus back. */
export function useRefresh(load: () => Promise<void>) {
  useEffect(() => {
    void load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);
}
