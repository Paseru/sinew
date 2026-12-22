import { useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { listen } from "@tauri-apps/api/event";
import type { ChatPane } from "../../components/chat/ChatPane";
import { api } from "../../lib/ipc";
import { modelRefWithThinking } from "../../lib/models";
import { sendMessageWithBusyRetry, titleFromOutgoingUserText } from "../../lib/sendMessage";
import type {
  ActiveTurnsChangedPayload,
  ActiveTurnSummary,
  AgentEvent,
  AgentMode,
  ConversationEventBatchPayload,
  ConversationEventPayload,
  ModelRef,
  SavedConversation,
  ThinkingLevel,
  WorkspaceBootstrap,
} from "../../types";

type Subscriber = (conversationId: string, event: AgentEvent, sequence?: number) => void;
/** What the shared chat gives. Not the order of `api.sendMessage`, which has one more argument. */
type SendArgs = Parameters<ComponentProps<typeof ChatPane>["onSend"]>;

/** Conversations of one space, on the same backend commands and events as Claake Code. */
export function useSpaceChat(spacePath: string) {
  const [boot, setBoot] = useState<WorkspaceBootstrap | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const subscribers = useRef(new Set<Subscriber>());
  const lastSequence = useRef(new Map<string, number>());
  const workspaceId = useRef<string | null>(null);
  const activeId = boot?.activeConversation.id;

  const open = useCallback((next: WorkspaceBootstrap) => {
    workspaceId.current = next.workspace.path;
    setError(null);
    setBoot(next);
  }, []);

  const patchActive = useCallback((id: string, patch: (current: SavedConversation) => SavedConversation) => {
    setBoot((current) =>
      current && current.activeConversation.id === id
        ? { ...current, activeConversation: patch(current.activeConversation) }
        : current,
    );
  }, []);

  const mark = useCallback((id: string, isRunning: boolean) => {
    setRunning((current) => {
      if (current.has(id) === isRunning) return current;
      const next = new Set(current);
      if (isRunning) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const refresh = useCallback(async (id: string) => {
    const [conversation, conversations] = await Promise.all([
      api.loadConversation(spacePath, id),
      api.listConversations(spacePath),
    ]);
    setBoot((current) =>
      current && {
        ...current,
        conversations,
        activeConversation: current.activeConversation.id === id ? conversation : current.activeConversation,
      },
    );
  }, [spacePath]);

  const load = useCallback(() => {
    api.openWorkspace(spacePath).then(open, (err) => setError(String(err)));
  }, [open, spacePath]);
  useEffect(load, [load]);

  const dispatch = useCallback((id: string, event: AgentEvent, sequence?: number) => {
    if (sequence) {
      // A lower number is a new turn; the same number is a replayed duplicate.
      if (lastSequence.current.get(id) === sequence) return;
      lastSequence.current.set(id, sequence);
    }
    if (event.type === "turn_started") mark(id, true);
    subscribers.current.forEach((notify) => notify(id, event, sequence));
    if (event.type === "turn_finished") {
      mark(id, false);
      refresh(id).catch(console.error);
    }
  }, [mark, refresh]);

  const syncTurns = useCallback(async (turns: ActiveTurnSummary[]) => {
    const mine = turns.filter((turn) => turn.workspaceId === workspaceId.current);
    setRunning(new Set(mine.map((turn) => turn.conversationId)));
    for (const { conversationId, latestSequence } of mine) {
      const known = lastSequence.current.get(conversationId) ?? 0;
      if (latestSequence === known) continue;
      const replay = await api.replayActiveTurnEvents(spacePath, conversationId, latestSequence < known ? 0 : known);
      replay.events.forEach(({ event, sequence }) => dispatch(conversationId, event, sequence));
    }
  }, [dispatch, spacePath]);

  const ready = boot !== null;
  useEffect(() => {
    if (!ready) return;
    const mine = (id?: string) => id === undefined || id === workspaceId.current;
    const stops = [
      listen<ConversationEventPayload>("agent-event", ({ payload }) => {
        if (mine(payload.workspaceId)) dispatch(payload.conversationId, payload.event, payload.sequence);
      }),
      listen<ConversationEventBatchPayload>("agent-event-batch", ({ payload }) => {
        if (!mine(payload.workspaceId)) return;
        payload.events.forEach(({ event, sequence }) => dispatch(payload.conversationId, event, sequence));
      }),
      listen<ActiveTurnsChangedPayload>("active-turns-changed", ({ payload }) => {
        syncTurns(payload.activeTurns).catch(console.error);
      }),
      // A conversation made by the backend, for example by an automation.
      listen<{ workspaceId: string }>("conversations-changed", ({ payload }) => {
        if (!mine(payload.workspaceId)) return;
        api.listConversations(spacePath)
          .then((conversations) => setBoot((current) => current && { ...current, conversations }))
          .catch(console.error);
      }),
    ];
    api.listActiveTurns().then(syncTurns).catch(console.error);
    return () => stops.forEach((stop) => void stop.then((off) => off()));
  }, [dispatch, ready, spacePath, syncTurns]);

  const subscribeEvents = useCallback((notify: Subscriber) => {
    subscribers.current.add(notify);
    return () => void subscribers.current.delete(notify);
  }, []);

  const select = useCallback(async (id: string) => {
    const conversation = await api.loadConversation(spacePath, id);
    setBoot((current) => current && { ...current, activeConversation: conversation });
  }, [spacePath]);

  /** Opens an empty conversation, reusing the current one while nothing was said in it. */
  const create = useCallback(async () => {
    if (boot && boot.activeConversation.history.length === 0 && !running.has(boot.activeConversation.id)) {
      return boot.activeConversation.id;
    }
    const next = await api.createConversation(spacePath);
    open(next);
    return next.activeConversation.id;
  }, [boot, open, running, spacePath]);

  const rename = useCallback(async (id: string, title: string) => {
    const conversations = await api.renameConversation(spacePath, id, title);
    setBoot((current) => current && { ...current, conversations });
  }, [spacePath]);

  const remove = useCallback(async (id: string) => open(await api.deleteConversation(spacePath, id)), [open, spacePath]);

  const send = useCallback(async (...args: SendArgs) => {
    if (!activeId) return;
    const [text, attachments, model, thinking, mode, serviceTier, rewriteFrom, planControl, visibility, revert, voice] = args;
    const title = boot?.activeConversation.history.length === 0 ? titleFromOutgoingUserText(text) : null;
    if (title) {
      setBoot((current) => current && {
        ...current,
        conversations: current.conversations.map((c) => (c.id === activeId ? { ...c, title } : c)),
      });
    }
    mark(activeId, true);
    try {
      await sendMessageWithBusyRetry(
        spacePath, activeId, text, attachments, model, thinking, mode, serviceTier, rewriteFrom, planControl, visibility, revert, undefined, voice,
      );
    } catch (err) {
      mark(activeId, false);
      throw err;
    } finally {
      refresh(activeId).catch(console.error);
    }
  }, [activeId, boot, mark, refresh, spacePath]);

  const stop = useCallback(async () => {
    if (activeId) await api.cancelTurn(spacePath, activeId);
  }, [activeId, spacePath]);

  const compact = useCallback(async (
    model: ModelRef,
    thinking: ThinkingLevel,
    serviceTier?: Parameters<typeof api.compactConversation>[4],
    options?: { instruction?: string },
  ) => {
    if (!activeId) return;
    mark(activeId, true);
    try {
      await api.compactConversation(spacePath, activeId, model, thinking, serviceTier, options?.instruction);
    } finally {
      mark(activeId, false);
      await refresh(activeId);
    }
  }, [activeId, mark, refresh, spacePath]);

  const setMode = useCallback(async (mode: AgentMode) => {
    if (!activeId) return;
    const updated = await api.setConversationMode(spacePath, activeId, mode);
    patchActive(activeId, () => updated);
  }, [activeId, patchActive, spacePath]);

  const setModel = useCallback(async (mode: AgentMode, model: ModelRef, thinking: ThinkingLevel) => {
    if (!activeId) return;
    const modeModelSettings = await api.setConversationModelPreference(spacePath, activeId, mode, model, thinking);
    patchActive(activeId, (current) => ({ ...current, model: modelRefWithThinking(model, thinking), modeModelSettings }));
  }, [activeId, patchActive, spacePath]);

  return { boot, error, load, running, subscribeEvents, select, create, rename, remove, send, stop, compact, setMode, setModel };
}

export type SpaceChat = ReturnType<typeof useSpaceChat>;
