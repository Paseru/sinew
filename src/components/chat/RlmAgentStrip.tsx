import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useT } from "../../lib/i18n";
import { useRlmDetails } from "../../lib/rlmDetails";
import type { RlmAgentInfo } from "../../types";

const SHOW_AGENT_EVENT = "claakecode:show-rlm-agent";

/** Brings a sub-agent's line into view and marks it for a moment, opening the finished ones if needed. */
export function showRlmAgent(id: string) {
  window.dispatchEvent(new CustomEvent(SHOW_AGENT_EVENT, { detail: id }));
}

/** Compact list of the direct sub-agents of an RLM chat, above the composer. Finished ones fold into a count. */
export function RlmAgentStrip({ agents }: { agents?: RlmAgentInfo[] }) {
  const t = useT();
  const showDetails = useRlmDetails();
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const show = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      const agent = agents?.find((a) => a.id === id);
      if (!agent) return;
      if (agent.status !== "running") flushSync(() => setOpen(true));
      const line = Array.from(listRef.current?.querySelectorAll<HTMLElement>(".rlm-agents__item") ?? []).find(
        (el) => el.dataset.agentId === id,
      );
      if (!line) return;
      line.scrollIntoView({ block: "nearest" });
      line.dataset.flash = "true";
      window.setTimeout(() => delete line.dataset.flash, 1400);
    };
    window.addEventListener(SHOW_AGENT_EVENT, show);
    return () => window.removeEventListener(SHOW_AGENT_EVENT, show);
  }, [agents]);
  if (!agents || agents.length === 0) return null;
  const labels = t.chat.rlmAgents;
  const completed = agents.filter((a) => a.status === "completed").length;
  const failed = agents.filter((a) => a.status === "error").length;
  const shown = showDetails || open ? agents : agents.filter((a) => a.status === "running");
  const summary = [completed > 0 && labels.completedCount(completed), failed > 0 && labels.errorCount(failed)]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="rlm-agents" ref={listRef}>
      {shown.length > 0 && (
        <div className="rlm-agents__list" role="list" aria-label={labels.label}>
          {shown.map((agent) => (
            <div key={agent.id} className="rlm-agents__item" role="listitem" data-status={agent.status} data-agent-id={agent.id}>
              <span className="rlm-agents__dot" aria-hidden="true" />
              <span className="rlm-agents__name">{agent.name}</span>
              <span className="rlm-agents__model" title={agent.model}>
                {agent.model.split("/").pop()}
              </span>
              <span className="rlm-agents__status">{labels[agent.status]}</span>
              {agent.activity && (
                <span className="rlm-agents__activity" title={agent.activity}>
                  {agent.activity}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {!showDetails && summary && (
        <button type="button" className="rlm-agents__finished" aria-expanded={open} onClick={() => setOpen(!open)}>
          {labels.label} · {summary}
        </button>
      )}
    </div>
  );
}
