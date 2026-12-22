import { useSyncExternalStore } from "react";

/** What the window shows: Claake Code, everyday work, or research. */
export type AppMode = "code" | "taff" | "research";

const KEY = "claake.mode";
const listeners = new Set<() => void>();

function read(): AppMode {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "taff" || saved === "research" ? saved : "code";
  } catch {
    return "code";
  }
}

export function setAppMode(mode: AppMode) {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    // localStorage can be unavailable: the window then stays in Claake Code.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export const useAppMode = (): AppMode => useSyncExternalStore(subscribe, read, () => "code");
