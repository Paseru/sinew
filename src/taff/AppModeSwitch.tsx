import { setTaffMode, useTaffMode } from "./appMode";
import { useText } from "./useText";
import "./appModeSwitch.css";

const TEXT = {
  fr: { label: "Mode de l'application", code: "Coder", taff: "Travailler sans code" },
  en: { label: "App mode", code: "Write code", taff: "Work without code" },
};

/** Switches the window between Claake Code and Claake Taff. */
export function AppModeSwitch() {
  const taff = useTaffMode();
  const t = useText(TEXT);
  return (
    <div className="app-mode" role="group" aria-label={t.label}>
      <button type="button" aria-pressed={!taff} title={t.code} onClick={() => setTaffMode(false)}>
        Code
      </button>
      <button type="button" aria-pressed={taff} title={t.taff} onClick={() => setTaffMode(true)}>
        Taff
      </button>
    </div>
  );
}
