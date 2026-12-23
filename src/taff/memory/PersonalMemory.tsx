import { useCallback, useState } from "react";
import { useText } from "../useText";
import { memoryApi } from "./api";
import { MemoryList } from "./MemoryList";
import { spacesApi, type TaffHome } from "../spaces/api";
import { Failed, SpaceMemory } from "./ProjectMemory";
import { MEMORY_TEXT } from "./text";
import { useRefresh } from "./useRefresh";
import "./memory.css";

/** Sidebar page "Ce que Claaky sait de moi": what holds in every project, then what was kept outside of the projects. */
export function PersonalMemory() {
  const t = useText(MEMORY_TEXT);
  const [items, setItems] = useState<string[] | null>(null);
  const [home, setHome] = useState<TaffHome | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setItems(await memoryApi.personal());
      setHome(await spacesApi.home());
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, []);
  useRefresh(load);

  const save = async (next: string[]) => {
    try {
      setItems(await memoryApi.savePersonal(next));
      setNotice(null);
    } catch (err) {
      console.error(err);
      setNotice(t.saveFailed);
    }
  };

  if (failed) return <Failed text={t.loadFailed} retry={t.retry} onRetry={() => void load()} />;
  if (!items) return null;
  return (
    <section className="memory">
      <h1>{t.pageTitle}</h1>
      <p className="memory__hint">{t.pageIntro}</p>
      {notice && <p className="memory__notice" role="status">{notice}</p>}
      <MemoryList items={items} empty={t.personalEmpty} onChange={save} />
      {home && (
        <>
          <SpaceMemory ifAny spacePath={home.companionPath} title={t.keptWithClaaky} />
          <SpaceMemory ifAny spacePath={home.freePath} title={t.keptInChats} />
          <SpaceMemory ifAny spacePath={home.researchPath} title={t.keptInResearch} />
        </>
      )}
    </section>
  );
}
