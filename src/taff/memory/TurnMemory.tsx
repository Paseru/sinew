import type { ChatBlock } from "../../components/chat/stream";
import { useText } from "../useText";
import { remembered } from "./remembered";
import { MEMORY_TEXT } from "./text";
import "./memory.css";

/** After a turn: what Claaky added to its memory, and the way to correct it. */
export function TurnMemory({ blocks, onCorrect }: { blocks: ChatBlock[]; onCorrect: () => void }) {
  const t = useText(MEMORY_TEXT);
  const facts = remembered(blocks);
  if (facts.length === 0) return null;
  return (
    <p className="memory-kept">
      {t.justKept} {facts.join(" · ")}{" "}
      <button type="button" onClick={onCorrect}>{t.correct}</button>
    </p>
  );
}
