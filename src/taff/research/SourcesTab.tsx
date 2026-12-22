import { useCallback, useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { invoke } from "@tauri-apps/api/core";
import { useLanguage } from "../../lib/i18n";
import { api } from "../../lib/ipc";
import { automationsApi } from "../automations/api";
import type { SliceProps } from "../slices";
import { useText } from "../useText";
import { RESEARCH_TEXT } from "./text";
import "./research.css";

type Source = { id: string; title: string; url: string; readMs: number };
const MONDAY_AT_8 = { repeat: { kind: "weekly" as const, days: [1] }, hour: 8, minute: 0 };

/** What the agent opened for this topic, and a weekly watch in one click. */
export function SourcesTab({ spacePath, projectId }: SliceProps) {
  const t = useText(RESEARCH_TEXT);
  const language = useLanguage();
  const [sources, setSources] = useState<Source[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [followed, setFollowed] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const topic = spacePath.split(/[\\/]/).pop() ?? "";

  const load = useCallback(async () => {
    try {
      setSources(await invoke<Source[]>("taff_sources", { space: spacePath }));
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, [spacePath]);
  useEffect(() => void load(), [load]);

  const isWatch = (title: string) => Object.values(RESEARCH_TEXT).some((text) => text.watchTitle(topic) === title);
  useEffect(() => {
    automationsApi.list()
      .then((all) => setFollowed(all.some((entry) => entry.spacePath === spacePath && isWatch(entry.title))))
      .catch(console.error);
  }, [spacePath]);
  const follow = async () => {
    try {
      await automationsApi.create({ title: t.watchTitle(topic), request: t.watchRequest, spacePath, schedule: MONDAY_AT_8 });
      setFollowed(true);
      setNotice(null);
    } catch (err) {
      console.error(err);
      setNotice(t.followFailed);
    }
  };
  const remove = (id: string) => invoke("taff_remove_source", { space: spacePath, id }).then(load, console.error);

  const day = (ms: number) => new Intl.DateTimeFormat(language, { dateStyle: "medium" }).format(ms);
  return (
    <section className="taff-sources">
      <header>
        <p>{t.sourcesHint}</p>
        {projectId && followed === false && (
          <button type="button" className="taff-btn" onClick={() => void follow()}>
            <Icon icon="solar:bell-linear" width={16} height={16} />
            {t.follow}
          </button>
        )}
        {followed && <p role="status">{t.followed}</p>}
      </header>
      {notice && <p role="alert">{notice}</p>}
      {failed && (
        <div className="taff-failed" role="alert">
          <p>{t.failed}</p>
          <button type="button" className="taff-btn" onClick={() => void load()}>{t.retry}</button>
        </div>
      )}
      {sources?.length === 0 && <p className="taff-sources__empty">{t.empty}</p>}
      <ul>
        {sources?.map((source) => (
          <li key={source.id}>
            <button type="button" className="taff-sources__open" onClick={() => void api.openExternalUrl(source.url)}>
              <strong>{source.title}</strong>
              <span>{source.id.replace(/^https?:\/\//, "")} · {t.readOn(day(source.readMs))}</span>
            </button>
            <button type="button" className="taff-docs__icon" title={t.remove} aria-label={`${t.remove} : ${source.title}`} onClick={() => void remove(source.id)}>
              <Icon icon="solar:trash-bin-trash-linear" width={17} height={17} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
