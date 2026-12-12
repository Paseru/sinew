import { useSyncExternalStore } from "react";
import { api, type QuotaResult, type QuotaWindow } from "./ipc";

/** Shared subscription-quota state: one poller for the usage bubble and Settings → Usage. */

export type LocalUsage = { tokens: number; turns: number; apiCost: number };
export type QuotaSnapshot = { at: number; used: number };
export type UsagePrefs = {
  bubble: boolean;
  /** Provider shown by the bubble; "auto" = the most used 5-hour window. */
  focus: "auto" | "anthropic" | "openai";
  /** Percent from which the bubble turns red. */
  warnAt: number;
};
export type UsageState = {
  results: QuotaResult[];
  usage: Record<string, LocalUsage>;
  today: LocalUsage | null;
  history: Record<string, QuotaSnapshot[]>;
  loading: boolean;
  error: string | null;
  prefs: UsagePrefs;
};

const REFRESH_MS = 120_000;
const HISTORY_KEY = "claakecode:quota-history";
const PREFS_KEY = "claakecode:usage-prefs";
const HISTORY_DAYS = 8;
const DEFAULT_PREFS: UsagePrefs = { bubble: true, focus: "auto", warnAt: 85 };

const readJson = <T,>(key: string, fallback: T): T => {
  try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? "null") }; } catch { return fallback; }
};

let state: UsageState = {
  results: [], usage: {}, today: null, loading: false, error: null,
  history: readJson<Record<string, QuotaSnapshot[]>>(HISTORY_KEY, {}),
  prefs: readJson(PREFS_KEY, DEFAULT_PREFS),
};
const listeners = new Set<() => void>();
let timer: number | undefined;
let pollers = 0;

function set(patch: Partial<UsageState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export const usageKey = (provider: string, w: QuotaWindow) => `${provider}|${w.id}`;
export const windowStart = (w: QuotaWindow) =>
  w.resetsAtMs != null && w.windowMinutes != null ? w.resetsAtMs - w.windowMinutes * 60_000 : null;

/** Linear pace since the window opened: when 100 % would be reached, or null if it lasts. */
export function exhaustionAt(w: QuotaWindow, now: number): number | null {
  const start = windowStart(w);
  if (start == null || w.resetsAtMs == null || w.usedPercent < 1 || now - start < 5 * 60_000) return null;
  if (w.usedPercent >= 100) return now;
  const eta = now + ((100 - w.usedPercent) * (now - start)) / w.usedPercent;
  return eta < w.resetsAtMs ? eta : null;
}

async function measure(startAtMs: number, endAtMs: number, provider?: string): Promise<LocalUsage> {
  const report = await api.getModelStats({ periodDays: null, harness: null, startAtMs, endAtMs });
  const rows = provider ? report.measured.filter((m) => m.provider === provider) : report.measured;
  return {
    tokens: rows.reduce((s, m) => s + m.promptTokens + m.outputTokens, 0),
    turns: rows.reduce((s, m) => s + m.turns, 0),
    apiCost: rows.reduce((s, m) => s + (m.apiCostUsd ?? 0), 0),
  };
}

function record(results: QuotaResult[], now: number) {
  const history = { ...state.history };
  const cutoff = now - HISTORY_DAYS * 86_400_000;
  for (const r of results) for (const w of r.quota?.windows ?? []) {
    const key = usageKey(r.provider, w);
    const start = windowStart(w) ?? cutoff;
    const kept = (history[key] ?? []).filter((s) => s.at >= Math.max(cutoff, start));
    kept.push({ at: now, used: w.usedPercent });
    history[key] = kept;
  }
  for (const key of Object.keys(history)) if (!history[key].some((s) => s.at >= cutoff)) delete history[key];
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  return history;
}

export async function refreshUsage() {
  if (state.loading) return;
  set({ loading: true });
  try {
    const now = Date.now();
    const results = await api.getSubscriptionQuotas();
    const usage: Record<string, LocalUsage> = {};
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const [today] = await Promise.all([
      measure(midnight, now + 1),
      ...results.flatMap((r) => (r.quota?.windows ?? []).map(async (w) => {
        const start = windowStart(w);
        if (start != null && start < now) usage[usageKey(r.provider, w)] = await measure(start, now + 1, r.provider);
      })),
    ]);
    set({ results, usage, today: today as LocalUsage, history: record(results, now), error: null });
  } catch (err) {
    set({ error: String(err) });
  } finally {
    set({ loading: false });
  }
}

export function setUsagePrefs(patch: Partial<UsagePrefs>) {
  const prefs = { ...state.prefs, ...patch };
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  set({ prefs });
}

function listen(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Subscribes and keeps the poller running while at least one polling subscriber is mounted. */
function poll(listener: () => void) {
  const stop = listen(listener);
  if (++pollers === 1) {
    void refreshUsage();
    timer = window.setInterval(() => void refreshUsage(), REFRESH_MS);
  }
  return () => {
    stop();
    if (--pollers === 0) window.clearInterval(timer);
  };
}

export function useUsage(): UsageState {
  return useSyncExternalStore(poll, () => state);
}

/** Preferences only: does not start polling (the bubble may be turned off). */
export function useUsagePrefs(): UsagePrefs {
  return useSyncExternalStore(listen, () => state.prefs);
}
