import { useCallback, useState } from "react";
import type { SliceProps } from "../slices";
import { useText } from "../useText";
import { memoryApi, type ProjectMemoryData } from "./api";
import { MemoryList } from "./MemoryList";
import { MEMORY_TEXT } from "./text";
import { useRefresh } from "./useRefresh";
import "./memory.css";

/** Tab "Mémoire": what Claaky remembers in this space, and the goal of a project. */
export function ProjectMemory({ spacePath, projectId }: SliceProps) {
  return <section className="memory"><SpaceMemory spacePath={spacePath} withGoal={projectId !== null} /></section>;
}

/** `ifAny`: shows nothing while there is nothing to correct. */
export function SpaceMemory({ spacePath, withGoal = false, title, ifAny = false }: {
  spacePath: string;
  withGoal?: boolean;
  title?: string;
  ifAny?: boolean;
}) {
  const t = useText(MEMORY_TEXT);
  const [memory, setMemory] = useState<ProjectMemoryData | null>(null);
  /** The goal being typed; null while the user is not editing it. */
  const [draft, setDraft] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setMemory(await memoryApi.space(spacePath));
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, [spacePath]);
  useRefresh(load);

  const save = async (goal: string, items: string[]) => {
    if (!memory) return;
    try {
      const outcome = await memoryApi.saveSpace(spacePath, goal, items, memory.version);
      setMemory(outcome.memory);
      setNotice(outcome.saved ? null : t.changed);
      if (!outcome.saved || goal !== memory.goal) setDraft(null);
    } catch (err) {
      console.error(err);
      setNotice(t.saveFailed);
    }
  };

  if (failed) return <Failed text={t.loadFailed} retry={t.retry} onRetry={() => void load()} />;
  if (!memory || (ifAny && !memory.items.length && !memory.groups.length)) return null;
  const goal = draft ?? memory.goal;
  return (
    <>
      {notice && <p className="memory__notice" role="status">{notice}</p>}
      {withGoal && (
        <>
          <h2>{t.goal}</h2>
          <textarea value={goal} rows={3} maxLength={2000} placeholder={t.goalPlaceholder} aria-label={t.goal}
            onChange={(e) => setDraft(e.target.value)} />
          <div className="memory__save">
            <button type="button" className="taff-btn taff-btn--main" disabled={goal.trim() === memory.goal}
              onClick={() => void save(goal, memory.items)}>{t.save}</button>
          </div>
        </>
      )}
      <h2>{title ?? t.remembered}</h2>
      <MemoryList items={memory.items} empty={withGoal ? t.projectEmpty : t.spaceEmpty} onChange={(items) => save(memory.goal, items)} />
      {memory.groups.map((group) => (
        <div key={group.title} className="memory__group">
          <h2>{group.title}</h2>
          <ul>{group.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
        </div>
      ))}
      {memory.groups.length > 0 && <p className="memory__hint">{t.notesHint}</p>}
    </>
  );
}

export function Failed({ text, retry, onRetry }: { text: string; retry: string; onRetry: () => void }) {
  return (
    <div className="taff-failed" role="alert">
      <p>{text}</p>
      <button type="button" className="taff-btn" onClick={onRetry}>{retry}</button>
    </div>
  );
}
