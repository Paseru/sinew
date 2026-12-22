import { useSyncExternalStore } from "react";

/** On/off display setting kept in localStorage and shared by every mounted component. */
export function createLocalSwitch(key: string, defaultOn: boolean) {
  const listeners = new Set<() => void>();

  const read = (): boolean => {
    try {
      const value = localStorage.getItem(key);
      return value === null ? defaultOn : value !== "off";
    } catch {
      return defaultOn;
    }
  };

  const set = (enabled: boolean) => {
    try {
      localStorage.setItem(key, enabled ? "on" : "off");
    } catch {
      // localStorage can be unavailable: the setting then stays at its default.
    }
    listeners.forEach((listener) => listener());
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    window.addEventListener("storage", listener);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", listener);
    };
  };

  const useSwitch = (): boolean => useSyncExternalStore(subscribe, read, () => defaultOn);

  return { read, set, useSwitch };
}
