import { useCallback, useEffect, useState } from "react";
import { api, type BenchHarness, type Lesson } from "../lib/ipc";
import { messages, useT } from "../lib/i18n";
import { useGameLayer } from "../lib/gameLayer";
import { lessonGainPoints, lessonRarity } from "../lib/lessonCards";

const percent = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)} %`);

/**
 * Lot E1: what Claake has learned (table `lessons`). Only validated lessons are recalled in
 * every chat; a candidate is recalled in its own conversation only. Lot D5: "Valider" runs the
 * agent bench without then with the lesson, on its tasks and on control tasks; a candidate that
 * already has bench runs was inconclusive (see `bench::promotion_verdict`).
 */
const statusLabel = (lesson: Lesson) => {
  const t = messages().sections.lessons;
  return lesson.status === "candidate" && lesson.benchRuns > 0 ? t.inconclusive : t[lesson.status];
};
export function LessonsSection() {
  const t = useT().sections.lessons;
  const game = useGameLayer();
  const [lessons, setLessons] = useState<Lesson[] | null>(null);
  const [status, setStatus] = useState("all");
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ title: "", content: "", evidence: "" });
  const [adding, setAdding] = useState(false);
  const [validating, setValidating] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [provider, setProvider] = useState(() => localStorage.getItem("claake.bench.provider") ?? "anthropic");
  const [model, setModel] = useState(() => localStorage.getItem("claake.bench.model") ?? "");
  const [harness, setHarness] = useState<BenchHarness>(() =>
    localStorage.getItem("claake.bench.harness") === "classic" ? "classic" : "rlm",
  );

  const load = useCallback(async () => {
    try {
      setLessons(await api.listLessons());
    } catch (err) {
      setError(String(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (action: () => Promise<unknown>) => {
    try {
      await action();
      setError(null);
    } catch (err) {
      setError(String(err));
    }
    await load();
  };
  const validate = async (lesson: Lesson) => {
    localStorage.setItem("claake.bench.provider", provider);
    localStorage.setItem("claake.bench.model", model);
    localStorage.setItem("claake.bench.harness", harness);
    setValidating(lesson.id);
    await act(() => api.validateLesson(lesson.id, provider.trim(), model.trim(), harness));
    setValidating(null);
  };

  const shown = (lessons ?? []).filter((lesson) => status === "all" || lesson.status === status);
  return (
    <section className="python-runtime__packages rlm-memory" aria-labelledby="lessons-title">
      <div className="python-runtime__packages-head">
        <h2 id="lessons-title">{t.title(shown.length)}</h2>
        <div className="rlm-memory__tools">
          <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t.statusLabel}>
            <option value="all">{t.allStatuses}</option>
            <option value="candidate">{t.candidate}</option>
            <option value="validated">{t.validatedPlural}</option>
            <option value="rejected">{t.rejectedPlural}</option>
          </select>
          <button type="button" className="settings-pane__btn" onClick={() => void load()}>
            {t.reload}
          </button>
          <button
            type="button"
            className="settings-pane__btn"
            onClick={() => {
              setDraft({ title: "", content: "", evidence: "" });
              setAdding(!adding);
            }}
          >
            {t.add}
          </button>
          <button
            type="button"
            className="settings-pane__btn"
            title={t.seedTitle}
            onClick={() => void act(() => api.importSeedLessons())}
          >
            {t.seed}
          </button>
          {confirmClear ? (
            <button
              type="button"
              className="settings-pane__btn"
              onClick={() => {
                setConfirmClear(false);
                void act(() => api.clearLessons());
              }}
            >
              {t.confirmClear}
            </button>
          ) : (
            <button type="button" className="settings-pane__btn" onClick={() => setConfirmClear(true)}>
              {t.clear}
            </button>
          )}
        </div>
      </div>
      <p className="python-runtime__muted">
        {t.intro}
      </p>
      <div className="rlm-memory__tools">
        <select value={harness} disabled={validating !== null} onChange={(e) => setHarness(e.target.value as BenchHarness)} aria-label={t.benchEngine}>
          <option value="rlm">{t.engineRlm}</option>
          <option value="classic">{t.engineClassic}</option>
        </select>
        <input value={provider} onChange={(e) => setProvider(e.target.value)} aria-label={t.benchProvider} placeholder={t.providerPlaceholder} />
        <input value={model} onChange={(e) => setModel(e.target.value)} aria-label={t.benchModel} placeholder={t.modelPlaceholder} />
        {validating && (
          <button type="button" className="settings-pane__btn" onClick={() => void api.stopBenchRun().catch(() => {})}>
            {t.stopBench}
          </button>
        )}
      </div>
      {error && <p className="python-runtime__error" role="alert">{error}</p>}
      {adding && (
        <div className="rlm-memory__edit">
          <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} aria-label={t.titleField} placeholder={t.titleField} />
          <textarea rows={3} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} aria-label={t.contentField} placeholder={t.lessonPlaceholder} />
          <textarea rows={2} value={draft.evidence} onChange={(e) => setDraft({ ...draft, evidence: e.target.value })} aria-label={t.evidenceField} placeholder={t.evidencePlaceholder} />
          <button
            type="button"
            className="settings-pane__btn"
            onClick={() => {
              setAdding(false);
              void act(() => api.addLesson(draft.title, draft.content, draft.evidence));
            }}
          >
            {t.save}
          </button>
        </div>
      )}
      {lessons && shown.length === 0 && <p className="python-runtime__muted">{t.empty}</p>}
      <ul className={game ? "rlm-memory__list lesson-cards" : "rlm-memory__list"}>
        {shown.map((lesson) => {
          const rarity = game ? lessonRarity(lesson) : null;
          const gain = lessonGainPoints(lesson);
          const faceDown = game && lesson.status === "candidate";
          return (
          <li
            key={lesson.id}
            className={game ? "rlm-memory__item lesson-card" : "rlm-memory__item"}
            data-rarity={rarity ?? undefined}
            data-face-down={faceDown ? "true" : undefined}
          >
            {game ? (
              <div className="rlm-memory__meta lesson-card__head">
                <span className="rlm-memory__badge lesson-card__badge">
                  {rarity ? t[rarity] : faceDown ? t.toTest : statusLabel(lesson)}
                </span>
                <span className="python-runtime__muted">{new Date(lesson.updatedAtMs).toLocaleDateString()}</span>
              </div>
            ) : (
            <div className="rlm-memory__meta">
              <span className="rlm-memory__badge">{statusLabel(lesson)}</span>
              <span className="python-runtime__muted">
                {lesson.sourceKind} · {new Date(lesson.updatedAtMs).toLocaleString()}
                {lesson.benchRuns > 0 &&
                  t.benchResult(percent(lesson.scoreWithout), percent(lesson.scoreWith), lesson.benchRuns)}
              </span>
            </div>
            )}
            {editing === lesson.id ? (
              <div className="rlm-memory__edit">
                <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} aria-label={t.titleField} />
                <textarea rows={4} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} aria-label={t.contentField} />
                <button
                  type="button"
                  className="settings-pane__btn"
                  onClick={() => {
                    setEditing(null);
                    void act(() => api.updateLesson(lesson.id, draft.title, draft.content));
                  }}
                >
                  {t.saveReset}
                </button>
                <button type="button" className="settings-pane__btn" onClick={() => setEditing(null)}>
                  {t.cancel}
                </button>
              </div>
            ) : (
              <>
                <strong>{lesson.title}</strong>
                {game && gain !== null && (
                  <span className="lesson-card__gain">{t.cardGain(gain, lesson.benchRuns)}</span>
                )}
                {game ? (
                  <details>
                    <summary className="python-runtime__muted">{t.read}</summary>
                    <p>{lesson.content}</p>
                    <pre style={{ whiteSpace: "pre-wrap" }}>{lesson.evidence}</pre>
                  </details>
                ) : (
                  <>
                    <p>{lesson.content}</p>
                    <details>
                      <summary className="python-runtime__muted">{t.evidence}</summary>
                      <pre style={{ whiteSpace: "pre-wrap" }}>{lesson.evidence}</pre>
                    </details>
                  </>
                )}
                <div className="rlm-memory__tools">
                  <button
                    type="button"
                    className="settings-pane__btn"
                    onClick={() => {
                      setDraft({ title: lesson.title, content: lesson.content, evidence: "" });
                      setEditing(lesson.id);
                    }}
                  >
                    {t.edit}
                  </button>
                  <button
                    type="button"
                    className="settings-pane__btn"
                    disabled={validating !== null || !model.trim() || !provider.trim()}
                    title={model.trim() ? t.validateTitle(harness === "rlm" ? t.engineRlmLower : t.engineClassicLower) : t.needModel}
                    onClick={() => void validate(lesson)}
                  >
                    {validating === lesson.id ? t.benchRunning : t.validate}
                  </button>
                  <button type="button" className="settings-pane__btn" onClick={() => void act(() => api.deleteLesson(lesson.id))}>
                    {t.delete}
                  </button>
                </div>
              </>
            )}
          </li>
          );
        })}
      </ul>
    </section>
  );
}
