import { useEffect, useMemo, useRef, useState } from "react";
import { api, type MeasuredModelStats, type ModelUsageBucket } from "../lib/ipc";
import { useT } from "../lib/i18n";
import { compact, locale, percent, usd } from "../lib/usageFormat";
import { setUsagePrefs, useUsage, type UsagePrefs } from "../lib/usageStore";
import { SubscriptionQuotas } from "./SubscriptionQuotas";
import "../styles/model-dashboard.css";
import "../styles/usage-section.css";

type Period = "24h" | "7d" | "30d" | "90d";
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** Bucket layout per period; at most 366 buckets per series request. */
const LAYOUT: Record<Period, { count: number; size: number }> = {
  "24h": { count: 24, size: HOUR }, "7d": { count: 28, size: 6 * HOUR }, "30d": { count: 30, size: DAY }, "90d": { count: 90, size: DAY },
};
const KINDS = ["fresh", "cacheRead", "cacheWrite", "output"] as const;
type Kind = (typeof KINDS)[number];

function buckets(period: Period, now: number) {
  const { count, size } = LAYOUT[period];
  const end = new Date(now);
  if (size >= DAY) end.setHours(24, 0, 0, 0); else end.setMinutes(60, 0, 0);
  const endMs = size === 6 * HOUR ? end.getTime() + ((6 - (end.getHours() % 6)) % 6) * HOUR : end.getTime();
  return Array.from({ length: count }, (_, i) => ({ startAtMs: endMs - (count - i) * size, endAtMs: endMs - (count - i - 1) * size }));
}

const split = (b: { promptTokens: number; cacheReadTokens: number; cacheCreationTokens: number; outputTokens: number }): Record<Kind, number> => ({
  fresh: Math.max(0, b.promptTokens - b.cacheReadTokens - b.cacheCreationTokens),
  cacheRead: b.cacheReadTokens, cacheWrite: b.cacheCreationTokens, output: b.outputTokens,
});
const total = (k: Record<Kind, number>) => KINDS.reduce((s, x) => s + k[x], 0);

function bucketLabel(ms: number, period: Period) {
  const d = new Date(ms);
  return period === "24h" || period === "7d"
    ? d.toLocaleString(locale(), period === "24h" ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit" })
    : d.toLocaleDateString(locale(), { day: "numeric", month: "short" });
}

/** Stacked token area chart with a hover crosshair. */
function TokenFlow({ series, period }: { series: ModelUsageBucket[]; period: Period }) {
  const t = useT().sections.usagePage;
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const W = 640, H = 200, n = series.length;
  const stacks = series.map((b) => split(b));
  const max = Math.max(1, ...stacks.map(total));
  const x = (i: number) => (n === 1 ? W / 2 : (i / (n - 1)) * W);
  const y = (v: number) => H - (v / max) * (H - 12);
  const layers = KINDS.map((kind, k) => {
    const lower = stacks.map((s) => KINDS.slice(0, k).reduce((sum, x) => sum + s[x], 0));
    const upper = lower.map((l, i) => l + stacks[i][kind]);
    const top = upper.map((v, i) => `${x(i)},${y(v)}`).join(" ");
    const bottom = lower.map((v, i) => `${x(i)},${y(v)}`).reverse().join(" ");
    return <polygon key={kind} data-k={kind} points={`${top} ${bottom}`} />;
  });
  const move = (e: React.MouseEvent) => {
    const r = ref.current!.getBoundingClientRect();
    setHover(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1)))));
  };
  const h = hover != null ? stacks[hover] : null;
  return <div className="us-chart">
    <svg ref={ref} viewBox={`0 0 ${W} ${H}`} className="us-flow md-reveal" onMouseMove={move} onMouseLeave={() => setHover(null)} role="img" aria-label={t.flowTitle}>
      {[0.25, 0.5, 0.75, 1].map((f) => <line key={f} className="us-grid" x1="0" x2={W} y1={y(max * f)} y2={y(max * f)} />)}
      {layers}
      {hover != null && <line className="us-cross" x1={x(hover)} x2={x(hover)} y1="0" y2={H} />}
    </svg>
    <div className="us-axis"><span>{bucketLabel(series[0].startAtMs, period)}</span><span>{compact(max)} {t.tokensUnit}</span><span>{bucketLabel(series[n - 1].startAtMs, period)}</span></div>
    {h && hover != null && <div className="us-tip" style={{ left: `${(x(hover) / W) * 100}%` }}>
      <b>{bucketLabel(series[hover].startAtMs, period)}</b>
      {KINDS.map((k) => <span key={k}><i data-k={k} />{t.kinds[k]}<em>{compact(h[k])}</em></span>)}
      <span className="us-tip__total">{t.totalLabel}<em>{compact(total(h))}</em></span>
      {series[hover].estimatedCost != null && <span>{t.apiValue}<em>{usd(series[hover].estimatedCost!)}</em></span>}
    </div>}
  </div>;
}

/** API-value bars per bucket; the billed part (OpenRouter) is drawn inside. */
function CostBars({ series, period }: { series: ModelUsageBucket[]; period: Period }) {
  const t = useT().sections.usagePage;
  const W = 640, H = 120, n = series.length, gap = n > 40 ? 1 : 3;
  const value = (b: ModelUsageBucket) => Math.max(b.estimatedCost ?? 0, b.billedUsd);
  const max = Math.max(0.0001, ...series.map(value));
  const bw = W / n - gap;
  return <div className="us-chart">
    <svg viewBox={`0 0 ${W} ${H}`} className="us-cost md-reveal" role="img" aria-label={t.costTitle}>
      {series.map((b, i) => {
        const h = (value(b) / max) * (H - 6), hb = (b.billedUsd / max) * (H - 6);
        return <g key={b.startAtMs}>
          <title>{`${bucketLabel(b.startAtMs, period)} · ${usd(b.estimatedCost ?? 0)}${b.billedUsd ? ` · ${t.billed} ${usd(b.billedUsd)}` : ""}`}</title>
          <rect x={i * (bw + gap)} y={H - h} width={bw} height={Math.max(h, value(b) > 0 ? 1.5 : 0)} rx="2" className="us-cost__api" />
          {hb > 0 && <rect x={i * (bw + gap)} y={H - hb} width={bw} height={hb} rx="2" className="us-cost__billed" />}
        </g>;
      })}
    </svg>
    <div className="us-axis"><span>{bucketLabel(series[0].startAtMs, period)}</span><span>{t.costMax(usd(max))}</span><span>{bucketLabel(series[n - 1].startAtMs, period)}</span></div>
  </div>;
}

/** Weekday × hour activity over the last 14 days. */
function Heatmap({ series }: { series: ModelUsageBucket[] }) {
  const t = useT().sections.usagePage;
  const grid = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const b of series) { const d = new Date(b.startAtMs); grid[(d.getDay() + 6) % 7][d.getHours()] += b.promptTokens + b.outputTokens; }
  const max = Math.max(1, ...grid.flat());
  const days = Array.from({ length: 7 }, (_, i) => new Date(2024, 0, 1 + i).toLocaleDateString(locale(), { weekday: "short" }));
  return <div className="us-heat" role="img" aria-label={t.heatTitle}>
    {grid.map((row, d) => <div key={d} className="us-heat__row"><span>{days[d]}</span>
      {row.map((v, h) => <i key={h} style={{ opacity: v ? 0.15 + 0.85 * Math.sqrt(v / max) : undefined, animationDelay: `${(d * 24 + h) * 3}ms` }} data-on={v > 0} title={`${days[d]} ${h} h · ${compact(v)} ${t.tokensUnit}`} />)}
    </div>)}
    <div className="us-heat__row us-heat__hours"><span />{Array.from({ length: 24 }, (_, h) => <small key={h}>{h % 6 === 0 ? `${h}h` : ""}</small>)}</div>
  </div>;
}

function ModelBreakdown({ rows }: { rows: MeasuredModelStats[] }) {
  const t = useT().sections.usagePage;
  const models = useMemo(() => {
    const map = new Map<string, { label: string; harness: Record<string, number>; kinds: Record<Kind, number>; cost: number; turns: number }>();
    for (const r of rows) {
      const key = `${r.provider}/${r.model}`;
      const m = map.get(key) ?? { label: r.model, harness: {}, kinds: { fresh: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, cost: 0, turns: 0 };
      const k = split(r);
      KINDS.forEach((x) => (m.kinds[x] += k[x]));
      m.harness[r.harness] = (m.harness[r.harness] ?? 0) + total(k);
      m.cost += r.apiCostUsd ?? 0; m.turns += r.turns;
      map.set(key, m);
    }
    return [...map.values()].sort((a, b) => total(b.kinds) - total(a.kinds)).slice(0, 8);
  }, [rows]);
  const max = Math.max(1, ...models.map((m) => total(m.kinds)));
  if (!models.length) return <p className="python-runtime__muted">{t.empty}</p>;
  return <div className="us-models">{models.map((m) => <div key={m.label} className="us-model">
    <span className="us-model__label" title={m.label}>{m.label}<small>{Object.entries(m.harness).map(([h, v]) => `${h} ${percent((v * 100) / Math.max(1, total(m.kinds)))}`).join(" · ")}</small></span>
    <span className="us-model__track" style={{ width: `${(total(m.kinds) / max) * 100}%` }}>{KINDS.map((k) => <i key={k} data-k={k} style={{ flexGrow: m.kinds[k] }} title={`${t.kinds[k]} · ${compact(m.kinds[k])}`} />)}</span>
    <span className="us-model__value">{compact(total(m.kinds))}<small>{m.cost ? usd(m.cost) : "—"}</small></span>
  </div>)}</div>;
}

function Prefs({ prefs }: { prefs: UsagePrefs }) {
  const t = useT().sections.usagePage;
  return <div className="md-card md-card--wide us-prefs">
    <h3>{t.bubbleTitle}</h3>
    <label className="us-switch"><input type="checkbox" checked={prefs.bubble} onChange={(e) => setUsagePrefs({ bubble: e.target.checked })} /><span>{t.bubbleShow}</span></label>
    <label>{t.bubbleFocus}<select value={prefs.focus} onChange={(e) => setUsagePrefs({ focus: e.target.value as UsagePrefs["focus"] })}>
      <option value="auto">{t.focusAuto}</option><option value="anthropic">Claude</option><option value="openai">ChatGPT / Codex</option></select></label>
    <label>{t.warnAt(prefs.warnAt)}<input type="range" min="50" max="100" step="5" value={prefs.warnAt} onChange={(e) => setUsagePrefs({ warnAt: Number(e.target.value) })} /></label>
    <p className="python-runtime__muted">{t.bubbleIntro}</p>
  </div>;
}

/** Settings → Usage: plan quotas, bubble preferences and the detailed token / cost views. */
export function UsageSection() {
  const t = useT().sections.usagePage;
  const { prefs } = useUsage();
  const [period, setPeriod] = useState<Period>("7d");
  const [data, setData] = useState<{ series: ModelUsageBucket[]; heat: ModelUsageBucket[]; models: MeasuredModelStats[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const now = Date.now();
    const list = buckets(period, now);
    const heatEnd = new Date(now); heatEnd.setMinutes(60, 0, 0);
    const heat = Array.from({ length: 14 * 24 }, (_, i) => ({ startAtMs: heatEnd.getTime() - (336 - i) * HOUR, endAtMs: heatEnd.getTime() - (335 - i) * HOUR }));
    Promise.all([
      api.getModelUsageSeries({ buckets: list }),
      api.getModelUsageSeries({ buckets: heat }),
      api.getModelStats({ periodDays: null, harness: null, startAtMs: list[0].startAtMs, endAtMs: list[list.length - 1].endAtMs }),
    ]).then(([series, heatSeries, report]) => { if (live) { setData({ series, heat: heatSeries, models: report.measured }); setError(null); } })
      .catch((e) => live && setError(String(e)));
    return () => { live = false; };
  }, [period]);

  const kpi = useMemo(() => {
    if (!data) return null;
    const s = data.series;
    const sum = (f: (b: ModelUsageBucket) => number) => s.reduce((a, b) => a + f(b), 0);
    const prompt = sum((b) => b.promptTokens), tokens = prompt + sum((b) => b.outputTokens), turns = sum((b) => b.turns);
    const peak = s.reduce((p, b) => (b.promptTokens + b.outputTokens > p.promptTokens + p.outputTokens ? b : p), s[0]);
    return { tokens, turns, api: sum((b) => b.estimatedCost ?? 0), billed: sum((b) => b.billedUsd), hit: prompt ? (sum((b) => b.cacheReadTokens) * 100) / prompt : 0, perTurn: turns ? tokens / turns : 0, peak };
  }, [data]);

  return <section className="md us" aria-labelledby="usage-title">
    <div className="us-head">
      <h2 id="usage-title" className="md__title">{t.title}</h2>
      <div className="us-seg" role="tablist">{(Object.keys(LAYOUT) as Period[]).map((p) => <button key={p} type="button" role="tab" aria-selected={p === period} onClick={() => setPeriod(p)}>{t.periods[p]}</button>)}</div>
    </div>
    <SubscriptionQuotas />
    <Prefs prefs={prefs} />
    {error && <p className="python-runtime__error" role="alert">{error}</p>}
    {data && kpi && <>
      <div className="md-kpis">
        <div className="md-kpi"><span className="md-kpi__label">{t.kpiTokens}</span><strong className="md-kpi__value">{compact(kpi.tokens)}</strong><span className="md-kpi__sub">{t.kpiTurns(compact(kpi.turns))}</span></div>
        <div className="md-kpi"><span className="md-kpi__label">{t.apiValue}</span><strong className="md-kpi__value">{usd(kpi.api)}</strong><span className="md-kpi__sub">{t.kpiBilled(usd(kpi.billed))}</span></div>
        <div className="md-kpi"><span className="md-kpi__label">{t.kpiCache}</span><strong className="md-kpi__value">{percent(kpi.hit)}</strong><span className="md-kpi__sub">{t.kpiCacheSub}</span></div>
        <div className="md-kpi"><span className="md-kpi__label">{t.kpiPerTurn}</span><strong className="md-kpi__value">{compact(kpi.perTurn)}</strong><span className="md-kpi__sub">{t.kpiPeak(bucketLabel(kpi.peak.startAtMs, period))}</span></div>
      </div>
      <div className="md-card md-card--wide">
        <h3>{t.flowTitle}</h3>
        <div className="md-legend us-legend">{KINDS.map((k) => <span key={k}><i data-k={k} />{t.kinds[k]}</span>)}</div>
        <TokenFlow series={data.series} period={period} />
      </div>
      <div className="md-grid-2">
        <div className="md-card"><h3>{t.costTitle}</h3><CostBars series={data.series} period={period} /></div>
        <div className="md-card"><h3>{t.heatTitle}</h3><Heatmap series={data.heat} /></div>
      </div>
      <div className="md-card md-card--wide"><h3>{t.modelsTitle}</h3><ModelBreakdown rows={data.models} /></div>
      <p className="python-runtime__muted">{t.note}</p>
    </>}
  </section>;
}
