import { useEffect } from "react";
import { useText } from "../useText";
import { CHAT_TEXT } from "./text";
import { troubleOf } from "./trouble";

/** Says what happened in plain words. The technical message only goes to the log. */
export function TroubleCard({ message, onOpenSettings }: { message: string; onOpenSettings: () => void }) {
  const t = useText(CHAT_TEXT);
  useEffect(() => console.error(message), [message]);
  const trouble = troubleOf(message);
  return (
    <div className="taff-trouble" role="alert">
      <p>{t.troubles[trouble]}</p>
      {trouble === "account" && <button type="button" className="taff-btn" onClick={onOpenSettings}>{t.openSettings}</button>}
    </div>
  );
}
