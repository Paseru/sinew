import { useState } from "react";
import type { ChatBlock } from "../../components/chat/stream";
import { useText } from "../useText";
import { approvalDetails, approvalSentence } from "./approval";
import "./safety.css";
import { SAFETY_TEXT } from "./text";

/** Asks the user before an action that leaves the project. Every action asks again. */
export function ApprovalCard({ block, onDecide }: {
  block: Extract<ChatBlock, { kind: "tool" }>;
  onDecide: (decision: "once" | "reject") => void;
}) {
  const t = useText(SAFETY_TEXT);
  const [decision, setDecision] = useState<"once" | "reject" | null>(null);
  const details = approvalDetails(block.argsPretty, t);
  const decide = (next: "once" | "reject") => {
    setDecision(next);
    onDecide(next);
  };
  return (
    <section className="taff-approval" aria-label={t.title}>
      <h3>{t.title}</h3>
      <p>{approvalSentence(block.name, block.summary, t)}</p>
      {/* What goes out to an application must be read before saying yes. */}
      <details open={block.name.startsWith("mcp__") || block.name === "plan_request"}>
        <summary>{t.detail}</summary>
        {details.length === 0 ? <p>{t.noDetail}</p> : (
          <dl>
            {details.map(({ label, value }) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        )}
      </details>
      {decision ? (
        <p role="status">{decision === "once" ? t.allowed : t.refused}</p>
      ) : (
        <div className="taff-approval__actions">
          <button type="button" className="taff-btn" onClick={() => decide("reject")}>{t.refuse}</button>
          <button type="button" className="taff-btn taff-btn--main" onClick={() => decide("once")}>{t.allow}</button>
        </div>
      )}
    </section>
  );
}
