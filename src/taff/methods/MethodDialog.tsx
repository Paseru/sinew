import { useState, type FormEvent } from "react";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import type { Draft } from "./api";
import { METHODS_TEXT } from "./text";
import "./methods.css";

/** The form of a method: title, when, how. */
export function MethodDialog({ initial, title, projectId, maxChars, onSave, onClose }: {
  initial: Draft;
  title: string;
  /** The open project: it can keep the method for itself. */
  projectId: string | null;
  maxChars: number;
  onSave: (draft: Draft) => Promise<void>;
  onClose: () => void;
}) {
  const t = useText(METHODS_TEXT);
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const left = maxChars - [draft.title, draft.when, draft.how].reduce((sum, text) => sum + Array.from(text).length, 0);
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailed(false);
    try {
      await onSave(draft);
    } catch (err) {
      console.error(err);
      setFailed(true);
      setBusy(false);
    }
  };

  return (
    <Dialog title={title} onClose={onClose}>
      <form className="taff-methods-form" onSubmit={submit}>
        <label>
          {t.title}
          <input value={draft.title} onChange={(e) => set({ title: e.target.value })} placeholder={t.titlePlaceholder} maxLength={80} autoFocus />
        </label>
        <label>
          {t.when}
          <input value={draft.when} onChange={(e) => set({ when: e.target.value })} placeholder={t.whenPlaceholder} />
        </label>
        <label>
          {t.how}
          <textarea value={draft.how} onChange={(e) => set({ how: e.target.value })} placeholder={t.howPlaceholder} rows={9} />
          <small data-over={left < 0 || undefined}>{left < 0 ? t.over : t.left(left)}</small>
        </label>
        {projectId && (
          <label>
            {t.scope}
            <select className="taff-methods-select" value={draft.projectId ? "project" : "all"}
              onChange={(e) => set({ projectId: e.target.value === "project" ? projectId : null })}>
              <option value="all">{t.everywhere}</option>
              <option value="project">{t.thisProject}</option>
            </select>
          </label>
        )}
        {failed && <p role="alert">{t.saveFailed}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || left < 0 || !draft.title.trim() || !draft.how.trim()}>{t.save}</button>
        </div>
      </form>
    </Dialog>
  );
}
