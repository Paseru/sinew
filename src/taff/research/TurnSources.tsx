import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ChatBlock } from "../../components/chat/stream";
import { useText } from "../useText";
import { citedUnread, type Source } from "./cited";
import { RESEARCH_TEXT } from "./text";
import "./research.css";

/** After an answer of the research: the citations that nobody opened. */
export function TurnSources({ spacePath, blocks }: { spacePath: string; blocks: ChatBlock[] }) {
  const t = useText(RESEARCH_TEXT);
  const [unread, setUnread] = useState<string[]>([]);
  const answer = blocks
    .slice(blocks.map((block) => block.kind).lastIndexOf("user-text") + 1)
    .flatMap((block) => (block.kind === "assistant-text" ? [block.text] : []))
    .join("\n");
  useEffect(() => {
    if (!answer) return setUnread([]);
    invoke<Source[]>("taff_sources", { space: spacePath }).then((sources) => setUnread(citedUnread(answer, sources)), console.error);
  }, [spacePath, answer]);
  if (unread.length === 0) return null;
  return (
    <p className="taff-unread" role="note">
      {t.unread} {unread.join(" · ")}
    </p>
  );
}
