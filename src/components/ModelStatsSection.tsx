import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "@iconify/react";
import { save } from "@tauri-apps/plugin-dialog";
import { modelStatsCalendarRange, shiftModelStatsCalendar } from "../lib/modelStatsPeriod";
import { ModelPricesEditor } from "./ModelPricesEditor";
import { MeasuredModelTable } from "./MeasuredModelTable";
import { UsageTimeline } from "./UsageTimeline";
import { ActiveBenchmarkSection } from "./ActiveBenchmarkSection";
import { HarnessDuel } from "./HarnessDuel";
import { GradeDistribution } from "./GradeDistribution";
import { ModelDashboard } from "./ModelDashboard";
import { language, messages, useT } from "../lib/i18n";
import type { Messages } from "../i18n/en";
import { api, type ModelStatsFilter, type ModelStatsReport, type ModelStatsRow } from "../lib/ipc";

/**
 * Settings “Model performance” (benchmark B3, docs/plansNouvellesFeatures.md).
 * Measures the user's real usage, not model quality: n is always shown and small samples flagged.
 */

type Period = "7" | "30" | "month" | "year" | "all";

type Column = {
  id: string;
  label: string;
  title: string;
  value: (row: ModelStatsRow) => number | null;
  format: (value: number) => string;
  /** Show a mini bar relative to the column max. */
  bar?: boolean;
};

const locale = () => (language() === "fr" ? "fr-FR" : "en-US");
const intFormat = { format: (value: number) => new Intl.NumberFormat(locale()).format(value) };
const compact = (value: number) =>
  value >= 10_000
    ? `${(value / 1000).toLocaleString(locale(), { maximumFractionDigits: 1 })} ${messages().sections.modelStats.kCompact}`
    : intFormat.format(Math.round(value));
const percent = (value: number) => `${(value * 100).toLocaleString(locale(), { maximumFractionDigits: 1 })} %`;
const ratio = (num: number, den: number) => (den > 0 ? num / den : null);

const buildColumns = (t: Messages["sections"]["modelStats"]): Column[] => [
  {
    id: "responses",
    label: t.colResponses,
    title: t.colResponsesTitle,
    value: (r) => r.responses,
    format: (v) => intFormat.format(v),
    bar: true,
  },
  {
    id: "conversations",
    label: t.colConversations,
    title: t.colConversationsTitle,
    value: (r) => r.conversations,
    format: (v) => intFormat.format(v),
  },
  {
    id: "prompt",
    label: t.colPrompt,
    title: t.colPromptTitle,
    value: (r) => ratio(r.promptTokens, r.responses),
    format: compact,
    bar: true,
  },
  {
    id: "output",
    label: t.colOutput,
    title: t.colOutputTitle,
    value: (r) => ratio(r.outputTokens, r.responses),
    format: compact,
    bar: true,
  },
  {
    id: "reasoning",
    label: t.colReasoning,
    title: t.colReasoningTitle,
    value: (r) => ratio(r.reasoningTokens, r.outputTokens),
    format: percent,
  },
  {
    id: "cache",
    label: t.colCache,
    title: t.colCacheTitle,
    value: (r) => ratio(r.cacheReadTokens, r.promptTokens),
    format: percent,
    bar: true,
  },
  {
    id: "toolErrors",
    label: t.colToolErrors,
    title: t.colToolErrorsTitle,
    value: (r) => ratio(r.toolErrors, r.toolCalls),
    format: percent,
  },
];

const rowKey = (r: ModelStatsRow) => `${r.harness}|${r.provider}|${r.model}`;

export function ModelStatsSection() {
  const t = useT().sections.modelStats;
  const COLUMNS = useMemo(() => buildColumns(t), [t]);
  const PERIODS: { label: string; value: Period }[] = [
    { label: t.period7, value: "7" },
    { label: t.period30, value: "30" },
    { label: t.periodMonth, value: "month" },
    { label: t.periodYear, value: "year" },
    { label: t.periodAll, value: "all" },
  ];
  const HARNESSES: { label: string; value: ModelStatsFilter["harness"] }[] = [
    { label: t.harnessAll, value: null },
    { label: "Chat", value: "classic" },
    { label: "RLM", value: "rlm" },
  ];
  const [period, setPeriod] = useState<Period>("30");
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  });
  const [year, setYear] = useState(() => String(new Date().getFullYear()));
  const [harness, setHarness] = useState<ModelStatsFilter["harness"]>(null);
  const calendar = period === "month" || period === "year" ? period : null;
  const calendarValue = calendar === "month" ? month : year;
  const range = useMemo(() => calendar ? modelStatsCalendarRange(calendar, calendarValue) : null, [calendar, calendarValue]);
  const validPeriod = !calendar || !!range;
  const filter = useMemo<ModelStatsFilter>(() => ({
    periodDays: period === "7" ? 7 : period === "30" ? 30 : null,
    harness,
    ...range,
  }), [period, harness, range]);
  const [loaded, setLoaded] = useState<{ filter: ModelStatsFilter; report: ModelStatsReport } | null>(null);
  // Never render the previous period under the newly selected label, even before the effect runs.
  const report = validPeriod && loaded && JSON.stringify(loaded.filter) === JSON.stringify(filter) ? loaded.report : null;
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sort, setSort] = useState<{ id: string; desc: boolean }>({ id: "responses", desc: true });

  const [clearing, setClearing] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [requestId] = useState(() => ({ current: 0 }));
  const load = useCallback(async () => {
    const id = ++requestId.current;
    setLoaded(null);
    setError(null);
    setStatus(null);
    if (!validPeriod) { setLoading(false); return; }
    setLoading(true);
    try {
      const next = await api.getModelStats(filter);
      if (id !== requestId.current) return;
      setLoaded({ filter, report: next });
      setError(null);
    } catch (err) {
      if (id === requestId.current) setError(String(err));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [filter, requestId, validPeriod]);

  useEffect(() => {
    void load();
    return () => { ++requestId.current; };
  }, [load, requestId]);

  const rows = useMemo(() => {
    const column = COLUMNS.find((c) => c.id === sort.id) ?? COLUMNS[0];
    const list = [...(report?.rows ?? [])];
    list.sort((a, b) => {
      const va = column.value(a) ?? -1;
      const vb = column.value(b) ?? -1;
      return sort.desc ? vb - va : va - vb;
    });
    return list;
  }, [report, sort]);

  const maxima = useMemo(() => {
    const out: Record<string, number> = {};
    for (const column of COLUMNS) {
      out[column.id] = Math.max(0, ...rows.map((r) => column.value(r) ?? 0));
    }
    return out;
  }, [rows]);

  const exportCsv = async () => {
    setStatus(null);
    try {
      const dest = await save({
        defaultPath: t.csvDefaultName,
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!dest) return;
      await api.exportModelStatsCsv(filter, dest);
      setStatus(t.csvSaved);
    } catch (err) {
      setError(String(err));
    }
  };

  const minReliable = report?.minReliable ?? 20;
  const toggleSort = (id: string) =>
    setSort((current) => (current.id === id ? { id, desc: !current.desc } : { id, desc: true }));

  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1>{t.title}</h1>
          <p className="settings-pane__subtitle">
            {t.subtitle}
          </p>
        </div>
        <div className="settings-pane__actions">
          <button type="button" className="settings-pane__btn" onClick={() => void load()} disabled={loading}>
            <Icon icon="solar:refresh-linear" width={13} height={13} />
            <span>{t.refresh}</span>
          </button>
          <button
            type="button"
            className="settings-pane__btn"
            onClick={() => void exportCsv()}
            disabled={loading || (!report?.rows.length && !report?.measured?.length)}
          >
            <Icon icon="solar:download-linear" width={13} height={13} />
            <span>{t.exportCsv}</span>
          </button>
        </div>
      </header>
      <div className="settings-pane__body python-runtime model-stats">
        <div className="model-stats__filters">
          <div className="model-stats__segmented" role="group" aria-label={t.period}>
            {PERIODS.map((p) => (
              <button
                key={p.label}
                type="button"
                data-active={period === p.value ? "true" : "false"}
                aria-pressed={period === p.value}
                onClick={() => setPeriod(p.value)}
              >
                {p.label}
              </button>
            ))}
          </div>
          {calendar && <div className="model-stats__calendar">
            <button type="button" className="settings-pane__btn" aria-label={calendar === "month" ? t.prevMonth : t.prevYear}
              disabled={!shiftModelStatsCalendar(calendar, calendarValue, -1)}
              onClick={() => { const next = shiftModelStatsCalendar(calendar, calendarValue, -1); if (next) (calendar === "month" ? setMonth : setYear)(next); }}>←</button>
            <label>
              <span>{calendar === "month" ? t.calendarMonth : t.calendarYear}</span>
              <input type={calendar === "month" ? "month" : "number"} min={calendar === "month" ? "0001-01" : 1}
                max={calendar === "month" ? "9998-12" : 9998} step={1} value={calendarValue}
                onChange={(event) => (calendar === "month" ? setMonth : setYear)(event.target.value)} />
            </label>
            <button type="button" className="settings-pane__btn" aria-label={calendar === "month" ? t.nextMonth : t.nextYear}
              disabled={!shiftModelStatsCalendar(calendar, calendarValue, 1)}
              onClick={() => { const next = shiftModelStatsCalendar(calendar, calendarValue, 1); if (next) (calendar === "month" ? setMonth : setYear)(next); }}>→</button>
          </div>}
          <div className="model-stats__segmented" role="group" aria-label={t.harness}>
            {HARNESSES.map((h) => (
              <button
                key={h.label}
                type="button"
                data-active={filter.harness === h.value ? "true" : "false"}
                aria-pressed={filter.harness === h.value}
                onClick={() => setHarness(h.value)}
              >
                {h.label}
              </button>
            ))}
          </div>
          {report && (
            <span className="python-runtime__muted">
              {t.totalResponses(intFormat.format(report.totalResponses))}
            </span>
          )}
        </div>

        <p className="python-runtime__muted" aria-live="polite">
          {range ? t.rangeText(new Date(range.startAtMs).toLocaleString(locale()), new Date(range.endAtMs).toLocaleString(locale()))
            : calendar ? t.invalidPeriod
            : period === "all" ? t.allHistory : t.lastDays(period)}
          {t.timezone}{Intl.DateTimeFormat().resolvedOptions().timeZone}
        </p>
        <GradeDistribution grades={report?.grades} />
        {loading && <p className="python-runtime__muted" role="status">{t.loadingStats}</p>}
        {error && <p className="python-runtime__error" role="alert">{error}</p>}
        {status && <p className="python-runtime__muted" role="status">{status}</p>}

        {report && !report.rows.length && <p className="python-runtime__muted">{t.noHistorical}</p>}
        {report && <>
          <ModelDashboard measured={report.measured ?? []} />
          {calendar && <UsageTimeline period={calendar} value={calendarValue} harness={harness} />}
          <MeasuredModelTable rows={report.measured ?? []} minReliable={minReliable} />
          <details><summary>{t.pricesSummary}</summary><ModelPricesEditor key={JSON.stringify(report.prices ?? [])} initial={report.prices ?? []} onSaved={() => { void load(); window.dispatchEvent(new Event("claakecode:model-stats-changed")); }} /></details>
          <div className="settings-pane__actions">
            {confirmClear ? <>
              <button type="button" className="settings-pane__btn" disabled={clearing} onClick={async () => {
                setClearing(true);
                try { await api.clearModelStats(); setConfirmClear(false); await load(); window.dispatchEvent(new Event("claakecode:model-stats-changed")); }
                catch (e) { setError(String(e)); } finally { setClearing(false); }
              }}>{t.confirmClear}</button>
              <button type="button" className="settings-pane__btn" onClick={() => setConfirmClear(false)}>{t.cancel}</button>
            </> : <button type="button" className="settings-pane__btn" onClick={() => setConfirmClear(true)}>{t.clear}</button>}
          </div>
          <p className="python-runtime__muted">{t.clearNote}</p>
        </>}
        <HarnessDuel measured={report?.measured ?? []} />
        <ActiveBenchmarkSection />
        <h2>{t.retroTitle}</h2>
        {!report ? null : rows.length === 0 ? (
          <div className="model-stats__empty">
            <strong>{t.emptyTitle}</strong>
            <p className="python-runtime__muted">
              {t.emptyHint}
              {filter.harness === "rlm" && t.emptyRlm}
            </p>
          </div>
        ) : (
          <div className="model-stats__table-wrap">
            <table className="model-stats__table">
              <thead>
                <tr>
                  <th scope="col">{t.model}</th>
                  {COLUMNS.map((c) => (
                    <th
                      key={c.id}
                      scope="col"
                      title={c.title}
                      aria-sort={sort.id === c.id ? (sort.desc ? "descending" : "ascending") : "none"}
                    >
                      <button type="button" onClick={() => toggleSort(c.id)}>
                        {c.label}
                        {sort.id === c.id && <span aria-hidden="true">{sort.desc ? " ↓" : " ↑"}</span>}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const lowSample = row.responses < minReliable;
                  return (
                    <tr key={rowKey(row)} data-low={lowSample ? "true" : "false"}>
                      <th scope="row">
                        <span className="model-stats__model">{row.model}</span>
                        <span className="model-stats__sub">
                          {row.provider}
                          <span className="rlm-memory__badge">{row.harness === "rlm" ? "RLM" : "Chat"}</span>
                          {lowSample && (
                            <span
                              className="model-stats__warn"
                              title={t.lowTitle(minReliable)}
                            >
                              {t.lowN}
                            </span>
                          )}
                        </span>
                      </th>
                      {COLUMNS.map((c) => {
                        const value = c.value(row);
                        const max = maxima[c.id];
                        return (
                          <td key={c.id}>
                            <span>{value === null ? "—" : c.format(value)}</span>
                            {c.bar && value !== null && max > 0 && (
                              <span className="model-stats__bar" aria-hidden="true">
                                <span style={{ width: `${Math.max(2, (value / max) * 100)}%` }} />
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <ul className="model-stats__notes python-runtime__muted">
          <li>
            {t.note1(minReliable)}
          </li>
          <li>
            {t.note2}
          </li>
          <li>
            {t.note3}
          </li>
          <li>{t.note4}</li>
        </ul>
      </div>
    </>
  );
}
