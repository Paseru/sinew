import { useT } from "../lib/i18n";
import type { QuotaResult, QuotaWindow } from "../lib/ipc";
import { clock, compact, duration, usd } from "../lib/usageFormat";
import { exhaustionAt, useUsage, useUsagePrefs } from "../lib/usageStore";
import { PROVIDER_LABEL, tone, useNow } from "./SubscriptionQuotas";
import "../styles/usage-bubble.css";

const find = (r: QuotaResult | undefined, id: string) => r?.quota?.windows.find((w) => w.id === id);

/** Two concentric rings, like activity rings: outside the 5-hour window, inside the week. */
function Rings({ five, week, label }: { five?: QuotaWindow; week?: QuotaWindow; label: string }) {
  const ring = (r: number, used: number | undefined, k: string) => {
    const c = 2 * Math.PI * r;
    const value = Math.min(100, Math.max(0, used ?? 0));
    return <g key={k} data-ring={k}>
      <circle className="usage-bubble__track" cx="24" cy="24" r={r} />
      {used != null && <circle className="usage-bubble__arc" cx="24" cy="24" r={r} strokeDasharray={`${(value / 100) * c} ${c}`} />}
    </g>;
  };
  return <svg viewBox="0 0 48 48" aria-hidden="true">
    {ring(20, five?.usedPercent, "five")}
    {ring(14, week?.usedPercent, "week")}
    <text x="24" y="24" dominantBaseline="central" textAnchor="middle">{label}</text>
  </svg>;
}

function Row({ w, now }: { w: QuotaWindow; now: number }) {
  const t = useT().sections.quotas;
  const used = Math.min(100, Math.max(0, w.usedPercent));
  return <li>
    <span>{t.windowLabel(w.id.split(":").pop()!)}{w.id.includes(":") && <small> · {w.id.split(":")[0]}</small>}</span>
    <i><b style={{ width: `${used}%` }} /></i>
    <strong>{Math.round(used)} %</strong>
    {w.resetsAtMs != null && <small className="usage-bubble__reset">{t.resetsIn(duration(w.resetsAtMs - now), clock(w.resetsAtMs))}</small>}
  </li>;
}

/** Title bar quota indicator; click opens Settings → Usage. */
export function UsageBubble({ onOpen }: { onOpen: () => void }) {
  const prefs = useUsagePrefs();
  return prefs.bubble ? <Bubble onOpen={onOpen} /> : null;
}

function Bubble({ onOpen }: { onOpen: () => void }) {
  const t = useT().sections.usagePage;
  const tq = useT().sections.quotas;
  const { results, today, prefs } = useUsage();
  const now = useNow();
  const plans = results.filter((r) => r.quota?.windows.length);
  const focus = prefs.focus === "auto"
    ? [...plans].sort((a, b) => (find(b, "5h")?.usedPercent ?? 0) - (find(a, "5h")?.usedPercent ?? 0))[0]
    : plans.find((r) => r.provider === prefs.focus) ?? plans[0];
  const five = find(focus, "5h"), week = find(focus, "7d");
  const main = five ?? week;
  const level = main ? tone(main.usedPercent, prefs.warnAt) : "idle";
  const eta = main ? exhaustionAt(main, now) : null;
  const label = main ? `${Math.round(main.usedPercent)}` : "–";
  return <div className="usage-bubble" data-tone={level}>
    <button type="button" className="usage-bubble__orb" onClick={onOpen}
      aria-label={main ? t.bubbleAria(PROVIDER_LABEL[focus!.provider], Math.round(main.usedPercent)) : t.bubbleAriaIdle}>
      <Rings five={five} week={week} label={label} />
    </button>
    <div className="usage-bubble__panel" role="tooltip">
      {plans.map((r) => <section key={r.provider}>
        <h4>{PROVIDER_LABEL[r.provider]}{r.quota?.plan && <small> · {r.quota.plan}</small>}</h4>
        <ul>{r.quota!.windows.map((w) => <Row key={w.id} w={w} now={now} />)}</ul>
      </section>)}
      {main && <p data-strong={eta != null}>{eta ? tq.projectionHit(clock(eta)) : tq.projectionSafe}</p>}
      {today && <p className="usage-bubble__today">{t.today(compact(today.tokens), compact(today.turns), usd(today.apiCost))}</p>}
      {!plans.length && <p>{t.noPlan}</p>}
      <p className="usage-bubble__hint">{t.openHint}</p>
    </div>
  </div>;
}
