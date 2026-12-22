import { useCallback, useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { listen } from "@tauri-apps/api/event";
import { useLanguage } from "../../lib/i18n";
import type { SliceProps } from "../slices";
import { ConfirmDialog } from "../spaces/SpaceDialogs";
import { spacesApi, type TaffHome } from "../spaces/api";
import { useText } from "../useText";
import { AutomationDialog } from "./AutomationDialog";
import { automationsApi, type Automation } from "./api";
import { describeMoment, describeSchedule } from "./format";
import { AUTOMATIONS_TEXT } from "./text";
import "./automations.css";

type OpenDialog = { kind: "form"; automation?: Automation } | { kind: "remove"; automation: Automation };

export function AutomationsPage({ spacePath, openConversation }: SliceProps) {
  const t = useText(AUTOMATIONS_TEXT);
  const lang = useLanguage();
  const [automations, setAutomations] = useState<Automation[] | null>(null);
  const [home, setHome] = useState<TaffHome | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(() => {
    Promise.all([automationsApi.list(), spacesApi.home()]).then(([list, next]) => {
      setAutomations(list);
      setHome(next);
      setError(false);
    }, (err) => {
      console.error(err);
      setError(true);
    });
  }, []);
  useEffect(() => {
    load();
    const stop = listen("taff-automations-changed", load);
    return () => void stop.then((off) => off());
  }, [load]);

  const spaceName = (path: string) =>
    path === home?.companionPath ? t.withClaaky : path === home?.freePath || path === home?.researchPath ? t.noProject : home?.projects.find((project) => project.path === path)?.name ?? t.missingProject;
  const close = () => setDialog(null);
  const test = async (automation: Automation) => {
    const result = await automationsApi.run(automation.id);
    setNotice(t[result]);
    load();
  };

  return (
    <section className="taff-auto" aria-label={t.title}>
      <header>
        <h1>{t.title}</h1>
        <button type="button" className="taff-btn taff-btn--main" onClick={() => setDialog({ kind: "form" })}>
          <Icon icon="solar:add-circle-linear" width={16} height={16} />
          {t.newOne}
        </button>
      </header>
      <p className="taff-auto__intro">{t.intro}</p>
      <p className="taff-auto__intro">{t.limits}</p>
      {notice && <p className="taff-auto__notice" role="status">{notice}</p>}
      {error && (
        <div className="taff-failed" role="alert">
          <p>{t.failedLoad}</p>
          <button type="button" className="taff-btn" onClick={load}>{t.retry}</button>
        </div>
      )}
      {automations?.length === 0 && <p className="taff-auto__empty">{t.empty}</p>}
      <ul>
        {automations?.map((automation) => (
          <li key={automation.id} data-off={!automation.enabled || undefined}>
            <div className="taff-auto__what">
              <h2>{automation.title}</h2>
              <p>{describeSchedule(automation.schedule, lang)} · {spaceName(automation.spacePath)}</p>
              <p className="taff-auto__state">
                {automation.nextRunMs !== null ? `${t.next} : ${describeMoment(automation.nextRunMs, lang)}` : t.off}
              </p>
              <p className="taff-auto__state" data-result={automation.lastResult ?? undefined}>
                {lastResultText(automation, t, lang)}
                {automation.lastConversation && (
                  <button type="button" className="taff-auto__link"
                    onClick={() => openConversation(automation.spacePath, automation.lastConversation!)}>
                    {t.openChat}
                  </button>
                )}
              </p>
              {automation.offReason === "failures" && <p className="taff-auto__state" role="status" data-result="failed">{t.offFailures}</p>}
            </div>
            <div className="taff-auto__actions">
              <button type="button" role="switch" className="taff-auto__switch" aria-checked={automation.enabled}
                aria-label={(automation.enabled ? t.disable : t.enable)(automation.title)}
                onClick={() => void automationsApi.enable(automation.id, !automation.enabled).then(load, console.error)} />
              <button type="button" className="taff-btn" onClick={() => void test(automation).catch(console.error)}>{t.test}</button>
              <button type="button" className="taff-auto__icon" title={t.edit} aria-label={`${t.edit} : ${automation.title}`}
                onClick={() => setDialog({ kind: "form", automation })}>
                <Icon icon="solar:pen-linear" width={16} height={16} />
              </button>
              <button type="button" className="taff-auto__icon" title={t.remove} aria-label={`${t.remove} : ${automation.title}`}
                onClick={() => setDialog({ kind: "remove", automation })}>
                <Icon icon="solar:trash-bin-trash-linear" width={16} height={16} />
              </button>
            </div>
          </li>
        ))}
      </ul>

      {dialog?.kind === "form" && home && (
        <AutomationDialog automation={dialog.automation} home={home} defaultSpacePath={spacePath} onClose={close}
          onSave={async (draft) => {
            if (dialog.automation) await automationsApi.update(dialog.automation.id, draft);
            else await automationsApi.create(draft);
            load();
            close();
          }} />
      )}
      {dialog?.kind === "remove" && (
        <ConfirmDialog title={t.remove} message={t.removeConfirm(dialog.automation.title)} confirm={t.remove} onClose={close}
          onConfirm={async () => {
            await automationsApi.remove(dialog.automation.id);
            load();
            close();
          }} />
      )}
    </section>
  );
}

function lastResultText(automation: Automation, t: typeof AUTOMATIONS_TEXT.fr, lang: "fr" | "en") {
  if (!automation.lastResult || automation.lastRunMs === null) return t.never;
  const when = describeMoment(automation.lastRunMs, lang, false);
  const label = { done: t.done, failed: t.failed, missed: t.missed }[automation.lastResult];
  return `${label} : ${when}`;
}
