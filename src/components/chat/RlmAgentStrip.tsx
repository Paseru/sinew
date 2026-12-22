import { useState } from "react";
import { useT } from "../../lib/i18n";
import { useRlmDetails } from "../../lib/rlmDetails";
import type { RlmAgentInfo } from "../../types";

/** Compact list of the direct sub-agents of an RLM chat, above the composer. Finished ones fold into a count. */
export function RlmAgentStrip({ agents }: { agents?: RlmAgentInfo[] }) {
  const t = useT();
  const showDetails = useRlmDetails();
  const [open, setOpen] = useState(false);
  if (!agents || agents.length === 0) return null;
  const labels = t.chat.rlmAgents;
  const completed = agents.filter((a) => a.status === "completed").length;
  const failed = agents.filter((a) => a.status === "error").length;
  const shown = showDetails || open ? agents : agents.filter((a) => a.status === "running");
  const summary = [completed > 0 && labels.completedCount(completed), failed > 0 && labels.errorCount(failed)]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="rlm-agents">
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
