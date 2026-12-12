import { useState } from "react";
import { api } from "../../lib/ipc";
import { runActions, type FactoryPolicy, type FactoryRun } from "../../lib/factory";
import { useT } from "../../lib/i18n";
import "../../styles/factory.css";

type Artifact = "AwaitingSpecApproval" | "AwaitingContractApproval" | "AwaitingInfraApproval" | "Escalated" | "AwaitingPolicyApproval";
const ARTIFACT_STATES: readonly string[] = ["AwaitingSpecApproval", "AwaitingContractApproval", "AwaitingInfraApproval", "Escalated", "AwaitingPolicyApproval"];

/** One factory run in the RLM chat: state, artifact to approve, guard verdict, proof. */
export function FactoryRunCard({ run }: { run: FactoryRun }) {
  const t = useT().chat.factory;
  const actions = runActions(run);
  const [amending, setAmending] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<FactoryPolicy | null>(null);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setAmending(false);
      setText("");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const showPolicy = () =>
    act(async () => setPolicy(await api.factoryPolicy(run.workspace)));
  const artifact = run.state === "AwaitingPolicyApproval" ? policy?.content || run.artifact : run.question && run.state === "Escalated" ? run.question : run.artifact;
  const artifactLabel = ARTIFACT_STATES.includes(run.state) ? t.artifact[run.state as Artifact] : null;
  const reply = run.state === "Escalated";

  return (
    <article className="factory-card" data-state={run.state} aria-label={`${t.title} ${run.id}`}>
      <header className="factory-card__head">
        <span className="factory-card__mode">{t.mode[run.mode]}</span>
        <strong className="factory-card__state">{t.states[run.state]}</strong>
        {run.attempt > 0 && <span className="factory-card__meta">{t.attempt(run.attempt)}</span>}
        {run.reviewRounds > 0 && <span className="factory-card__meta">{t.reviewRound(run.reviewRounds)}</span>}
      </header>
      <p className="factory-card__intent">{run.intent}</p>
      {run.activity && !actions.approve && run.state !== "Done" && <p className="factory-card__activity">{run.activity}</p>}
      {artifactLabel && (artifact || actions.approvePolicy) && (
        <section className="factory-card__artifact">
          <h4>{artifactLabel}</h4>
          {actions.approvePolicy && <p className="factory-card__warn">{t.policyRunsCommands}</p>}
          {actions.approvePolicy && !policy && <button type="button" className="factory-card__btn" disabled={busy} onClick={() => void showPolicy()}>{t.artifact.AwaitingPolicyApproval}</button>}
          {artifact && <pre>{artifact}</pre>}
          {actions.approvePolicy && <span className="factory-card__meta">{t.policyHash(run.policySha256)}</span>}
        </section>
      )}
      {run.verdict && (
        <section className="factory-card__artifact">
          <h4>{t.verdict}</h4>
          <pre>{run.verdict}</pre>
        </section>
      )}
      {run.error && <p className="factory-card__error" role="alert">{t.error}: {run.error}</p>}
      {error && <p className="factory-card__error" role="alert">{error}</p>}
      {run.state === "Done" && (
        <dl className="factory-card__done">
          {run.branch && <><dt>{t.branch}</dt><dd><code>{run.branch}</code></dd></>}
          {run.worktree && <><dt>{t.worktree}</dt><dd><code>{run.worktree}</code></dd></>}
          {run.proof && <><dt>{t.proof}</dt><dd><code>{run.proof}</code></dd></>}
        </dl>
      )}
      {amending && (
        <div className="factory-card__amend">
          <textarea
            value={text}
            rows={3}
            autoFocus
            placeholder={reply ? t.answerPlaceholder : t.amendPlaceholder}
            onChange={(e) => setText(e.target.value)}
          />
          <button type="button" className="factory-card__btn" data-primary="true" disabled={busy || !text.trim()} onClick={() => void act(() => api.factoryAmend(run.id, text.trim()))}>{t.send}</button>
          <button type="button" className="factory-card__btn" onClick={() => setAmending(false)}>{t.cancel}</button>
        </div>
      )}
      {!amending && (actions.approve || actions.approvePolicy || actions.amend || actions.abort) && (
        <footer className="factory-card__actions">
          {actions.approve && <button type="button" className="factory-card__btn" data-primary="true" disabled={busy} onClick={() => void act(() => api.factoryApprove(run.id))}>{t.approve}</button>}
          {actions.approvePolicy && <button type="button" className="factory-card__btn" data-primary="true" disabled={busy || !(policy?.sha256 || run.policySha256)} onClick={() => void act(() => api.factoryApprovePolicy(run.workspace, policy?.sha256 || run.policySha256))}>{t.approvePolicy}</button>}
          {actions.amend && <button type="button" className="factory-card__btn" disabled={busy} onClick={() => setAmending(true)}>{reply ? t.answer : t.amend}</button>}
          {actions.abort && <button type="button" className="factory-card__btn" data-danger="true" disabled={busy} onClick={() => void act(() => api.factoryAbort(run.id))}>{t.abort}</button>}
        </footer>
      )}
    </article>
  );
}
