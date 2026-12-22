import { setAppMode, useAppMode, type AppMode } from "./appMode";
import { useText } from "./useText";
import "./appModeSwitch.css";

const TEXT = {
  fr: { label: "Mode de l'application", code: ["Code", "Coder"], taff: ["Taff", "Travailler sans code"], research: ["Recherche", "Chercher sur l'IA et le logiciel"] },
  en: { label: "App mode", code: ["Code", "Write code"], taff: ["Taff", "Work without code"], research: ["Research", "Research on AI and software"] },
};
const MODES: AppMode[] = ["code", "taff", "research"];

/** Switches the window between Claake Code, everyday work and research. */
export function AppModeSwitch() {
  const mode = useAppMode();
  const t = useText(TEXT);
  return (
    <div className="app-mode" role="group" aria-label={t.label}>
      {MODES.map((entry) => (
        <button key={entry} type="button" aria-pressed={mode === entry} title={t[entry][1]} onClick={() => setAppMode(entry)}>
          {t[entry][0]}
        </button>
      ))}
    </div>
  );
}
