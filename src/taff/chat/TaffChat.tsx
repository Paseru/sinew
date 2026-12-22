import { useMemo, useRef, useState } from "react";
import { queueComposerText } from "../../components/chat/ChatSurface";
import { ChatPane, type ExternalDropFeed, type SimpleChat } from "../../components/chat/ChatPane";
import { Claaky } from "../../components/claaky/Claaky";
import { RememberMethod } from "../methods/RememberMethod";
import { documentsApi } from "../documents/api";
import { DOCUMENTS_TEXT } from "../documents/text";
import { TurnFiles } from "../documents/TurnFiles";
import { Dialog } from "../ui/Dialog";
import { RESEARCH_TEXT } from "../research/text";
import { ApprovalCard } from "../safety/ApprovalCard";
import { useText } from "../useText";
import { currentStep, showsInTaff } from "./simpleView";
import { CHAT_TEXT } from "./text";
import type { SpaceChat } from "./useSpaceChat";

const NO_DROPS: ExternalDropFeed = { subscribe: () => () => {}, subscribeDrag: () => () => {} };

/** The shared chat of Claake Code, without anything technical. */
export function TaffChat({ research, spacePath, projectId, chat, onOpenSettings }: {
  research: boolean;
  spacePath: string;
  projectId: string | null;
  chat: SpaceChat;
  onOpenSettings: () => void;
}) {
  const t = useText(CHAT_TEXT);
  const r = useText(RESEARCH_TEXT);
  const active = chat.boot?.activeConversation.id;
  const docs = useText(DOCUMENTS_TEXT);
  const [cannotOpen, setCannotOpen] = useState(false);
  const dropZone = useRef<HTMLDivElement>(null);
  const simple = useMemo<SimpleChat>(() => ({
    shows: showsInTaff,
    step: (blocks) => t.steps[currentStep(blocks)],
    placeholder: research ? r.placeholder : t.placeholder,
    turnEnd: (startedAtMs) => <TurnFiles spacePath={spacePath} startedAtMs={startedAtMs} />,
    approval: (block, onDecide) => <ApprovalCard block={block} onDecide={onDecide} />,
    empty: (
      <div className="taff-welcome">
        <Claaky state="idle" size={72} decorative />
        <h1>{research ? r.title : t.title}</h1>
        <p>{research ? r.sub : t.sub}</p>
        {research && active && (
          <div className="taff-welcome__starts">
            {r.starts.map((start) => (
              <button key={start.label} type="button" className="taff-btn" onClick={() => queueComposerText(active, start.text)}>{start.label}</button>
            ))}
          </div>
        )}
      </div>
    ),
  }), [t, r, research, spacePath, active]);
  if (!chat.boot) return null;
  const conversation = chat.boot.activeConversation;
  return (
    <>
      <ChatPane
        simple={simple}
        workspacePath={spacePath}
        conversationId={conversation.id}
        activeModel={conversation.model}
        modeModelSettings={conversation.modeModelSettings}
        streamingModel={null}
        planWorkflow={conversation.planWorkflow}
        goalWorkflow={conversation.goalWorkflow}
        isStreaming={chat.running.has(conversation.id)}
        history={conversation.history}
        subscribeEvents={chat.subscribeEvents}
        onSend={chat.send}
        onCompact={chat.compact}
        onModeChange={chat.setMode}
        onModelPreferenceChange={chat.setModel}
        onImplementPlanFresh={async () => {}}
        onStop={chat.stop}
        onOpenFile={(path) => void documentsApi.open(spacePath, path).catch(() => setCannotOpen(true))}
        onOpenSettings={onOpenSettings}
        externalDrops={NO_DROPS}
        dropZoneRef={dropZone}
        belowHead={<RememberMethod chat={chat} projectId={projectId} />}
      />
      {cannotOpen && (
        <Dialog title={docs.noticeTitle} onClose={() => setCannotOpen(false)}>
          <p>{docs.openFailed}</p>
          <div className="taff-dialog__actions">
            <button type="button" className="taff-btn taff-btn--main" onClick={() => setCannotOpen(false)}>{docs.ok}</button>
          </div>
        </Dialog>
      )}
    </>
  );
}
