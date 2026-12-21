import { useSyncExternalStore } from "react";

/** Settings > Tools > Game layer: grade badge after a verified turn and grade distribution in the usage page. On by default. */
const KEY = "claake.gameLayer";

const listeners = new Set<() => void>();

export function readGameLayer(): boolean {
  try {
    return localStorage.getItem(KEY) !== "off";
  } catch {
    return true;
  }
}

export function setGameLayer(enabled: boolean) {
  try {
    localStorage.setItem(KEY, enabled ? "on" : "off");
  } catch {
    // localStorage can be unavailable: the switch then only lasts until the next start.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useGameLayer(): boolean {
  return useSyncExternalStore(subscribe, readGameLayer, () => true);
}
