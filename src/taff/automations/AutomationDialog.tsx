import { useState, type FormEvent } from "react";
import { useLanguage } from "../../lib/i18n";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import type { TaffHome } from "../spaces/api";
import type { Automation, Draft, Repeat } from "./api";
import { weekdayName } from "./format";
import { AUTOMATIONS_TEXT } from "./text";

const WEEK = [1, 2, 3, 4, 5, 6, 7];
const MONTH = Array.from({ length: 31 }, (_, i) => i + 1);
const tomorrow = () => new Date(Date.now() + 86_400_000).toLocaleDateString("sv");
const pad = (n: number) => String(n).padStart(2, "0");

export function AutomationDialog({ automation, home, defaultSpacePath, onSave, onClose }: {
  automation?: Automation;
  home: TaffHome;
  defaultSpacePath: string;
  onSave: (draft: Draft) => Promise<void>;
  onClose: () => void;
}) {
  const t = useText(AUTOMATIONS_TEXT);
  const lang = useLanguage();
  const [title, setTitle] = useState(automation?.title ?? "");
  const [request, setRequest] = useState(automation?.request ?? "");
  const [spacePath, setSpacePath] = useState(automation?.spacePath ?? defaultSpacePath);
  const [repeat, setRepeat] = useState<Repeat>(automation?.schedule.repeat ?? { kind: "daily" });
  const [time, setTime] = useState(automation ? `${pad(automation.schedule.hour)}:${pad(automation.schedule.minute)}` : "08:00");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const kind = repeat.kind;
  const pickKind = (next: Repeat["kind"]) =>
    setRepeat(next === "once" ? { kind: "once", date: tomorrow() } : next === "daily" ? { kind: "daily" } : next === "weekly" ? { kind: "weekly", days: [1] } : { kind: "monthly", day: 1 });
  const toggleDay = (day: number) =>
    setRepeat((current) =>
      current.kind !== "weekly" ? current
        : { kind: "weekly", days: current.days.includes(day) ? current.days.filter((d) => d !== day) : [...current.days, day] });
  const valid = title.trim() !== "" && request.trim() !== "" && /^\d\d:\d\d$/.test(time)
    && (repeat.kind !== "weekly" || repeat.days.length > 0) && (repeat.kind !== "once" || repeat.date !== "");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const [hour, minute] = time.split(":").map(Number);
    setBusy(true);
    setFailed(false);
    try {
      await onSave({ title, request, spacePath, schedule: { repeat, hour, minute } });
    } catch (err) {
      console.error(err);
      setFailed(true);
      setBusy(false);
    }
  };

  return (
    <Dialog title={automation ? t.dialogEdit : t.dialogNew} onClose={onClose}>
      <form onSubmit={submit} className="taff-auto__form">
        <label>
          {t.name}
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t.namePlaceholder} maxLength={80} autoFocus />
        </label>
        <label>
          {t.what}
          <textarea value={request} onChange={(e) => setRequest(e.target.value)} placeholder={t.whatPlaceholder} rows={4} />
        </label>
        <label>
          {t.where}
          <select value={spacePath} onChange={(e) => setSpacePath(e.target.value)}>
            <option value={home.companionPath}>{t.withClaaky}</option>
            <option value={home.freePath}>{t.noProject}</option>
            {home.projects.map((project) => <option key={project.id} value={project.path}>{project.name}</option>)}
          </select>
        </label>
        <fieldset>
          <legend>{t.when}</legend>
          <select aria-label={t.when} value={kind} onChange={(e) => pickKind(e.target.value as Repeat["kind"])}>
            <option value="once">{t.once}</option>
            <option value="daily">{t.daily}</option>
            <option value="weekly">{t.weekly}</option>
            <option value="monthly">{t.monthly}</option>
          </select>
          {repeat.kind === "once" && (
            <label>
              {t.date}
              <input type="date" value={repeat.date} onChange={(e) => setRepeat({ kind: "once", date: e.target.value })} required />
            </label>
          )}
          {repeat.kind === "weekly" && (
            <div className="taff-auto__days">
              {WEEK.map((day) => (
                <button key={day} type="button" aria-pressed={repeat.days.includes(day)} aria-label={weekdayName(lang, day)}
                  title={weekdayName(lang, day)} onClick={() => toggleDay(day)}>
                  {weekdayName(lang, day, "short").slice(0, 3)}
                </button>
              ))}
            </div>
          )}
          {repeat.kind === "monthly" && (
            <label>
              {t.day}
              <select value={repeat.day} onChange={(e) => setRepeat({ kind: "monthly", day: Number(e.target.value) })}>
                {MONTH.map((day) => <option key={day} value={day}>{day}</option>)}
              </select>
              {repeat.day > 28 && <small>{t.shortMonth}</small>}
            </label>
          )}
          <label>
            {t.time}
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
          </label>
        </fieldset>
        {failed && <p role="alert">{t.saveFailed}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || !valid}>{t.save}</button>
        </div>
      </form>
    </Dialog>
  );
}
