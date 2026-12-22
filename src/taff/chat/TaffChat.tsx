import { useMemo, useRef } from "react";
import { ChatPane, type ExternalDropFeed, type SimpleChat } from "../../components/chat/ChatPane";
import { Claaky } from "../../components/claaky/Claaky";
import { RememberMethod } from "../methods/RememberMethod";
import { ApprovalCard } from "../safety/ApprovalCard";
import { useText } from "../useText";
import { currentStep, showsInTaff } from "./simpleView";
import { CHAT_TEXT } from "./text";
import type { SpaceChat } from "./useSpaceChat";

const NO_DROPS: ExternalDropFeed = { subscribe: () => () => {}, subscribeDrag: () => () => {} };

/** The shared chat of Claake Code, without anything technical. */
export function TaffChat({ spacePath, projectId, chat, onOpenSettings }: {
  spacePath: string;
  projectId: string | null;
  chat: SpaceChat;
  onOpenSettings: () => void;
}) {
  const t = useText(CHAT_TEXT);
  const dropZone = useRef<HTMLDivElement>(null);
  const simple = useMemo<SimpleChat>(() => ({
    shows: showsInTaff,
    step: (blocks) => t.steps[currentStep(blocks)],
    placeholder: t.placeholder,
    approval: (block, onDecide) => <ApprovalCard block={block} onDecide={onDecide} />,
    empty: (
      <div className="taff-welcome">
        <Claaky state="idle" size={72} decorative />
        <h1>{t.title}</h1>
        <p>{t.sub}</p>
      </div>
    ),
  }), [t]);
  if (!chat.boot) return null;
  const active = chat.boot.activeConversation;
  return (
    <ChatPane
      simple={simple}
      workspacePath={spacePath}
      conversationId={active.id}
      activeModel={active.model}
      modeModelSettings={active.modeModelSettings}
      streamingModel={null}
      planWorkflow={active.planWorkflow}
      goalWorkflow={active.goalWorkflow}
      isStreaming={chat.running.has(active.id)}
      history={active.history}
      subscribeEvents={chat.subscribeEvents}
      onSend={chat.send}
      onCompact={chat.compact}
      onModeChange={chat.setMode}
      onModelPreferenceChange={chat.setModel}
      onImplementPlanFresh={async () => {}}
      onStop={chat.stop}
      onOpenFile={() => {}}
      onOpenSettings={onOpenSettings}
      externalDrops={NO_DROPS}
      dropZoneRef={dropZone}
      belowHead={<RememberMethod chat={chat} projectId={projectId} />}
    />
  );
}
