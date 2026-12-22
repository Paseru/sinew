import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { setAppMode, useAppMode, type AppMode } from "./appMode";
import { useText } from "./useText";
import "./appModeSwitch.css";

const TEXT = {
  fr: { label: "Mode de l'application", news: "Du nouveau dans Taff", code: ["Code", "Coder"], taff: ["Taff", "Travailler sans code"], research: ["Recherche", "Chercher sur l'IA et le logiciel"] },
  en: { label: "App mode", news: "Something new in Taff", code: ["Code", "Write code"], taff: ["Taff", "Work without code"], research: ["Research", "Research on AI and software"] },
};
const MODES: AppMode[] = ["code", "taff", "research"];

/** True while Claaky or a colleague said something that is not read yet. */
function useTaffNews(): boolean {
  const [news, setNews] = useState(false);
  useEffect(() => {
    const load = () => void invoke<boolean>("taff_news").then(setNews, console.error);
    load();
    const stops = ["taff-companion-changed", "taff-rooms-changed"].map((event) => listen(event, load));
    return () => stops.forEach((stop) => void stop.then((off) => off()));
  }, []);
  return news;
}

/** Switches the window between Claake Code, everyday work and research. */
export function AppModeSwitch() {
  const mode = useAppMode();
  const news = useTaffNews();
  const t = useText(TEXT);
  return (
    <div className="app-mode" role="group" aria-label={t.label}>
      {MODES.map((entry) => {
        const told = news && entry === "taff" && mode !== "taff";
        return (
          <button key={entry} type="button" aria-pressed={mode === entry} title={told ? t.news : t[entry][1]} data-news={told || undefined} onClick={() => setAppMode(entry)}>
            {t[entry][0]}
          </button>
        );
      })}
    </div>
  );
}
