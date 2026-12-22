import { Icon } from "@iconify/react";
import { useGameLayer } from "../../lib/gameLayer";
import { useT } from "../../lib/i18n";
import { CALIBRATION_TURNS, formatRatio, ghostTrack } from "../../lib/turnGrade";
import type { ChatBlock } from "./stream";

/** Result of the project's verify command after an RLM turn: green, or red with the end of the output. */
export function TurnVerifyBlock({
  block,
  onStop,
}: {
  block: Extract<ChatBlock, { kind: "turn-verify" }>;
  onStop?: () => void;
}) {
  const t = useT().chat.turnGrade;
  const icon =
    block.state === "running"
      ? "solar:refresh-linear"
      : block.state === "passed"
        ? "solar:check-circle-linear"
        : "solar:close-circle-linear";
  const label =
    block.state === "running" ? t.verifyRunning : block.state === "passed" ? t.verifyPassed : t.verifyFailed;
  return (
    <div className="msg" data-role="assistant">
      <div className="turn-verify" data-state={block.state}>
        <div className="turn-verify__head">
          <Icon icon={icon} width={13} height={13} />
          <span>{label}</span>
          <code>{block.command}</code>
          {block.state === "running" && onStop && (
            <button type="button" className="turn-verify__stop" onClick={onStop}>
              {t.verifyStop}
            </button>
          )}
        </div>
        {block.state === "failed" && block.output && <pre className="turn-verify__output">{block.output}</pre>}
      </div>
    </div>
  );
}

/** Small badge at the end of a verified turn; hidden when the game layer is off. */
export function TurnGradeBadge({ block }: { block: Extract<ChatBlock, { kind: "turn-grade" }> }) {
  const t = useT().chat.turnGrade;
  const enabled = useGameLayer();
  if (!enabled) return null;
  const graded = block.grade !== null && block.ratio !== null;
  const ghost = block.ratio !== null && block.grade !== null ? ghostTrack(block.ratio) : null;
  return (
    <div className="msg" data-role="assistant">
      <div
        className="turn-grade"
        data-grade={block.grade ?? "calibrating"}
        title={graded ? t.weight[block.weight] : t.calibrationHint(CALIBRATION_TURNS)}
      >
        {graded ? (
          <>
            <span className="turn-grade__letter">{block.grade}</span>
            <span>{t.ofMedian(formatRatio(block.ratio ?? 0))}</span>
            {ghost && (
              <span className="turn-ghost" role="img" aria-label={t.ghost(formatRatio(block.ratio ?? 0))}>
                <span className="turn-ghost__median" style={{ left: `${ghost.ghost}%` }} />
                <span className="turn-ghost__turn" style={{ left: `${ghost.turn}%` }} />
              </span>
            )}
          </>
        ) : (
          <span>{t.calibration(block.calibration ?? 0, CALIBRATION_TURNS)}</span>
        )}
      </div>
    </div>
  );
}
