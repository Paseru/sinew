import { useSyncExternalStore } from "react";

const KEY = "claake.gameLayer";

function read(): boolean {
  try {
    return window.localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

const subscribe = (notify: () => void) => {
  window.addEventListener("storage", notify);
  return () => window.removeEventListener("storage", notify);
};

/** Whether the light game layer (lesson cards, sub-agent visitors in Claaky's room) is on. */
export function useGameLayer(): boolean {
  return useSyncExternalStore(subscribe, read, () => true);
}
