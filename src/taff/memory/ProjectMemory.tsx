import { useCallback, useState } from "react";
import type { SliceProps } from "../slices";
import { useText } from "../useText";
import { memoryApi, type ProjectMemoryData } from "./api";
import { MemoryList } from "./MemoryList";
import { MEMORY_TEXT } from "./text";
import { useRefresh } from "./useRefresh";
import "./memory.css";

/** Tab "Mémoire" of a project: its goal and what Claaky remembers about it. */
export function ProjectMemory({ projectId }: SliceProps) {
  return projectId ? <Loaded projectId={projectId} /> : null;
}

function Loaded({ projectId }: { projectId: string }) {
  const t = useText(MEMORY_TEXT);
  const [memory, setMemory] = useState<ProjectMemoryData | null>(null);
  /** The goal being typed; null while the user is not editing it. */
  const [draft, setDraft] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setMemory(await memoryApi.project(projectId));
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, [projectId]);
  useRefresh(load);

  const save = async (goal: string, items: string[]) => {
    if (!memory) return;
    try {
      const outcome = await memoryApi.saveProject(projectId, goal, items, memory.version);
      setMemory(outcome.memory);
      setNotice(outcome.saved ? null : t.changed);
      if (!outcome.saved || goal !== memory.goal) setDraft(null);
    } catch (err) {
      console.error(err);
      setNotice(t.saveFailed);
    }
  };

  if (failed) return <Failed text={t.loadFailed} retry={t.retry} onRetry={() => void load()} />;
  if (!memory) return null;
  const goal = draft ?? memory.goal;
  return (
    <section className="memory">
      {notice && <p className="memory__notice" role="status">{notice}</p>}
      <h2>{t.goal}</h2>
      <textarea value={goal} rows={3} maxLength={2000} placeholder={t.goalPlaceholder} aria-label={t.goal}
        onChange={(e) => setDraft(e.target.value)} />
      <div className="memory__save">
        <button type="button" className="taff-btn taff-btn--main" disabled={goal.trim() === memory.goal}
          onClick={() => void save(goal, memory.items)}>{t.save}</button>
      </div>
      <h2>{t.remembered}</h2>
      <MemoryList items={memory.items} empty={t.projectEmpty} onChange={(items) => save(memory.goal, items)} />
      {memory.groups.map((group) => (
        <div key={group.title} className="memory__group">
          <h2>{group.title}</h2>
          <ul>{group.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
        </div>
      ))}
      {memory.groups.length > 0 && <p className="memory__hint">{t.notesHint}</p>}
    </section>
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
