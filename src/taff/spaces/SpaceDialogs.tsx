import { useState, type FormEvent } from "react";
import { PackChoice } from "../methods/PackChoice";
import { Dialog } from "../ui/Dialog";
import { useSpacesText } from "./useSpacesText";
import { useAppMode } from "../appMode";

function useSubmit(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  };
  return { busy, error, submit };
}

export function NewProjectDialog({ onCreate, onClose }: {
  onCreate: (name: string, goal: string, pack: string) => Promise<void>;
  onClose: () => void;
}) {
  const t = useSpacesText();
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [pack, setPack] = useState("");
  const everyday = useAppMode() === "taff";
  const { busy, error, submit } = useSubmit(() => onCreate(name, goal, pack));
  return (
    <Dialog title={t.dialogTitle} onClose={onClose}>
      <form onSubmit={submit}>
        <label>
          {t.name}
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t.namePlaceholder} maxLength={80} autoFocus />
        </label>
        <label>
          {t.goal}
          <textarea value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={t.goalPlaceholder} rows={4} />
          <small>{t.goalHint}</small>
        </label>
        {everyday && <PackChoice value={pack} onChange={setPack} />}
        {error && <p role="alert">{error}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || !name.trim()}>{t.create}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function RenameDialog({ title, current, onRename, onClose }: {
  title: string;
  current: string;
  onRename: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const t = useSpacesText();
  const [name, setName] = useState(current);
  const { busy, error, submit } = useSubmit(() => onRename(name));
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={submit}>
        <label>
          {t.name}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus />
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || !name.trim()}>{t.save}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmDialog({ title, message, confirm, onConfirm, onClose }: {
  title: string;
  message: string;
  confirm: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const t = useSpacesText();
  const { busy, error, submit } = useSubmit(onConfirm);
  return (
    <Dialog title={title} onClose={onClose}>
      <form onSubmit={submit}>
        <p>{message}</p>
        {error && <p role="alert">{error}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose} autoFocus>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy}>{confirm}</button>
        </div>
      </form>
    </Dialog>
  );
}
