import { useState, type FormEvent } from "react";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import { roomsApi } from "./api";
import { roomError, ROOMS_TEXT } from "./text";

const NAME_KEY = "claake.taffFirstName";
export const savedName = () => localStorage.getItem(NAME_KEY) ?? "";
export const saveName = (name: string) => localStorage.setItem(NAME_KEY, name.trim());

/** Opens a discussion, or joins the one of an invitation. */
export function EnterDialog({ join, onEntered, onClose }: { join: boolean; onEntered: (id: string) => void; onClose: () => void }) {
  const t = useText(ROOMS_TEXT);
  const [value, setValue] = useState("");
  const [name, setName] = useState(savedName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const id = join ? await roomsApi.join(value, name) : await roomsApi.create(value, name);
      saveName(name);
      onEntered(id);
    } catch (err) {
      console.error(err);
      setError(roomError(t, err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={join ? t.joinTitle : t.createTitle} onClose={onClose}>
      <form onSubmit={submit}>
        <label>
          {join ? t.link : t.name}
          <input value={value} onChange={(e) => setValue(e.target.value)} placeholder={join ? "https://" : t.namePlaceholder} maxLength={join ? 500 : 60} autoFocus />
        </label>
        <label>
          {t.myName}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} />
          <small>{t.myNameHint}</small>
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || !value.trim() || !name.trim()}>{join ? t.enter : t.open}</button>
        </div>
      </form>
    </Dialog>
  );
}
