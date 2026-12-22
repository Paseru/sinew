import { useSyncExternalStore } from "react";

const EVENTS = ["focus", "blur"] as const;

function subscribe(notify: () => void) {
  EVENTS.forEach((event) => window.addEventListener(event, notify));
  return () => EVENTS.forEach((event) => window.removeEventListener(event, notify));
}

/** True while the user has this window in front of them: what is on the screen can count as read. */
export const usePresent = (): boolean => useSyncExternalStore(subscribe, () => document.hasFocus());
