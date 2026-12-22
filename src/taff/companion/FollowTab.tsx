import { useEffect, useState, type FormEvent } from "react";
import { useLanguage } from "../../lib/i18n";
import { COMPANION_SPACE, appsApi } from "../apps/api";
import { describeMoment } from "../automations/format";
import type { SliceProps } from "../slices";
import { useText } from "../useText";
import { companionApi, useCompanion, type Companion } from "./api";
import { COMPANION_TEXT } from "./text";
import "./companion.css";

const EVERY = [0, 2, 4, 8];
const pad = (n: number) => String(n).padStart(2, "0");

/** What Claaky watches by itself: the morning summary, the looks at the applications, what matters to the user. */
export function FollowTab(props: SliceProps) {
  const companion = useCompanion();
  return companion && <FollowForm companion={companion} openPage={props.openPage} />;
}

function FollowForm({ companion, openPage }: { companion: Companion; openPage: (id: string) => void }) {
  const t = useText(COMPANION_TEXT);
  const language = useLanguage();
  const [settings, setSettings] = useState(companion.settings);
  const [lastMorning, setLastMorning] = useState(companion.settings.morning ?? 8 * 60);
  const [apps, setApps] = useState<string[] | null>(null);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);
  const change = (part: Partial<Companion["settings"]>) => {
    setNotice(null);
    setSettings((current) => ({ ...current, ...part }));
  };
  useEffect(() => {
    appsApi.list()
      .then(({ connected }) => setApps(connected.filter(({ access }) => access.everywhere || access.spaces.includes(COMPANION_SPACE)).map((app) => app.name)))
      .catch(console.error);
  }, []);

  const attempt = (action: Promise<string>) =>
    action.then((text) => setNotice({ text }), (err) => {
      console.error(err);
      setNotice({ text: t.failed, failed: true });
    });
  const save = (event: FormEvent) => {
    event.preventDefault();
    void attempt(companionApi.set({ ...settings, english: language === "en" }).then(() => t.saved));
  };
  const time = settings.morning ?? lastMorning;

  return (
    <section className="taff-follow">
      <form onSubmit={save}>
        <div className="taff-follow__row">
          <label className="taff-follow__check">
            <input type="checkbox" checked={settings.morning !== null} onChange={(e) => change({ morning: e.target.checked ? lastMorning : null })} />
            <span><strong>{t.morning}</strong>{t.morningHint}</span>
          </label>
          <input type="time" aria-label={t.time} disabled={settings.morning === null} value={`${pad(Math.floor(time / 60))}:${pad(time % 60)}`}
            onChange={(e) => {
              const [hours, minutes] = e.target.value.split(":").map(Number);
              if (Number.isNaN(hours) || Number.isNaN(minutes)) return;
              setLastMorning(hours * 60 + minutes);
              change({ morning: hours * 60 + minutes });
            }} />
        </div>
        <div className="taff-follow__row">
          <label htmlFor="taff-follow-every"><strong>{t.looks}</strong>{t.looksHint}</label>
          <select id="taff-follow-every" value={settings.everyHours} onChange={(e) => change({ everyHours: Number(e.target.value) })}>
            {EVERY.map((hours) => <option key={hours} value={hours}>{hours === 0 ? t.never : t.every(hours)}</option>)}
          </select>
        </div>
        <label className="taff-follow__text">
          <strong>{t.follow}</strong>
          <textarea rows={3} value={settings.follow} placeholder={t.followPlaceholder} onChange={(e) => change({ follow: e.target.value })} />
        </label>
        <div className="taff-follow__row">
          <p>
            <strong>{t.apps}</strong>
            {apps?.length ? new Intl.ListFormat(language).format(apps) : t.noApp}
          </p>
          <button type="button" className="taff-btn" onClick={() => openPage("applications")}>{t.connect}</button>
        </div>
        <footer>
          <p role={notice?.failed ? "alert" : "status"}>
            {notice?.text ?? `${t.open} ${companion.lastLookMs && companion.settings.everyHours + (companion.settings.morning ?? 0) > 0 ? t.lastLook(describeMoment(companion.lastLookMs, language)) : ""}`}
          </p>
          <button type="button" className="taff-btn" onClick={() => void attempt(companionApi.look().then((started) => (started ? t.looking : t.busy)))}>{t.startLook}</button>
          <button type="submit" className="taff-btn taff-btn--main">{t.save}</button>
        </footer>
      </form>
    </section>
  );
}
