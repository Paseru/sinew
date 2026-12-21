import { useT } from "../../lib/i18n";
import type { RlmAgentInfo } from "../../types";

/** Compact list of the direct sub-agents of an RLM chat, above the composer. */
export function RlmAgentStrip({ agents }: { agents?: RlmAgentInfo[] }) {
  const t = useT();
  if (!agents || agents.length === 0) return null;
  const labels = t.chat.rlmAgents;
  return (
    <div className="rlm-agents" role="list" aria-label={labels.label}>
      {agents.map((agent) => (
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
  );
}
