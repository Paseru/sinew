import { listen } from "@tauri-apps/api/event";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { api, type BenchComparison, type BenchEngine, type BenchHarness, type BenchRunProgress, type BenchRunReport, type BenchTaskOutcome, type MeasuredModelStats } from "../lib/ipc";
import { useT } from "../lib/i18n";
import { MODELS } from "../lib/models";
import { compact, percent, usd } from "../lib/usageFormat";
import "../styles/harness-duel.css";

/** Tags of the bundled agent-bench corpus (bench/tasks/<id>/task.json). */
const TAGS = ["bug", "feature", "refactor", "multi-file", "tests", "reading"] as const;

type Mode = "engines" | "compaction";
type Arm = { harness: BenchHarness; engine: BenchEngine };
/** The two sides of each comparison, baseline first. Same tasks and repetitions on both. */
const ARMS: Record<Mode, [Arm, Arm]> = {
  engines: [{ harness: "classic", engine: "standard" }, { harness: "rlm", engine: "standard" }],
  compaction: [{ harness: "rlm", engine: "earlyKeepReasoning" }, { harness: "rlm", engine: "earlyDropReasoning" }],
};
/** Colour slot of a side: the baseline uses the "classic" colour, the other side the "rlm" one. */
const SLOTS = ["classic", "rlm"] as const;

// ---- live duel, kept outside React so it survives leaving the settings page ----
type Live = { label: string; mode: Mode; phase: 0 | 1 | "done"; total: number; outcomes: [BenchTaskOutcome[], BenchTaskOutcome[]]; error: string | null; stopping: boolean };
let live: Live | null = null;
const subs = new Set<() => void>();
const emit = (next: Live | null) => { live = next; subs.forEach((s) => s()); };
let listening = false;

async function runDuel(mode: Mode, providerId: string, modelId: string, tags: string[], repetitions: number) {
  if (!listening) {
    listening = true;
    await listen<BenchRunProgress>("bench-run-progress", ({ payload }) => {
      if (!live || payload.label !== "bench" || live.phase === "done") return;
      const outcomes: Live["outcomes"] = [live.outcomes[0], live.outcomes[1]];
      outcomes[live.phase] = [...outcomes[live.phase], payload.outcome];
      emit({ ...live, total: payload.total, outcomes });
    });
  }
  emit({ label: `${providerId}/${modelId}`, mode, phase: 0, total: 0, outcomes: [[], []], error: null, stopping: false });
  try {
    for (const [index, { harness, engine }] of ARMS[mode].entries()) {
      if (live?.stopping) break;
      emit({ ...live!, phase: index as 0 | 1 });
      await api.startBenchRun({ providerId, modelId, tags, repetitions, harness, engine });
    }
    emit({ ...live!, phase: "done" });
  } catch (err) {
    emit({ ...live!, phase: "done", error: String(err) });
  }
}

function useLive() {
  return useSyncExternalStore((s) => { subs.add(s); return () => { subs.delete(s); }; }, () => live);
}

// ---- metrics ----
type Side = { passRate: number; runs: number; failedToRun: number; duration: number; tokens: number | null; rounds: number; cost: number | null; compactions: number | null };
const median = (v: number[]) => { if (!v.length) return 0; const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/** Whole prompt plus output, comparable across engines. Null unless every model call was measured. */
const tokensOf = (o: BenchTaskOutcome) => (o.usage === "complete" ? o.promptTokens + o.outputTokens : null);
function side(r: BenchRunReport): Side {
  const ok = r.outcomes.filter((o) => !o.error);
  const measured = ok.map(tokensOf).filter((n): n is number => n != null);
  const avg = (f: (o: BenchTaskOutcome) => number) => (ok.length ? ok.reduce((s, o) => s + f(o), 0) / ok.length : 0);
  return {
    passRate: ok.length ? (ok.filter((o) => o.passed).length * 100) / ok.length : 0, runs: ok.length, failedToRun: r.outcomes.length - ok.length,
    duration: median(ok.map((o) => o.durationMs)), tokens: measured.length ? measured.reduce((s, n) => s + n, 0) / measured.length : null, rounds: avg((o) => o.toolRounds),
    cost: r.apiCostUsd != null && r.outcomes.length ? r.apiCostUsd / r.outcomes.length : null,
    compactions: r.outcomes.length && r.outcomes.every((o) => o.compactions != null) ? r.outcomes.reduce((s, o) => s + o.compactions!, 0) : null,
  };
}

type Duel = { mode: Mode; first: BenchRunReport; second: BenchRunReport };
/** Each second-side report paired with the latest earlier first-side report on the same model and tags. */
function duels(runs: BenchRunReport[], mode: Mode): Duel[] {
  const [a, b] = ARMS[mode];
  const is = (r: BenchRunReport, arm: Arm) => r.harness === arm.harness && r.engine === arm.engine;
  const same = (x: BenchRunReport, y: BenchRunReport) => x.provider === y.provider && x.model === y.model && [...x.tags].sort().join() === [...y.tags].sort().join();
  const sorted = [...runs].sort((x, y) => x.startedAtMs - y.startedAtMs);
  return sorted.flatMap((second, i) => {
    if (!is(second, b)) return [];
    const first = sorted.slice(0, i).reverse().find((c) => is(c, a) && same(c, second));
    return first ? [{ mode, first, second }] : [];
  }).reverse();
}

function useCountUp(target: number, ms = 1200) {
  const [v, setV] = useState(0);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { setV(target); return; }
    let raf = 0; const t0 = performance.now();
    const step = (t: number) => { const p = Math.min(1, (t - t0) / ms); setV(target * (1 - Math.pow(1 - p, 4))); if (p < 1) raf = requestAnimationFrame(step); };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}

function ScoreRing({ value, harness, label, sub }: { value: number; harness: (typeof SLOTS)[number]; label: string; sub: string }) {
  const shown = useCountUp(value);
  const r = 52, c = 2 * Math.PI * r;
  return <div className="duel-side" data-h={harness}>
    <svg viewBox="0 0 128 128" className="duel-ring">
      <circle cx="64" cy="64" r={r} className="duel-ring__track" />
      <circle cx="64" cy="64" r={r} className="duel-ring__arc" style={{ strokeDasharray: c, strokeDashoffset: c * (1 - value / 100), ["--c" as string]: c }} />
      <text x="64" y="60" textAnchor="middle" className="duel-ring__value">{Math.round(shown)}<tspan dx="2">%</tspan></text>
      <text x="64" y="80" textAnchor="middle" className="duel-ring__unit">{sub}</text>
    </svg>
    <strong>{label}</strong>
  </div>;
}

/** Five "higher is better" axes, each normalised against the better of the two engines. */
function Radar({ a, b, axes }: { a: Side; b: Side; axes: string[] }) {
  const lowBetter = (x: number, y: number) => (x > 0 ? Math.min(x, y || x) / x : 1);
  const score = (s: Side, o: Side) => [s.passRate / 100, lowBetter(s.duration, o.duration), s.tokens != null && o.tokens != null ? lowBetter(s.tokens, o.tokens) : 1, lowBetter(s.rounds, o.rounds), s.cost != null && o.cost != null ? lowBetter(s.cost, o.cost) : 1];
  const R = 92, C = 120, n = axes.length;
  const pt = (i: number, v: number) => { const ang = -Math.PI / 2 + (i * 2 * Math.PI) / n; return [C + Math.cos(ang) * R * v, C + Math.sin(ang) * R * v]; };
  const poly = (vals: number[]) => vals.map((v, i) => pt(i, Math.max(0.04, v)).map((x) => x.toFixed(1)).join(",")).join(" ");
  return <svg viewBox="0 0 240 240" className="duel-radar" role="img">
    {[0.25, 0.5, 0.75, 1].map((f) => <polygon key={f} className="duel-radar__web" points={poly(Array(n).fill(f))} />)}
    {axes.map((label, i) => { const [x, y] = pt(i, 1); const [lx, ly] = pt(i, 1.17); return <g key={label}><line x1={C} y1={C} x2={x} y2={y} className="duel-radar__web" /><text x={lx} y={ly} textAnchor="middle" dominantBaseline="middle">{label}</text></g>; })}
    <polygon className="duel-radar__shape" data-h="classic" points={poly(score(a, b))} />
    <polygon className="duel-radar__shape" data-h="rlm" points={poly(score(b, a))} />
  </svg>;
}

type Metric = { label: string; a: number | null; b: number | null; fmt: (v: number) => string; better: "low" | "high" | "none" };
/** Mirrored bars: classic grows left, RLM right; the better side is highlighted. */
function Butterfly({ rows }: { rows: Metric[] }) {
  return <div className="duel-fly">{rows.map((m, i) => {
    const max = Math.max(m.a ?? 0, m.b ?? 0) || 1;
    const win = m.better === "none" || m.a == null || m.b == null || m.a === m.b ? null : (m.better === "low" ? m.a < m.b : m.a > m.b) ? "classic" : "rlm";
    return <div key={m.label} className="duel-fly__row" style={{ animationDelay: `${i * 70}ms` }}>
      <span className="duel-fly__val" data-win={win === "classic"}>{m.a == null ? "—" : m.fmt(m.a)}</span>
      <span className="duel-fly__bar" data-h="classic"><i style={{ width: `${((m.a ?? 0) / max) * 100}%` }} /></span>
      <span className="duel-fly__label">{m.label}</span>
      <span className="duel-fly__bar" data-h="rlm"><i style={{ width: `${((m.b ?? 0) / max) * 100}%` }} /></span>
      <span className="duel-fly__val" data-win={win === "rlm"}>{m.b == null ? "—" : m.fmt(m.b)}</span>
    </div>;
  })}</div>;
}

function TaskMatrix({ duel }: { duel: Duel }) {
  const t = useT().sections.duel;
  const ids = [...new Set([...duel.first.outcomes, ...duel.second.outcomes].map((o) => o.taskId))];
  const by = (r: BenchRunReport, id: string) => r.outcomes.filter((o) => o.taskId === id);
  const maxMs = Math.max(1, ...[...duel.first.outcomes, ...duel.second.outcomes].map((o) => o.durationMs));
  const cell = (os: BenchTaskOutcome[], h: (typeof SLOTS)[number]) => <span className="duel-task__cell" data-h={h}>
    {os.map((o, i) => <i key={i} data-state={o.error ? "error" : o.passed ? "pass" : "fail"} title={o.error ?? `${o.passed ? t.pass : t.fail} · ${(o.durationMs / 1000).toFixed(0)} s${tokensOf(o) != null ? ` · ${compact(tokensOf(o)!)} tok` : ""}`} />)}
    <b style={{ width: `${(median(os.map((o) => o.durationMs)) / maxMs) * 100}%` }} />
  </span>;
  return <div className="duel-tasks">{ids.map((id, i) => <div key={id} className="duel-task" style={{ animationDelay: `${i * 40}ms` }}>
    {cell(by(duel.first, id), "classic")}<span className="duel-task__id">{id}</span>{cell(by(duel.second, id), "rlm")}
  </div>)}</div>;
}

/** One plain sentence on the keep/drop-reasoning pair; the rules live in Rust (`compare_arms`). */
function Verdict({ duel }: { duel: Duel }) {
  const t = useT().sections.duel;
  const [comparison, setComparison] = useState<BenchComparison | null>(null);
  useEffect(() => {
    setComparison(null);
    void api.compareBenchRuns(duel.first, duel.second).then(setComparison).catch(() => setComparison(null));
  }, [duel]);
  if (!comparison) return null;
  const passed = (r: BenchRunReport) => r.outcomes.filter((o) => o.passed).length;
  return <p className="duel-verdict" data-verdict={comparison.verdict}>{t.verdict[comparison.verdict]({ kept: passed(duel.first), dropped: passed(duel.second), runs: duel.first.outcomes.length })}</p>;
}

function DuelView({ duel }: { duel: Duel }) {
  const t = useT().sections.duel;
  const a = side(duel.first), b = side(duel.second);
  const [nameA, nameB] = duel.mode === "engines" ? [t.classic, "RLM"] : [t.keepReasoning, t.dropReasoning];
  const delta = b.passRate - a.passRate;
  const sec = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return <div className="duel-view">
    <div className="duel-hero">
      <ScoreRing value={a.passRate} harness="classic" label={nameA} sub={t.runs(a.runs)} />
      <div className="duel-vs"><span>VS</span><em data-sign={Math.sign(Math.round(delta))}>{delta === 0 ? t.tie : `${delta > 0 ? "+" : ""}${Math.round(delta)} pts ${delta > 0 ? nameB : nameA}`}</em></div>
      <ScoreRing value={b.passRate} harness="rlm" label={nameB} sub={t.runs(b.runs)} />
    </div>
    {duel.mode === "compaction" && <Verdict duel={duel} />}
    <div className="md-grid-2">
      <div className="md-card"><h3>{t.radarTitle}</h3><Radar a={a} b={b} axes={t.axes} /><div className="duel-legend"><span data-h="classic">{nameA}</span><span data-h="rlm">{nameB}</span></div></div>
      <div className="md-card"><h3>{t.metricsTitle}</h3><Butterfly rows={[
        { label: t.mPass, a: a.passRate, b: b.passRate, fmt: percent, better: "high" },
        { label: t.mDuration, a: a.duration, b: b.duration, fmt: sec, better: "low" },
        { label: t.mTokens, a: a.tokens, b: b.tokens, fmt: compact, better: "low" },
        { label: t.mRounds, a: a.rounds, b: b.rounds, fmt: (v) => v.toFixed(1), better: "low" },
        { label: t.mCost, a: a.cost, b: b.cost, fmt: usd, better: "low" },
        { label: t.mCompactions, a: a.compactions, b: b.compactions, fmt: (v) => String(v), better: "none" },
      ]} /></div>
    </div>
    <div className="md-card md-card--wide"><h3>{t.tasksTitle}</h3><TaskMatrix duel={duel} /></div>
    {(a.failedToRun > 0 || b.failedToRun > 0 || duel.first.stopped || duel.second.stopped) && <p className="python-runtime__muted">{t.partial}</p>}
  </div>;
}

/** Real chats, not the bench: the same metrics split by engine over the selected period. */
function FieldComparison({ rows }: { rows: MeasuredModelStats[] }) {
  const t = useT().sections.duel;
  const agg = (h: string) => {
    const r = rows.filter((x) => x.harness === h);
    const sum = (f: (x: MeasuredModelStats) => number) => r.reduce((s, x) => s + f(x), 0);
    const turns = sum((x) => x.turns), usage = sum((x) => x.usageTurns), prompt = sum((x) => x.promptTokens), speed = sum((x) => x.speedSamples);
    const weighted = (f: (x: MeasuredModelStats) => number | null, w: (x: MeasuredModelStats) => number) => { const ws = r.filter((x) => f(x) != null); const tw = ws.reduce((s, x) => s + w(x), 0); return tw ? ws.reduce((s, x) => s + f(x)! * w(x), 0) / tw : null; };
    return turns ? {
      turns, errors: (sum((x) => x.errors) * 100) / turns,
      latency: weighted((x) => x.medianDurationMs, (x) => x.turns), ttft: weighted((x) => x.medianFirstTokenMs, (x) => x.turns),
      tps: speed ? weighted((x) => x.medianTokensPerSecond, (x) => x.speedSamples) : null,
      tokens: usage ? (prompt + sum((x) => x.outputTokens)) / usage : null, cache: prompt ? (sum((x) => x.cacheReadTokens) * 100) / prompt : null,
      cost: sum((x) => x.pricedTurns) ? sum((x) => x.apiCostUsd) / sum((x) => x.pricedTurns) : null,
      tools: sum((x) => x.toolCalls) / turns, toolErr: sum((x) => x.toolCalls) ? (sum((x) => x.toolErrors) * 100) / sum((x) => x.toolCalls) : null,
    } : null;
  };
  const a = agg("classic"), b = agg("rlm");
  if (!a || !b) return <p className="python-runtime__muted">{t.fieldEmpty}</p>;
  const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  return <>
    <div className="duel-legend"><span data-h="classic">{t.classic} · {t.turns(compact(a.turns))}</span><span data-h="rlm">RLM · {t.turns(compact(b.turns))}</span></div>
    <Butterfly rows={[
      { label: t.fErrors, a: a.errors, b: b.errors, fmt: percent, better: "low" },
      { label: t.fLatency, a: a.latency, b: b.latency, fmt: sec, better: "low" },
      { label: t.fTtft, a: a.ttft, b: b.ttft, fmt: sec, better: "low" },
      { label: t.fSpeed, a: a.tps, b: b.tps, fmt: (v) => `${v.toFixed(0)} tok/s`, better: "high" },
      { label: t.fTokens, a: a.tokens, b: b.tokens, fmt: compact, better: "low" },
      { label: t.fCache, a: a.cache, b: b.cache, fmt: percent, better: "high" },
      { label: t.fCost, a: a.cost, b: b.cost, fmt: usd, better: "low" },
      { label: t.fTools, a: a.tools, b: b.tools, fmt: (v) => v.toFixed(1), better: "low" },
      { label: t.fToolErr, a: a.toolErr, b: b.toolErr, fmt: percent, better: "low" },
    ]} />
  </>;
}

function LiveLanes({ state }: { state: Live }) {
  const t = useT().sections.duel;
  const names = state.mode === "engines" ? [t.classic, "RLM"] : [t.keepReasoning, t.dropReasoning];
  return <div className="duel-live" role="status">
    <p>{state.phase === "done" ? (state.error ? state.error : t.liveDone) : t.livePhase(names[state.phase], state.label)}</p>
    {SLOTS.map((slot, h) => <div key={slot} className="duel-lane" data-h={slot} data-active={state.phase === h}>
      <span>{names[h]}</span>
      <div>{Array.from({ length: Math.max(state.total, state.outcomes[h].length) }, (_, i) => {
        const o = state.outcomes[h][i];
        return <i key={i} data-state={!o ? (state.phase === h && i === state.outcomes[h].length ? "running" : "todo") : o.error ? "error" : o.passed ? "pass" : "fail"} title={o?.taskId} />;
      })}</div>
    </div>)}
    {state.phase !== "done" && <button type="button" className="settings-pane__btn" onClick={() => { emit({ ...state, stopping: true }); void api.stopBenchRun(); }}>{t.stop}</button>}
  </div>;
}

/** Benchmark: classic chat vs RLM chat on the same model and the same agent tasks. */
export function HarnessDuel({ measured }: { measured: MeasuredModelStats[] }) {
  const t = useT().sections.duel;
  const state = useLive();
  const [runs, setRuns] = useState<BenchRunReport[]>([]);
  const [model, setModel] = useState(MODELS[0]?.value ?? "");
  const [tags, setTags] = useState<string[]>(["bug"]);
  const [reps, setReps] = useState(1);
  const [confirm, setConfirm] = useState(false);
  const [pick, setPick] = useState(0);
  const [mode, setMode] = useState<Mode>("engines");
  const [taskCount, setTaskCount] = useState(0);
  const running = state != null && state.phase !== "done";
  useEffect(() => { void api.getBenchRuns().then(setRuns).catch(() => setRuns([])); }, [state?.phase]);
  useEffect(() => { void api.countBenchTasks(tags).then(setTaskCount).catch(() => setTaskCount(0)); }, [tags]);
  const list = useMemo(() => duels(runs, mode), [runs, mode]);
  const current = list[Math.min(pick, list.length - 1)];
  const agentRuns = taskCount * reps * ARMS[mode].length;
  const launch = () => {
    const [provider, ...rest] = model.split(":");
    setConfirm(false); setPick(0);
    void runDuel(mode, provider, rest.join(":"), tags, reps);
  };
  return <section className="md duel" aria-labelledby="duel-title">
    <h2 id="duel-title" className="md__title">{t.title}</h2>
    <p className="python-runtime__muted">{t.intro}</p>
    <div className="md-card md-card--wide duel-form">
      <div className="duel-tags" role="group" aria-label={t.compare}>{(["engines", "compaction"] as const).map((m) => <button key={m} type="button" aria-pressed={mode === m} disabled={running}
        onClick={() => { setMode(m); setPick(0); }}>{t.modes[m]}</button>)}</div>
      {mode === "compaction" && <p className="python-runtime__muted">{t.compactionHelp}</p>}
      <label>{t.model}<select value={model} onChange={(e) => setModel(e.target.value)} disabled={running}>{MODELS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</select></label>
      <div className="duel-tags" role="group" aria-label={t.tags}>{TAGS.map((tag) => <button key={tag} type="button" aria-pressed={tags.includes(tag)} disabled={running}
        onClick={() => setTags((s) => (s.includes(tag) ? s.filter((x) => x !== tag) : [...s, tag]))}>{t.tagLabels[tag]}</button>)}</div>
      <label>{t.repetitions}<input type="number" min={1} max={5} value={reps} disabled={running} onChange={(e) => setReps(Math.min(5, Math.max(1, Number(e.target.value) || 1)))} /></label>
      <label className="duel-confirm"><input type="checkbox" checked={confirm} disabled={running} onChange={(e) => setConfirm(e.target.checked)} />{t.confirm(agentRuns)}</label>
      <button type="button" className="duel-go" disabled={running || !confirm || !tags.length || !model || !agentRuns} onClick={launch}>{t.launch}</button>
      <p className="python-runtime__muted" data-testid="duel-runs">{t.runsNotice(agentRuns, taskCount, reps, ARMS[mode].length)}</p>
    </div>
    {state && <LiveLanes state={state} />}
    {current ? <>
      {list.length > 1 && <label className="duel-pick">{t.history}<select value={pick} onChange={(e) => setPick(Number(e.target.value))}>{list.map((d, i) => <option key={d.second.startedAtMs} value={i}>{new Date(d.second.startedAtMs).toLocaleString()} · {d.second.model} · {d.second.tags.join(", ")}</option>)}</select></label>}
      <p className="duel-sub">{current.second.provider}/{current.second.model} · {current.second.tags.map((x) => t.tagLabels[x as (typeof TAGS)[number]] ?? x).join(", ")}</p>
      <DuelView key={current.second.startedAtMs} duel={current} />
    </> : !state && <p className="python-runtime__muted">{t.empty}</p>}
    <div className="md-card md-card--wide"><h3>{t.fieldTitle}</h3><FieldComparison rows={measured} /></div>
    <p className="python-runtime__muted">{t.note}</p>
  </section>;
}
