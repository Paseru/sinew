import { useEffect, useState } from "react";
import { api } from "../lib/ipc";
import { useT } from "../lib/i18n";
import { MODELS, modelRefFromId } from "../lib/models";
import { clampIdle, IDLE_MAX, IDLE_MIN, type FactoryEcosystem, type FactoryPolicy, type FactorySettings } from "../lib/factory";
import "../styles/factory.css";

const ECOSYSTEMS: FactoryEcosystem[] = ["python", "node", "rust"];
const STEPS = ["spec", "implement", "review"] as const;

function ModelSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT().sections.factoryPage;
  // Prime takes `provider/name`; MODELS values are `provider:name` ids.
  const selector = (id: string) => { const ref = modelRefFromId(id); return `${ref.provider}/${ref.name}`; };
  const options = MODELS.map((m) => selector(m.value));
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t.defaultModel}</option>
      {value && !options.includes(value) && <option value={value}>{value}</option>}
      {MODELS.map((m) => <option key={m.value} value={selector(m.value)}>{m.label}</option>)}
    </select>
  );
}

/** Settings → Factory: models per step, idle limit, and the repository policy. */
export function FactorySection({ workspacePath }: { workspacePath: string }) {
  const t = useT().sections.factoryPage;
  const [settings, setSettings] = useState<FactorySettings | null>(null);
  const [policy, setPolicy] = useState<FactoryPolicy | null>(null);
  const [ecosystem, setEcosystem] = useState<FactoryEcosystem>("python");
  const [error, setError] = useState<string | null>(null);

  const guard = async (fn: () => Promise<void>) => {
    setError(null);
    try { await fn(); } catch (err) { setError(String(err)); }
  };

  useEffect(() => {
    void guard(async () => setSettings(await api.factoryGetSettings()));
  }, []);
  useEffect(() => {
    setPolicy(null);
    if (workspacePath) void guard(async () => setPolicy(await api.factoryPolicy(workspacePath)));
  }, [workspacePath]);

  const save = (patch: Partial<FactorySettings>) => {
    if (!settings) return;
    const next = { ...settings, ...patch, idleSeconds: clampIdle(patch.idleSeconds ?? settings.idleSeconds) };
    setSettings(next);
    void guard(async () => setSettings(await api.factorySetSettings(next)));
  };

  return (
    <section className="md factory-section" aria-labelledby="factory-title">
      <h2 id="factory-title" className="md__title">{t.title}</h2>
      <p className="python-runtime__muted">{t.intro}</p>
      {error && <p className="python-runtime__error" role="alert">{error}</p>}
      {settings && (
        <div className="md-card md-card--wide factory-section">
          {STEPS.map((step) => (
            <label key={step}>{t[step]}<ModelSelect value={settings[step]} onChange={(v) => save({ [step]: v })} /></label>
          ))}
          {settings.review && settings.review.split("/")[0] === settings.implement.split("/")[0] && (
            <p className="python-runtime__muted" role="status">{t.sameFamily}</p>
          )}
          <label>
            {t.idle(settings.idleSeconds)}
            <input
              type="range" min={IDLE_MIN} max={IDLE_MAX} step={30} value={settings.idleSeconds}
              onChange={(e) => setSettings({ ...settings, idleSeconds: Number(e.target.value) })}
              onPointerUp={() => save({})} onKeyUp={() => save({})}
            />
          </label>
        </div>
      )}
      <div className="md-card md-card--wide factory-section">
        <h3>{t.policyTitle}</h3>
        {!workspacePath ? <p className="python-runtime__muted">{t.noWorkspace}</p> : policy && (
          policy.exists ? (
            <>
              <p>{policy.approved ? t.approved : t.notApproved} · <code>{policy.sha256.slice(0, 12)}</code></p>
              {policy.error && <p className="python-runtime__error" role="alert">{policy.error}</p>}
              <pre>{policy.content}</pre>
              <div className="factory-section__row">
                {!policy.approved && (
                  <button type="button" onClick={() => void guard(async () => setPolicy(await api.factoryApprovePolicy(workspacePath, policy.sha256)))}>{t.approve}</button>
                )}
                {policy.approved && (
                  <button type="button" onClick={() => void guard(async () => setPolicy(await api.factoryRevokePolicy(workspacePath)))}>{t.revoke}</button>
                )}
              </div>
            </>
          ) : (
            <div className="factory-section__row">
              {policy.error && <p className="python-runtime__error" role="alert">{policy.error}</p>}
              <select value={ecosystem} aria-label={t.ecosystem} onChange={(e) => setEcosystem(e.target.value as FactoryEcosystem)}>
                {ECOSYSTEMS.map((e) => <option key={e} value={e}>{e}</option>)}
              </select>
              <button type="button" onClick={() => void guard(async () => setPolicy(await api.factoryInitPolicy(workspacePath, ecosystem)))}>{t.create}</button>
            </div>
          )
        )}
      </div>
    </section>
  );
}
