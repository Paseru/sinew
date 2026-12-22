import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type FollowSettings = {
  /** Time of the morning summary, in minutes after midnight, or null. */
  morning: number | null;
  /** Hours between two looks at the applications; 0 is never. */
  everyHours: number;
  follow: string;
  english: boolean;
};
export type Companion = {
  spacePath: string;
  /** The one conversation that never ends. */
  conversation: string;
  settings: FollowSettings;
  unread: boolean;
  lastLookMs: number | null;
};

export const companionApi = {
  get: () => invoke<Companion>("taff_companion"),
  set: (settings: FollowSettings) => invoke<void>("taff_companion_set", { settings }),
  seen: () => invoke<void>("taff_companion_seen"),
  /** False when Claaky is already busy. */
  look: () => invoke<boolean>("taff_companion_look"),
};

export function useCompanion(): Companion | null {
  const [companion, setCompanion] = useState<Companion | null>(null);
  useEffect(() => {
    const load = () => void companionApi.get().then(setCompanion, console.error);
    load();
    const stop = listen("taff-companion-changed", load);
    return () => void stop.then((off) => off());
  }, []);
  return companion;
}
