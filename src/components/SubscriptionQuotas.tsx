import { Icon } from "@iconify/react";
import { useEffect, useState } from "react";
import type { QuotaWindow } from "../lib/ipc";
import { useT } from "../lib/i18n";
import { clock, compact, duration, usd } from "../lib/usageFormat";
import { exhaustionAt, refreshUsage, usageKey, useUsage, windowStart, type LocalUsage, type QuotaSnapshot } from "../lib/usageStore";

export const PROVIDER_LABEL: Record<string, string> = { anthropic: "Claude", openai: "ChatGPT / Codex" };
export const tone = (used: number, warnAt: number) => (used >= warnAt ? "danger" : used >= warnAt * 0.7 ? "warn" : "ok");

export function useNow(stepMs = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = window.setInterval(() => setNow(Date.now()), stepMs); return () => window.clearInterval(id); }, [stepMs]);
  return now;
}

/** Used % over the window: measured snapshots, the steady pace to the reset, and the projection. */
function BurnChart({ w, history, now }: { w: QuotaWindow; history: QuotaSnapshot[]; now: number }) {
  const t = useT().sections.quotas;
  const start = windowStart(w);
  if (start == null || w.resetsAtMs == null) return null;
  const W = 280, H = 96, span = w.resetsAtMs - start;
  const x = (ms: number) => (Math.min(Math.max(ms, start), w.resetsAtMs!) - start) / span * W;
  const y = (p: number) => H - (Math.min(100, Math.max(0, p)) / 100) * H;
  const points = [{ at: start, used: 0 }, ...history.filter((s) => s.at >= start), { at: now, used: w.usedPercent }];
  const line = points.map((p) => `${x(p.at).toFixed(1)},${y(p.used).toFixed(1)}`).join(" ");
  const eta = exhaustionAt(w, now);
  const rate = now > start ? w.usedPercent / (now - start) : 0;
  const end = eta ?? w.resetsAtMs;
  const endUsed = eta ? 100 : w.usedPercent + rate * (w.resetsAtMs - now);
  const id = `burn-${w.id.replace(/\W/g, "")}`;
  return <svg className="md-burn" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t.burnLabel}>
    <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="currentColor" stopOpacity=".35" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></linearGradient></defs>
    {[25, 50, 75].map((p) => <line key={p} className="md-burn__grid" x1="0" x2={W} y1={y(p)} y2={y(p)} />)}
    <line className="md-burn__pace" x1="0" y1={H} x2={W} y2="0"><title>{t.paceLine}</title></line>
    <polygon fill={`url(#${id})`} points={`0,${H} ${line} ${x(now)},${H}`} />
    <polyline className="md-burn__line" points={line} />
    {now < w.resetsAtMs && <line className="md-burn__proj" x1={x(now)} y1={y(w.usedPercent)} x2={x(end)} y2={y(endUsed)}><title>{t.projectionLine}</title></line>}
    {eta && <circle className="md-burn__eta" cx={x(eta)} cy={y(100)} r="4"><title>{t.projectionHit(clock(eta))}</title></circle>}
    <circle className="md-burn__now" cx={x(now)} cy={y(w.usedPercent)} r="3.5" />
  </svg>;
}

function WindowCard({ provider, w, usage, history, now, warnAt }: { provider: string; w: QuotaWindow; usage?: LocalUsage; history: QuotaSnapshot[]; now: number; warnAt: number }) {
  const t = useT().sections.quotas;
  const used = Math.min(100, Math.max(0, w.usedPercent));
  const start = windowStart(w);
  const eta = exhaustionAt(w, now);
  const capacity = usage && used >= 5 && usage.apiCost > 0 ? { cost: (usage.apiCost * 100) / used, tokens: (usage.tokens * 100) / used } : null;
  const [scope, period] = w.id.includes(":") ? w.id.split(":") : [null, w.id];
  return <div className="md-quota" data-tone={tone(used, warnAt)}>
    <div className="md-quota__head">
      <span>{t.windowLabel(period)}{scope && <small> · {scope}</small>}</span>
      <strong>{Math.round(used)} %</strong>
    </div>
    <div className="md-quota__gauge" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used} aria-label={`${PROVIDER_LABEL[provider]} ${w.id}`}>
      <span style={{ width: `${used}%` }} />
      {start != null && w.resetsAtMs != null && <i style={{ left: `${Math.min(100, ((now - start) * 100) / (w.resetsAtMs - start))}%` }} title={t.timeMarker} />}
    </div>
    <BurnChart w={w} history={history} now={now} />
    {w.resetsAtMs != null && <p>{t.resetsIn(duration(w.resetsAtMs - now), clock(w.resetsAtMs))}</p>}
    {start != null && used >= 1 && <p data-strong={eta != null}>{eta ? t.projectionHit(clock(eta)) : t.projectionSafe}</p>}
    {usage && <p className="md-quota__local">{t.local(compact(usage.tokens), compact(usage.turns), usd(usage.apiCost))}</p>}
    {capacity && <p className="md-quota__local" title={t.capacityTitle}>{t.capacity(usd(capacity.cost), compact(capacity.tokens))}</p>}
  </div>;
}

/** Claude and ChatGPT plan quotas: the provider's own 5-hour and weekly percentages. */
export function SubscriptionQuotas() {
  const t = useT().sections.quotas;
  const { results, usage, history, loading, error, prefs } = useUsage();
  const now = useNow();
  const shown = results.filter((r) => r.quota || r.error);
  return <div className="md-card md-card--wide md-quotas">
    <div className="md-quotas__title">
      <h3>{t.title}</h3>
      <button type="button" className="settings-pane__btn" disabled={loading} onClick={() => void refreshUsage()}>
        <Icon icon="solar:refresh-linear" width={13} height={13} /><span>{t.refresh}</span>
      </button>
    </div>
    {error && <p className="python-runtime__error" role="alert">{error}</p>}
    {!loading && !error && !shown.length && <p className="python-runtime__muted">{t.none}</p>}
    {shown.map((r) => <div key={r.provider} className="md-quotas__provider">
      <h4>{PROVIDER_LABEL[r.provider]}{r.quota?.plan && <small> · {r.quota.plan}</small>}</h4>
      {r.error ? <p className="python-runtime__error">{/invalid_grant|refresh token not found/i.test(r.error) ? t.reconnect(PROVIDER_LABEL[r.provider]) : t.failed(r.error)}</p>
        : !r.quota?.windows.length ? <p className="python-runtime__muted">{t.noWindows}</p>
        : <div className="md-quotas__grid">{r.quota.windows.map((w) => {
          const key = usageKey(r.provider, w);
          return <WindowCard key={w.id} provider={r.provider} w={w} usage={usage[key]} history={history[key] ?? []} now={now} warnAt={prefs.warnAt} />;
        })}</div>}
    </div>)}
    <p className="python-runtime__muted">{t.note}</p>
  </div>;
}
