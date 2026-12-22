import { useEffect, useMemo, useState } from "react";
import { api, type BenchRunReport } from "../lib/ipc";
import { advise, evidenceOf, type DuelEvidence, type ReasoningSetting } from "../lib/autoTune";
import { duels } from "../lib/duelPairs";
import { useGameLayer } from "../lib/gameLayer";
import { useT } from "../lib/i18n";

/** Duels read for advice: the newest ones; each verdict is a local computation, no model call. */
const MAX_DUELS = 20;

/**
 * Keep or drop reasoning after compaction. The advice comes from finished duels only and the
 * setting changes only when the user presses Apply, Undo or Reset. With the game layer off, the
 * advice disappears; the current setting and its reset stay, since it keeps changing the engine.
 */
export function AutoTune({ runs }: { runs: BenchRunReport[] }) {
  const t = useT().sections.duel.autoTune;
  const gameLayer = useGameLayer();
  const [current, setCurrent] = useState<ReasoningSetting>("default");
  const [evidence, setEvidence] = useState<DuelEvidence[]>([]);
  const [previous, setPrevious] = useState<ReasoningSetting | null>(null);
  const [notice, setNotice] = useState("");
  const pairs = useMemo(() => duels(runs, "compaction").slice(0, MAX_DUELS), [runs]);
  useEffect(() => { void api.getCompactionReasoning().then(setCurrent).catch(() => setCurrent("default")); }, []);
  useEffect(() => {
    if (!gameLayer) return;
    let alive = true;
    void Promise.all(pairs.map((d) => api.compareBenchRuns(d.first, d.second).then((c) => evidenceOf(d.first, d.second, c)).catch(() => null)))
      .then((all) => { if (alive) setEvidence(all.filter((e): e is DuelEvidence => e != null)); });
    return () => { alive = false; };
  }, [pairs, gameLayer]);
  const advice = useMemo(() => advise(evidence, current), [evidence, current]);

  const change = async (next: ReasoningSetting, done: (value: string) => string) => {
    try {
      await api.setCompactionReasoning(next);
      setPrevious(current); setCurrent(next); setNotice(done(t.current[next]));
    } catch { setNotice(t.failed); }
  };
  const shown = advice.kind === "none" ? null : advice;
  return <section className="md-card md-card--wide duel-tune" aria-labelledby="duel-tune-title" data-testid="auto-tune">
    <h3 id="duel-tune-title">{t.title}</h3>
    <p data-testid="auto-tune-current">{t.currentLabel(t.current[current])}</p>
    {gameLayer && <>
      <p className="duel-verdict" data-testid="auto-tune-advice" data-advice={advice.kind}>
        {advice.kind === "none" ? t.advice[advice.reason] : t.advice[advice.kind](advice.choice)}
      </p>
      {shown && <>
        <h4>{t.evidenceTitle}</h4>
        <ul>{shown.evidence.map((e) => <li key={`${e.provider}/${e.model}/${e.startedAtMs}`}>{t.evidence({
          model: e.model, tags: e.tags.join(", "), kept: e.keptPassed, dropped: e.droppedPassed, runs: e.runs,
          keptCompactions: e.compactions.kept, droppedCompactions: e.compactions.dropped })}</li>)}</ul>
      </>}
    </>}
    <div className="duel-tune__actions">
      {gameLayer && advice.kind === "apply" && <button type="button" className="duel-go" onClick={() => void change(advice.choice, t.applied)}>{t.apply(advice.choice)}</button>}
      {previous != null && <button type="button" className="settings-pane__btn" onClick={() => void change(previous, t.undone).then(() => setPrevious(null))}>{t.undo}</button>}
      {current !== "default" && <button type="button" className="settings-pane__btn" onClick={() => void change("default", () => t.resetDone)}>{t.reset}</button>}
    </div>
    <p className="python-runtime__muted">{t.effect}</p>
    <p role="status" aria-live="polite" data-testid="auto-tune-notice">{notice}</p>
  </section>;
}
