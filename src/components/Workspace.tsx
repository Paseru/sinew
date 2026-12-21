import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  startTransition,
} from "react";
import { messages, useT } from "../lib/i18n";
import { flushSync } from "react-dom";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Icon } from "@iconify/react";
import { api } from "../lib/ipc";
import {
  modelRefFromId,
  modelRefWithThinking,
  thinkingFromRef,
} from "../lib/models";
import {
  openCompanionBubble,
  useCompanionStateReport,
  useCompanionTaskIntake,
} from "./companion/companionDesktop";
import type { CompanionPendingForward } from "./companion/companionContract";
import { recordRecent } from "../lib/recents";
import { Splitter } from "./Splitter";
import { FileTree, type FileTreeHandle } from "./FileTree";
import { ConversationList } from "./ConversationList";
import { GitPanel, GitMark } from "./GitPanel";
import { EditorPane } from "./EditorPane";
import { SettingsPane } from "./SettingsPane";
import { UsageBubble } from "./UsageBubble";
import { AccountButton } from "./AccountButton";
import { PartyBanner, PartyCenterView, PartyInviteToast, PartyPipCard } from "./PartyPanel";
import {
  MAX_PARTY_MEMBERS,
  MAX_PARTY_MESSAGE_CHARS,
  buildAgentActionPrompt,
  computePresenceStatus,
  parsePartyCommand,
  shouldEmitReadReceipt,
  type PartyFriend,
  type PartyInvite,
  type PartyMessageKind,
  type PartyMessageView,
  type PartyPresenceStatus,
  type PartyStateView,
} from "../lib/party";
import type { AccountStatus } from "../types";
import { TicketsBoard } from "./TicketsBoard";
import { TerminalPanel } from "./TerminalPanel";
import { ProblemsPanel } from "./ProblemsPanel";
import { useDiagnostics, type Problem } from "../lib/diagnostics";
import { SearchPane } from "./SearchPane";
import { ChatPane, type ExternalDropFeed } from "./chat/ChatPane";
import { RlmBanner } from "./chat/RlmBanner";
import { FactoryRuns } from "./chat/FactoryRuns";
import { handleFactoryText, publishFactoryRun } from "../lib/factory";
import {
  ChatSurfaceTabs,
  RlmEmptyState,
  autoComputePrompt,
  autoComputeSourceOf,
  lastAssistantText,
  queueComposerText,
  rememberAutoComputeSource,
  LEARN_PROMPT,
  RlmLearnActions,
  autoComputeTranscript,
  surfaceOf,
  type ChatSurface,
} from "./chat/ChatSurface";
import { ClaakeCodeMark } from "./ClaakeCodeMark";
import { useTheme } from "../lib/theme";
import { UpdateBadge } from "./UpdateBadge";
import { WindowControls, isWindowsPlatform } from "./WindowControls";
import type {
  ActiveTurnSummary,
  ActiveTurnsChangedPayload,
  AgentEvent,
  AgentMode,
  ConversationEventPayload,
  ConversationEventBatchPayload,
  ConversationSummary,
  EditorRevealTarget,
  EditorTab,
  FileChange,
  MessageVisibility,
  PlanArtifact,
  PlanControl,
  SavedConversation,
  ServiceTier,
  TerminalCommandRequestEventDetail,
  ThinkingLevel,
  WorkspaceBootstrap,
  WorkspaceEntry,
  WorkspaceFileChangedPayload,
} from "../types";

type Props = {
  bootstrap: WorkspaceBootstrap;
  onSwitchWorkspace: () => void;
  onBootstrapReplace: (b: WorkspaceBootstrap) => void;
};

const INITIAL_LEFT = 280;
const INITIAL_RIGHT = 420;
const MIN_COL = 220;
const MAX_COL_RATIO = 0.6;
const INITIAL_SPLIT_TOP = 0.55;
const INITIAL_TERMINAL_HEIGHT = 240;
const MIN_TERMINAL_HEIGHT = 140;
const MAX_TERMINAL_RATIO = 0.92;
const APP_ZOOM_MIN = 1;
const APP_ZOOM_MAX = 2;
const APP_ZOOM_STEP = 0.1;
const TERMINAL_OPEN_EVENT = "terminal-open-requested";
const CLOSE_ACTIVE_TAB_EVENT = "editor-close-active-tab-requested";
const SEND_BUSY_RETRY_DELAYS_MS = [160, 320, 640, 1000, 1400];
const AUTOSAVE_DELAY_MS = 1000;
const COMPACTION_CONTINUATION_PROMPT =
  "Continue from the compacted context. Do not repeat completed work. Pick up exactly where you left off and proceed with the next useful step.";
const GOAL_COMPACTION_CONTINUATION_PROMPT =
  "Continue working toward the active goal from the compacted context. Do not repeat completed work. If the goal is now truly complete, audit it and call update_goal with status complete.";
const IS_WINDOWS = isWindowsPlatform();

export function Workspace({
  bootstrap,
  onSwitchWorkspace,
  onBootstrapReplace,
}: Props) {
  const t = useT();
  const workspacePath = bootstrap.workspace.path;
  const { theme, toggleTheme } = useTheme();

  const [conversations, setConversations] = useState<ConversationSummary[]>(
    bootstrap.conversations,
  );
  const [activeConv, setActiveConv] = useState<SavedConversation>(
    bootstrap.activeConversation,
  );
  const [, setGlobalModeModelSettings] = useState(
    bootstrap.modeModelSettings,
  );
  const [streamingConversationIds, setStreamingConversationIds] = useState<
    Set<string>
  >(() => new Set());
  const [streamingModelsByConversation, setStreamingModelsByConversation] =
    useState<Map<string, SavedConversation["model"]>>(() => new Map());
  const lastAgentEventSequenceByConversationRef = useRef<Map<string, number>>(
    new Map(),
  );
  const replayActiveTurnEventsRef = useRef<
    (conversationId: string, afterSequence?: number) => Promise<void>
  >(async () => {});
  const activeConvIdRef = useRef(bootstrap.activeConversation.id);
  const workspacePathRef = useRef(workspacePath);
  const navigationSeqRef = useRef(0);
  // Bottom-sidebar tab — "conversations" preserves the existing default.
  // Both panels stay mounted (display:none on the inactive one) so users
  // can flip between them without losing in-progress form input.
  const [bottomTab, setBottomTab] = useState<"conversations" | "git">(
    "conversations",
  );

  useEffect(() => {
    activeConvIdRef.current = activeConv.id;
  }, [activeConv.id]);

  useEffect(() => {
    workspacePathRef.current = workspacePath;
  }, [workspacePath]);

  useEffect(() => {
    navigationSeqRef.current += 1;
    workspacePathRef.current = bootstrap.workspace.path;
    activeConvIdRef.current = bootstrap.activeConversation.id;
    setConversations(bootstrap.conversations);
    setActiveConv(bootstrap.activeConversation);
    setGlobalModeModelSettings(bootstrap.modeModelSettings);
  }, [bootstrap]);

  useEffect(() => {
    navigationSeqRef.current += 1;
    setStreamingConversationIds(new Set());
    setStreamingModelsByConversation(new Map());
    lastAgentEventSequenceByConversationRef.current.clear();
  }, [workspacePath]);

  const markConversationStreaming = useCallback((id: string, active: boolean) => {
    if (!id) return;
    setStreamingConversationIds((prev) => {
      if (prev.has(id) === active) return prev;
      const next = new Set(prev);
      if (active) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
    if (!active) {
      setStreamingModelsByConversation((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
    }
  }, []);

  const markConversationStreamingModel = useCallback(
    (id: string, model: SavedConversation["model"], thinking: ThinkingLevel) => {
      if (!id) return;
      const selected = modelRefWithThinking(model, thinking);
      setStreamingModelsByConversation((prev) => {
        const next = new Map(prev);
        next.set(id, selected);
        return next;
      });
    },
    [],
  );

  const refreshConversationList = useCallback(async () => {
    const workspaceAtRequest = workspacePath;
    try {
      const summaries = await api.listConversations(workspaceAtRequest);
      if (workspacePathRef.current !== workspaceAtRequest) return;
      setConversations(summaries);
    } catch (err) {
      console.error(err);
    }
  }, [workspacePath]);

  const selectConversation = useCallback(
    async (id: string) => {
      if (id === activeConv.id) return;
      const seq = ++navigationSeqRef.current;
      try {
        const loaded = await api.loadConversation(workspacePath, id);
        if (seq !== navigationSeqRef.current) return;
        if (loaded.id !== id || loaded.workspaceId !== workspacePath) return;
        activeConvIdRef.current = loaded.id;
        setActiveConv(loaded);
        const last = lastAgentEventSequenceByConversationRef.current.get(id) ?? 0;
        if (streamingConversationIds.has(id)) {
          void replayActiveTurnEventsRef.current(id, last).catch((err) =>
            console.error(err),
          );
        }
      } catch (err) {
        console.error(err);
      }
    },
    [workspacePath, activeConv.id, streamingConversationIds],
  );

  const createConversation = useCallback(async () => {
    const seq = ++navigationSeqRef.current;
    try {
      const next = await api.createConversation(workspacePath);
      if (seq !== navigationSeqRef.current) return;
      if (next.workspace.path !== workspacePath) return;
      activeConvIdRef.current = next.activeConversation.id;
      setConversations(next.conversations);
      setActiveConv(next.activeConversation);
      setGlobalModeModelSettings(next.modeModelSettings);
    } catch (err) {
      console.error(err);
    }
  }, [workspacePath]);

  // ---------------- Chat / RLM surfaces ----------------
  // Two chats side by side in the header: the agent chat and the RLM chat, each with its own
  // conversation history. The surface follows the active conversation, except right after the
  // user switched tabs (or deleted a conversation), where the surface wins and we pick a
  // conversation of that kind.
  const [surface, setSurface] = useState<ChatSurface>(() =>
    surfaceOf(bootstrap.conversations.find((c) => c.id === bootstrap.activeConversation.id)),
  );
  const keepSurfaceRef = useRef(false);
  const lastIdBySurfaceRef = useRef<Record<ChatSurface, string | null>>({ chat: null, rlm: null });
  const [rlmCreating, setRlmCreating] = useState(false);
  const [rlmError, setRlmError] = useState<string | null>(null);
  // An RLM error belongs to the conversation it happened in.
  useEffect(() => setRlmError(null), [activeConv.id]);

  const createRlmConversation = useCallback(async () => {
    const seq = ++navigationSeqRef.current;
    setRlmCreating(true);
    setRlmError(null);
    try {
      const next = await api.createRlmConversation(workspacePath);
      if (seq !== navigationSeqRef.current) return null;
      if (next.workspace.path !== workspacePath) return null;
      keepSurfaceRef.current = true;
      setSurface("rlm");
      activeConvIdRef.current = next.activeConversation.id;
      setConversations(next.conversations);
      setActiveConv(next.activeConversation);
      setGlobalModeModelSettings(next.modeModelSettings);
      return next;
    } catch (err) {
      console.error(err);
      // Isolation failures (non-git workspace, no commit) must be visible, not silent.
      setRlmError(String(err));
      return null;
    } finally {
      setRlmCreating(false);
    }
  }, [workspacePath]);

  const renameConversation = useCallback(
    async (id: string, title: string) => {
      try {
        const next = await api.renameConversation(workspacePath, id, title);
        setConversations(next);
      } catch (err) {
        console.error(err);
      }
    },
    [workspacePath],
  );

  const refreshConversationAfterMessageStart = useCallback(
    async (workspaceAtRequest: string, conversationId: string) => {
      const [loaded, summaries] = await Promise.all([
        api.loadConversation(workspaceAtRequest, conversationId),
        api.listConversations(workspaceAtRequest),
      ]);
      if (workspacePathRef.current !== workspaceAtRequest) return;

      startTransition(() => {
        if (
          loaded.id === conversationId &&
          loaded.workspaceId === workspaceAtRequest &&
          activeConvIdRef.current === conversationId
        ) {
          setActiveConv((current) =>
            current.id === conversationId ? loaded : current,
          );
        }
        setConversations(summaries);
      });
    },
    [],
  );

  const applyOptimisticConversationTitle = useCallback(
    (conversationId: string, title: string) => {
      const updatedAtMs = Date.now();
      setActiveConv((current) =>
        current.id === conversationId ? { ...current, title } : current,
      );
      setConversations((current) =>
        sortConversationSummaries(
          current.map((conversation) =>
            conversation.id === conversationId
              ? {
                  ...conversation,
                  title,
                  updatedAtMs: Math.max(conversation.updatedAtMs, updatedAtMs),
                }
              : conversation,
          ),
        ),
      );
    },
    [],
  );

  const deleteConversation = useCallback(
    async (id: string) => {
      if (streamingConversationIds.has(id)) return;
      // Deleting from the RLM history keeps the user on the RLM tab.
      keepSurfaceRef.current = true;
      const seq = ++navigationSeqRef.current;
      try {
        const next = await api.deleteConversation(workspacePath, id);
        if (seq !== navigationSeqRef.current) return;
        if (next.workspace.path !== workspacePath) return;
        activeConvIdRef.current = next.activeConversation.id;
        setConversations(next.conversations);
        setActiveConv(next.activeConversation);
        setGlobalModeModelSettings(next.modeModelSettings);
        onBootstrapReplace(next);
      } catch (err) {
        console.error(err);
        if (seq === navigationSeqRef.current) {
          navigationSeqRef.current += 1;
        }
      }
    },
    [workspacePath, onBootstrapReplace, streamingConversationIds],
  );

  // ---------------- Editor tabs ----------------
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabIndex, setActiveTabIndex] = useState<number>(-1);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsActive, setSettingsActive] = useState(false);
  const [ticketsOpen, setTicketsOpen] = useState(false);
  const [ticketsActive, setTicketsActive] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [fileTreeRefreshToken, setFileTreeRefreshToken] = useState(0);
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [pendingRootCreate, setPendingRootCreate] = useState<
    "file" | "directory" | null
  >(null);
  const fileTreeRef = useRef<FileTreeHandle | null>(null);
  const [editorRevealTarget, setEditorRevealTarget] =
    useState<EditorRevealTarget | null>(null);
  const tabsRef = useRef(tabs);
  const appZoomRef = useRef(1);
  const toggleTerminalRef = useRef<() => void>(() => {});
  const fileTreeRefreshTimerRef = useRef<number | null>(null);
  const revealSeqRef = useRef(0);
  tabsRef.current = tabs;

  useEffect(() => {
    if (!pendingRootCreate || fileSearchOpen) return;
    const handle = fileTreeRef.current;
    if (!handle) return;
    handle.startCreateRoot(pendingRootCreate);
    setPendingRootCreate(null);
  }, [pendingRootCreate, fileSearchOpen]);

  const startRootCreate = useCallback(
    (kind: "file" | "directory") => {
      if (fileSearchOpen) {
        setFileSearchOpen(false);
        setPendingRootCreate(kind);
        return;
      }
      const handle = fileTreeRef.current;
      if (handle) {
        handle.startCreateRoot(kind);
      } else {
        setPendingRootCreate(kind);
      }
    },
    [fileSearchOpen],
  );

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const refreshFileTree = useCallback(() => {
    setFileTreeRefreshToken((value) => value + 1);
  }, []);

  const refreshFileTreeSoon = useCallback(() => {
    if (fileTreeRefreshTimerRef.current !== null) return;
    fileTreeRefreshTimerRef.current = window.setTimeout(() => {
      fileTreeRefreshTimerRef.current = null;
      refreshFileTree();
    }, 120);
  }, [refreshFileTree]);

  useEffect(() => {
    return () => {
      if (fileTreeRefreshTimerRef.current !== null) {
        window.clearTimeout(fileTreeRefreshTimerRef.current);
      }
    };
  }, []);

  const refreshOpenTabFromDisk = useCallback(async (relativePath: string) => {
    if (!relativePath) return;
    const workspaceAtRequest = workspacePathRef.current;
    if (
      !tabsRef.current.some((tab) => tab.relativePath === relativePath)
    ) {
      return;
    }

    try {
      const doc = await api.readFile(workspaceAtRequest, relativePath);
      if (workspacePathRef.current !== workspaceAtRequest) return;
      setTabs((prev) => {
        const idx = prev.findIndex((tab) => tab.relativePath === relativePath);
        if (idx < 0) return prev;
        const next = prev.slice();
        const tab = next[idx];
        next[idx] = tab.dirty
          ? { ...tab, doc }
          : {
              ...tab,
              doc,
              buffer: doc.content ?? "",
            };
        return next;
      });
    } catch (err) {
      console.error(err);
      if (workspacePathRef.current !== workspaceAtRequest) return;
      setTabs((prev) =>
        prev.filter(
          (tab) => tab.dirty || tab.relativePath !== relativePath,
        ),
      );
    }
  }, []);

  const refreshChangedFiles = useCallback(
    (changes: FileChange[]) => {
      if (changes.length === 0) return;
      refreshFileTreeSoon();
      const seen = new Set<string>();
      for (const change of changes) {
        if (!change.relativePath || seen.has(change.relativePath)) continue;
        seen.add(change.relativePath);
        void refreshOpenTabFromDisk(change.relativePath);
      }
    },
    [refreshFileTreeSoon, refreshOpenTabFromDisk],
  );

  useEffect(() => {
    let disposed = false;
    void api.watchWorkspace(workspacePath).catch((err) => {
      if (!disposed) {
        console.warn("workspace watcher unavailable", err);
      }
    });
    return () => {
      disposed = true;
      void api.unwatchWorkspace(workspacePath).catch((err) => {
        console.warn("workspace watcher cleanup failed", err);
      });
    };
  }, [workspacePath]);

  useEffect(() => {
    const onFocus = () => refreshFileTree();
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshFileTree();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refreshFileTree]);

  const hasStreamingConversation = streamingConversationIds.size > 0;
  useEffect(() => {
    if (!hasStreamingConversation) return;
    const interval = window.setInterval(refreshFileTreeSoon, 1000);
    return () => window.clearInterval(interval);
  }, [hasStreamingConversation, refreshFileTreeSoon]);

  const openFile = useCallback(
    async (
      entry: WorkspaceEntry,
      reveal?: Omit<EditorRevealTarget, "id" | "relativePath">,
    ) => {
      if (entry.kind !== "file") return;
      const queueReveal = () => {
        if (!reveal) return;
        setEditorRevealTarget({
          ...reveal,
          id: ++revealSeqRef.current,
          relativePath: entry.relativePath,
        });
      };
      const existing = tabs.findIndex(
        (t) => t.relativePath === entry.relativePath,
      );
      if (existing >= 0) {
        setActiveTabIndex(existing);
        setSettingsActive(false);
        setTicketsActive(false);
        setPartyActive(false);
        queueReveal();
        return;
      }
      try {
        const doc = await api.readFile(workspacePath, entry.relativePath);
        const newTab: EditorTab = {
          relativePath: entry.relativePath,
          doc,
          buffer: doc.content ?? "",
          dirty: false,
        };
        setTabs((prev) => {
          const existingIndex = prev.findIndex(
            (t) => t.relativePath === entry.relativePath,
          );
          if (existingIndex >= 0) {
            setActiveTabIndex(existingIndex);
            setSettingsActive(false);
            setTicketsActive(false);
            setPartyActive(false);
            return prev;
          }
          const next = [...prev, newTab];
          setActiveTabIndex(next.length - 1);
          setSettingsActive(false);
          setTicketsActive(false);
          setPartyActive(false);
          return next;
        });
        queueReveal();
      } catch (err) {
        console.error(err);
      }
    },
    [workspacePath, tabs],
  );

  const activateFileTab = useCallback((index: number) => {
    setActiveTabIndex(index);
    setSettingsActive(false);
    setTicketsActive(false);
    setPartyActive(false);
  }, []);

  const openSettings = useCallback((section?: "providers" | "account" | "modelStats" | "usage" | "party") => {
    setTicketsActive(false);
    setPartyActive(false);
    setSettingsOpen(true);
    setSettingsActive(true);
    // Pickup hook for SettingsPane: when the caller wants to land on a
    // specific section (e.g. the composer's "Connect a provider" CTA),
    // fan it out via a window event so the pane can react regardless of
    // whether it just mounted or was already open.
    // Dispatched on the next frame so a pane mounted by this very call is already listening.
    if (section) {
      requestAnimationFrame(() =>
        window.dispatchEvent(
          new CustomEvent("claakecode:open-settings-section", {
            detail: { section },
          }),
        ),
      );
    }
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsOpen(false);
    setSettingsActive(false);
  }, []);

  const openChatFile = useCallback(
    (rawPath: string) => {
      const relativePath = chatPathToRelative(rawPath, workspacePath);
      if (!relativePath) return;
      void openFile({
        name: basename(relativePath),
        relativePath,
        absolutePath: `${workspacePath}/${relativePath}`,
        kind: "file",
        hasChildren: false,
      });
    },
    [openFile, workspacePath],
  );

  // Open an arbitrary absolute path in a *read-only* Monaco tab. Used when
  // the user cmd+clicks a path in the terminal that points outside of the
  // active workspace.
  const openExternalFile = useCallback(
    async (
      absolutePath: string,
      reveal?: { lineNumber: number; columnStart: number; columnEnd: number },
    ) => {
      const queueReveal = () => {
        if (!reveal) return;
        setEditorRevealTarget({
          ...reveal,
          id: ++revealSeqRef.current,
          relativePath: absolutePath,
          query: "",
        });
      };
      const existing = tabsRef.current.findIndex(
        (t) => t.relativePath === absolutePath,
      );
      if (existing >= 0) {
        setActiveTabIndex(existing);
        setSettingsActive(false);
        setTicketsActive(false);
        setPartyActive(false);
        queueReveal();
        return;
      }
      try {
        const doc = await api.readExternalFile(absolutePath);
        const newTab: EditorTab = {
          relativePath: absolutePath,
          doc,
          buffer: doc.content ?? "",
          dirty: false,
          external: true,
        };
        setTabs((prev) => {
          const existingIndex = prev.findIndex(
            (t) => t.relativePath === absolutePath,
          );
          if (existingIndex >= 0) {
            setActiveTabIndex(existingIndex);
            setSettingsActive(false);
            setTicketsActive(false);
            setPartyActive(false);
            return prev;
          }
          const next = [...prev, newTab];
          setActiveTabIndex(next.length - 1);
          setSettingsActive(false);
          setTicketsActive(false);
          setPartyActive(false);
          return next;
        });
        queueReveal();
      } catch (err) {
        console.error("Unable to open external file", absolutePath, err);
      }
    },
    [],
  );

  // Dispatch a raw path picked from the terminal (cmd+click). Resolves
  // the path on the backend and routes to the right editor / file-tree
  // / Finder helper depending on whether it is a file, a directory, in
  // or out of the active workspace.
  const openTerminalPath = useCallback(
    async (rawPath: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      try {
        const resolution = await api.resolveTerminalPath(workspacePath, trimmed);
        if (resolution.kind === "missing") return;

        const buildReveal = () => {
          if (resolution.line == null) return undefined;
          const lineNumber = Math.max(1, resolution.line);
          const columnStart = Math.max(1, resolution.column ?? 1);
          return {
            lineNumber,
            columnStart,
            columnEnd: columnStart + 1,
          };
        };

        if (resolution.kind === "directory") {
          if (!resolution.isOutsideWorkspace && resolution.relativePath != null) {
            void api.revealEntry(workspacePath, resolution.relativePath);
          } else {
            void api.revealAbsolutePath(resolution.absolutePath);
          }
          return;
        }

        // kind === "file"
        if (!resolution.isOutsideWorkspace && resolution.relativePath != null) {
          const reveal = buildReveal();
          await openFile(
            {
              name: basename(resolution.relativePath),
              relativePath: resolution.relativePath,
              absolutePath: resolution.absolutePath,
              kind: "file",
              hasChildren: false,
            },
            reveal ? { ...reveal, query: "" } : undefined,
          );
        } else {
          await openExternalFile(resolution.absolutePath, buildReveal());
        }
      } catch (err) {
        console.error("Unable to resolve terminal path", rawPath, err);
      }
    },
    [openExternalFile, openFile, workspacePath],
  );

  const closeTab = useCallback((index: number) => {
    const tabCount = tabsRef.current.length;
    if (index < 0 || index >= tabCount) return;
    // Closing cancels the pending autosave, so flush unsaved edits now.
    const closing = tabsRef.current[index];
    if (closing.dirty && !closing.external) {
      void api
        .writeFile(workspacePathRef.current, closing.relativePath, closing.buffer)
        .catch((err) => console.error(err));
    }

    setTabs((prev) => {
      if (index < 0 || index >= prev.length) return prev;
      const next = prev.slice();
      next.splice(index, 1);
      return next;
    });
    setActiveTabIndex((active) => {
      const nextLength = tabCount - 1;
      if (nextLength <= 0) return -1;
      if (active === index) return Math.min(index, nextLength - 1);
      if (active > index) return active - 1;
      return Math.min(active, nextLength - 1);
    });
  }, []);

  const openTickets = useCallback(() => {
    setTicketsOpen(true);
    setTicketsActive(true);
    setSettingsActive(false);
    setPartyActive(false);
  }, []);

  const closeTickets = useCallback(() => {
    setTicketsOpen(false);
    setTicketsActive(false);
  }, []);

  const closeActiveEditorTab = useCallback(() => {
    if (ticketsActive) {
      closeTickets();
      return;
    }
    if (settingsActive) {
      closeSettings();
      return;
    }
    if (activeTabIndex >= 0) closeTab(activeTabIndex);
  }, [activeTabIndex, closeSettings, closeTab, closeTickets, settingsActive, ticketsActive]);

  const handleTreeEntryRenamed = useCallback(
    (oldRelativePath: string, entry: WorkspaceEntry) => {
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.external) return tab;
          const nextPath = replaceTreePath(
            tab.relativePath,
            oldRelativePath,
            entry,
          );
          if (!nextPath) return tab;
          return retargetTab(tab, nextPath, workspacePath, entry);
        }),
      );
    },
    [workspacePath],
  );

  const handleTreeEntryDeleted = useCallback((entry: WorkspaceEntry) => {
    setTabs((prev) =>
      prev.filter(
        (tab) =>
          tab.external || tab.dirty || !entryContainsPath(entry, tab.relativePath),
      ),
    );
  }, []);

  const handleTreeEntriesMoved = useCallback(
    (moves: { from: WorkspaceEntry; to: WorkspaceEntry }[]) => {
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.external) return tab;
          for (const move of moves) {
            const nextPath = replaceTreePath(
              tab.relativePath,
              move.from.relativePath,
              move.to,
            );
            if (nextPath) {
              return retargetTab(tab, nextPath, workspacePath, move.to);
            }
          }
          return tab;
        }),
      );
    },
    [workspacePath],
  );

  useEffect(() => {
    if (activeTabIndex >= tabs.length) {
      setActiveTabIndex(tabs.length - 1);
    }
  }, [tabs.length, activeTabIndex]);

  const updateBuffer = useCallback((index: number, value: string) => {
    setTabs((prev) => {
      const next = prev.slice();
      const tab = next[index];
      if (!tab) return prev;
      // External (read-only) tabs are never dirty and should never have
      // their buffer mutated by Monaco onChange events.
      if (tab.external) return prev;
      next[index] = {
        ...tab,
        buffer: value,
        dirty: value !== (tab.doc.content ?? ""),
      };
      return next;
    });
  }, []);

  const saveTab = useCallback(
    async (index: number) => {
      const tab = tabs[index];
      if (!tab || !tab.dirty || tab.external) return;
      try {
        const updated = await api.writeFile(
          workspacePath,
          tab.relativePath,
          tab.buffer,
        );
        // Match by path and keep the live buffer: the user may have typed or
        // closed tabs while the write was in flight.
        setTabs((prev) =>
          prev.map((current) =>
            current.relativePath === tab.relativePath
              ? {
                  ...current,
                  doc: updated,
                  dirty: current.buffer !== (updated.content ?? current.buffer),
                }
              : current,
          ),
        );
      } catch (err) {
        console.error(err);
      }
    },
    [workspacePath, tabs],
  );

  // Autosave: write dirty tabs once typing pauses. Every keystroke changes
  // `tabs`, which restarts the delay.
  useEffect(() => {
    if (!tabs.some((tab) => tab.dirty && !tab.external)) return;
    const timer = window.setTimeout(() => {
      tabs.forEach((tab, index) => {
        if (tab.dirty && !tab.external) void saveTab(index);
      });
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [tabs, saveTab]);

  const applyAppZoom = useCallback((nextZoom: number) => {
    const zoom = Math.max(
      APP_ZOOM_MIN,
      Math.min(APP_ZOOM_MAX, Math.round(nextZoom * 100) / 100),
    );
    appZoomRef.current = zoom;
    void getCurrentWebview()
      .setZoom(zoom)
      .catch((err) => console.warn("Unable to set app zoom", err));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const hasPrimaryModifier = event.metaKey || event.ctrlKey;

      if (
        IS_WINDOWS &&
        hasPrimaryModifier &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "w"
      ) {
        event.preventDefault();
        closeActiveEditorTab();
        return;
      }
      if (
        hasPrimaryModifier &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "j"
      ) {
        event.preventDefault();
        toggleTerminalRef.current();
        return;
      }
      if (hasPrimaryModifier && !event.altKey) {
        if (
          event.key === "+" ||
          event.key === "=" ||
          event.code === "NumpadAdd"
        ) {
          event.preventDefault();
          applyAppZoom(appZoomRef.current + APP_ZOOM_STEP);
          return;
        }
        if (
          event.key === "-" ||
          event.code === "Minus" ||
          event.code === "NumpadSubtract"
        ) {
          event.preventDefault();
          applyAppZoom(appZoomRef.current - APP_ZOOM_STEP);
          return;
        }
        if (
          event.key === "0" ||
          event.code === "Digit0" ||
          event.code === "Numpad0"
        ) {
          event.preventDefault();
          applyAppZoom(1);
          return;
        }
      }
      if (hasPrimaryModifier && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (settingsActive) return;
        if (activeTabIndex >= 0) void saveTab(activeTabIndex);
        return;
      }
      if (
        hasPrimaryModifier &&
        event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        setFileSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeTabIndex, applyAppZoom, closeActiveEditorTab, saveTab, settingsActive]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;

    void listen(CLOSE_ACTIVE_TAB_EVENT, () => {
      closeActiveEditorTab();
    }).then((nextUnlisten) => {
      if (disposed) {
        nextUnlisten();
      } else {
        unlisten = nextUnlisten;
      }
    });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [closeActiveEditorTab]);

  // ---------------- Event subscriptions ----------------

  const agentSubsRef = useRef<
    Set<(conversationId: string, event: AgentEvent, sequence?: number) => void>
  >(new Set());

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    let unlistenBatch: UnlistenFn | null = null;
    const dispatch = (payload: ConversationEventPayload) => {
          if (
            payload.workspaceId &&
            payload.workspaceId !== workspacePathRef.current
          ) {
            return;
          }
          if (typeof payload.sequence === "number") {
            const last =
              lastAgentEventSequenceByConversationRef.current.get(
                payload.conversationId,
              ) ?? 0;
            // The backend's per-turn sequence resets to 1 when a new turn
            // registers. A strictly *lower* sequence than what we cached
            // therefore means a brand-new turn started for this
            // conversation — accept the event and forget the stale "last"
            // from the previous turn. Equal sequences are real duplicates
            // (typically a replay/live overlap) and stay filtered.
            if (payload.sequence === last && last !== 0) return;
            lastAgentEventSequenceByConversationRef.current.set(
              payload.conversationId,
              payload.sequence,
            );
          }
          for (const handler of agentSubsRef.current) {
            handler(payload.conversationId, payload.event, payload.sequence);
          }
    };
    (async () => {
      const u = await listen<ConversationEventPayload>("agent-event", (event) =>
        dispatch(event.payload),
      );
      // Lots ordonnés émis par le backend (event_pump.rs) : un seul message IPC
      // pour plusieurs événements, rejoués un par un dans l'ordre d'arrivée.
      const ub = await listen<ConversationEventBatchPayload>(
        "agent-event-batch",
        (event) => {
          const { workspaceId, conversationId, events } = event.payload;
          for (const item of events) {
            dispatch({
              workspaceId,
              conversationId,
              sequence: item.sequence,
              event: item.event,
            });
          }
        },
      );
      if (cancelled) {
        u();
        ub();
      } else {
        unlisten = u;
        unlistenBatch = ub;
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
      if (unlistenBatch) unlistenBatch();
    };
  }, []);

  // Phone-driven changes (Sinew Remote): the backend emits
  // "conversations-changed" whenever a paired device creates or deletes a
  // conversation in this workspace. Mirror it here live so the desktop
  // never needs a workspace reopen to catch up.
  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    (async () => {
      const u = await listen<{ workspaceId: string }>(
        "conversations-changed",
        (event) => {
          if (event.payload.workspaceId !== workspacePathRef.current) return;
          void (async () => {
            try {
              const workspaceAtRequest = workspacePathRef.current;
              const summaries =
                await api.listConversations(workspaceAtRequest);
              if (workspacePathRef.current !== workspaceAtRequest) return;
              setConversations(summaries);
              const activeId = activeConvIdRef.current;
              if (summaries.some((summary) => summary.id === activeId)) {
                return;
              }
              // The conversation we were viewing was deleted remotely.
              if (summaries.length > 0) {
                await selectConversation(summaries[0].id);
              } else {
                await createConversation();
              }
            } catch (err) {
              console.error(err);
            }
          })();
        },
      );
      if (cancelled) {
        u();
      } else {
        unlisten = u;
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [selectConversation, createConversation]);

  const subscribeEvents = useCallback(
    (
      handler: (
        conversationId: string,
        event: AgentEvent,
        sequence?: number,
      ) => void,
    ) => {
      agentSubsRef.current.add(handler);
      return () => {
        agentSubsRef.current.delete(handler);
      };
    },
    [],
  );

  const replayActiveTurnEvents = useCallback(
    async (conversationId: string, afterSequence = 0) => {
      const workspaceAtRequest = workspacePathRef.current;
      let replay = await api.replayActiveTurnEvents(
        workspaceAtRequest,
        conversationId,
        afterSequence,
      );
      if (workspacePathRef.current !== workspaceAtRequest) return;
      if (!replay.active) {
        markConversationStreaming(conversationId, false);
        return;
      }
      // The backend resets per-turn sequences to 1 on each register_active_turn.
      // If the server's latest sequence is *below* our cached afterSequence, the
      // turn we knew about has ended and a fresh one started — our cached
      // "last" would otherwise filter out every event of the new turn. Drop it
      // and refetch the active turn's buffer from scratch.
      if (replay.latestSequence < afterSequence) {
        lastAgentEventSequenceByConversationRef.current.delete(conversationId);
        replay = await api.replayActiveTurnEvents(
          workspaceAtRequest,
          conversationId,
          0,
        );
        if (workspacePathRef.current !== workspaceAtRequest) return;
        if (!replay.active) {
          markConversationStreaming(conversationId, false);
          return;
        }
      }
      markConversationStreaming(conversationId, true);
      const sortedEvents = [...replay.events].sort(
        (a, b) => a.sequence - b.sequence,
      );
      for (const entry of sortedEvents) {
        const last =
          lastAgentEventSequenceByConversationRef.current.get(conversationId) ?? 0;
        // Same logic as the live `agent-event` handler: only filter true
        // duplicates. A strictly *lower* sequence is impossible inside a
        // single replay batch (events are sorted), but be defensive in case
        // the backend ever interleaves turns.
        if (entry.sequence === last && last !== 0) continue;
        lastAgentEventSequenceByConversationRef.current.set(
          conversationId,
          entry.sequence,
        );
        for (const handler of agentSubsRef.current) {
          handler(conversationId, entry.event, entry.sequence);
        }
      }
    },
    [markConversationStreaming],
  );

  useEffect(() => {
    replayActiveTurnEventsRef.current = replayActiveTurnEvents;
  }, [replayActiveTurnEvents]);

  const syncActiveTurns = useCallback(
    (activeTurns: ActiveTurnSummary[]) => {
      const workspaceTurns = activeTurns.filter(
        (turn) => turn.workspaceId === workspacePathRef.current,
      );
      const activeIds = new Set(workspaceTurns.map((turn) => turn.conversationId));
      setStreamingConversationIds((prev) => {
        let changed = false;
        for (const id of prev) {
          if (!activeIds.has(id)) {
            changed = true;
            break;
          }
        }
        if (!changed) {
          for (const id of activeIds) {
            if (!prev.has(id)) {
              changed = true;
              break;
            }
          }
        }
        return changed ? activeIds : prev;
      });
      setStreamingModelsByConversation((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const id of Array.from(next.keys())) {
          if (!activeIds.has(id)) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      for (const turn of workspaceTurns) {
        let last =
          lastAgentEventSequenceByConversationRef.current.get(turn.conversationId) ?? 0;
        // A freshly-registered turn always starts at latestSequence = 0
        // (next_sequence = 1 on the backend). If our cached "last" from a
        // prior turn is higher, the per-turn counter has rolled over and
        // the cached value would otherwise filter out every live event of
        // the new turn. Drop it so the upcoming sequence=1 event is
        // accepted.
        if (turn.latestSequence < last) {
          lastAgentEventSequenceByConversationRef.current.delete(
            turn.conversationId,
          );
          last = 0;
        }
        if (turn.latestSequence > last) {
          void replayActiveTurnEvents(turn.conversationId, last).catch((err) => {
            console.error(err);
          });
        }
      }
    },
    [replayActiveTurnEvents],
  );

  useEffect(() => {
    const handler = async (conversationId: string, event: AgentEvent) => {
      const fileChanges = fileChangesFromAgentEvent(event);
      if (fileChanges.length > 0) {
        refreshChangedFiles(fileChanges);
      }

      if (event.type === "turn_started") {
        markConversationStreaming(conversationId, true);
        return;
      }
      if (event.type !== "turn_finished") {
        return;
      }
      markConversationStreaming(conversationId, false);
      const workspaceAtRequest = workspacePathRef.current;
      const shouldLoadActive = conversationId === activeConvIdRef.current;
      try {
        const summariesPromise = api.listConversations(workspaceAtRequest);
        const loadedPromise =
          shouldLoadActive
            ? api.loadConversation(workspaceAtRequest, conversationId)
            : Promise.resolve(null);
        const [loaded, summaries] = await Promise.all([
          loadedPromise,
          summariesPromise,
        ]);
        startTransition(() => {
          if (workspacePathRef.current !== workspaceAtRequest) return;
          if (
            loaded &&
            loaded.id === conversationId &&
            loaded.workspaceId === workspaceAtRequest &&
            activeConvIdRef.current === conversationId
          ) {
            setActiveConv(loaded);
          }
          setConversations(summaries);
        });
      } catch (err) {
        console.error(err);
      }
    };
    agentSubsRef.current.add(handler);
    return () => {
      agentSubsRef.current.delete(handler);
    };
  }, [markConversationStreaming, refreshChangedFiles]);

  useEffect(() => {
    let cancelled = false;
    void api
      .listActiveTurns()
      .then((activeTurns) => {
        if (!cancelled) syncActiveTurns(activeTurns);
      })
      .catch((err) => {
        if (!cancelled) console.error(err);
      });
    return () => {
      cancelled = true;
    };
  }, [syncActiveTurns, workspacePath]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    (async () => {
      const u = await listen<ActiveTurnsChangedPayload>(
        "active-turns-changed",
        (event) => {
          syncActiveTurns(event.payload.activeTurns);
        },
      );
      if (cancelled) {
        u();
      } else {
        unlisten = u;
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [syncActiveTurns]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    (async () => {
      const u = await listen<WorkspaceFileChangedPayload>(
        "workspace-file-changed",
        async (event) => {
          const payload = event.payload;
          if (payload.workspacePath !== workspacePath) return;
          refreshFileTreeSoon();
          if (!payload.relativePath) return;
          void refreshOpenTabFromDisk(payload.relativePath);
        },
      );
      if (cancelled) {
        u();
      } else {
        unlisten = u;
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [refreshFileTreeSoon, refreshOpenTabFromDisk, workspacePath]);

  const externalDropFeed = useMemo<ExternalDropFeed>(
    () => ({
      subscribe(handler) {
        dropSubsRef.current.add(handler);
        return () => {
          dropSubsRef.current.delete(handler);
        };
      },
      subscribeDrag(handler) {
        dragSubsRef.current.add(handler);
        return () => {
          dragSubsRef.current.delete(handler);
        };
      },
    }),
    [],
  );
  const dropSubsRef = useRef<
    Set<
      (attachments: { path: string; name: string; origin: "finder" }[]) => void
    >
  >(new Set());
  const dragSubsRef = useRef<Set<(active: boolean) => void>>(new Set());
  const chatDropZoneRef = useRef<HTMLDivElement | null>(null);
  const fileTreeDropZoneRef = useRef<HTMLDivElement | null>(null);
  const [fileTreeDropState, setFileTreeDropState] = useState<{
    active: boolean;
    targetRelative: string | null;
  }>({ active: false, targetRelative: null });
  const [importError, setImportError] = useState<string | null>(null);

  const findFolderTargetAt = useCallback(
    (x: number, y: number): string | null => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const row = (el as Element).closest?.(
        ".tree-row[data-kind='directory']",
      ) as HTMLElement | null;
      if (!row) return null;
      return row.dataset.dropPath ?? null;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    (async () => {
      try {
        const u = await getCurrentWebview().onDragDropEvent(async (event) => {
          const type = event.payload.type;
          const position =
            "position" in event.payload ? event.payload.position : null;
          const chatRect = chatDropZoneRef.current?.getBoundingClientRect();
          const sidebarRect =
            fileTreeDropZoneRef.current?.getBoundingClientRect();
          const overChat = (() => {
            if (!chatRect || !position) return false;
            return (
              position.x >= chatRect.left &&
              position.x <= chatRect.right &&
              position.y >= chatRect.top &&
              position.y <= chatRect.bottom
            );
          })();
          const overSidebar = (() => {
            if (overChat) return false;
            if (!sidebarRect || !position) return false;
            return (
              position.x >= sidebarRect.left &&
              position.x <= sidebarRect.right &&
              position.y >= sidebarRect.top &&
              position.y <= sidebarRect.bottom
            );
          })();

          if (type === "enter" || type === "over") {
            for (const handler of dragSubsRef.current) handler(overChat);
            if (overSidebar && position) {
              const target = findFolderTargetAt(position.x, position.y);
              setFileTreeDropState({ active: true, targetRelative: target });
            } else {
              setFileTreeDropState((prev) =>
                prev.active ? { active: false, targetRelative: null } : prev,
              );
            }
            return;
          }
          if (type === "leave") {
            for (const handler of dragSubsRef.current) handler(false);
            setFileTreeDropState({ active: false, targetRelative: null });
            return;
          }
          if (type === "drop") {
            for (const handler of dragSubsRef.current) handler(false);
            setFileTreeDropState({ active: false, targetRelative: null });
            const paths = event.payload.paths ?? [];
            if (!paths.length) return;
            if (overChat) {
              const attachments = paths.map((path) => ({
                path,
                name: basename(path),
                origin: "finder" as const,
              }));
              for (const handler of dropSubsRef.current) handler(attachments);
              return;
            }
            if (overSidebar && position) {
              const target = findFolderTargetAt(position.x, position.y);
              try {
                setImportError(null);
                await api.importPaths(workspacePath, paths, target ?? undefined);
                refreshFileTree();
              } catch (err) {
                console.error(err);
                setImportError(String(err));
              }
            }
          }
        });
        if (cancelled) {
          u();
        } else {
          unlisten = u;
        }
      } catch (err) {
        console.warn("webview drag-drop unavailable", err);
      }
    })();
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [workspacePath, findFolderTargetAt, refreshFileTree]);

  const [partyOpen, setPartyOpen] = useState(false);
  const [partyActive, setPartyActive] = useState(false);
  const [partyChatTabVisible, setPartyChatTabVisible] = useState(false);
  const [partyPipDismissed, setPartyPipDismissed] = useState(false);
  const [partySeenCount, setPartySeenCount] = useState(0);
  const [partyPresence, setPartyPresence] = useState<PartyPresenceStatus>("online");
  const partyLastActivityRef = useRef<number>(Date.now());
  const [partyState, setPartyState] = useState<PartyStateView | null>(null);
  const [partyFriends, setPartyFriends] = useState<PartyFriend[]>([]);
  const [partyInvites, setPartyInvites] = useState<PartyInvite[]>([]);
  const [partyInviteToast, setPartyInviteToast] = useState<PartyInvite | null>(null);
  const [partyError, setPartyError] = useState<string | null>(null);

  const openPartyCenter = useCallback(() => {
    setPartyOpen(true);
    setPartyActive(true);
    setPartyPipDismissed(false);
    setSettingsActive(false);
    setTicketsActive(false);
  }, []);

  const dockPartyAside = useCallback(() => {
    setPartyActive(false);
    setPartyPipDismissed(false);
  }, []);

  const closePartyCenter = useCallback(() => {
    setPartyActive(false);
    if (!partyState?.active) {
      setPartyOpen(false);
    } else {
      setPartyPipDismissed(false);
    }
  }, [partyState?.active]);

  useEffect(() => {
    const onOpenParty = () => openPartyCenter();
    window.addEventListener("claakecode:open-party", onOpenParty);
    return () => window.removeEventListener("claakecode:open-party", onOpenParty);
  }, [openPartyCenter]);

  useEffect(() => {
    if (partyActive && partyState) {
      setPartySeenCount(partyState.messages.length);
    }
  }, [partyActive, partyState]);

  const partyChatVisible = partyActive && partyChatTabVisible;

  // Track real mouse/keyboard activity & screen visibility to mark AFK and gate read receipts.
  useEffect(() => {
    if (!partyState?.active) return;
    const syncPresence = (activeEvent = false) => {
      const nowMs = Date.now();
      if (activeEvent) partyLastActivityRef.current = nowMs;
      const visible = document.visibilityState === "visible" && document.hasFocus();
      const next = computePresenceStatus(partyLastActivityRef.current, nowMs, visible);
      setPartyPresence((prev) => {
        if (prev !== next) {
          void api.partyUpdatePresence(workspacePath, next, partyChatVisible && visible).then(setPartyState).catch(() => {});
        }
        return next;
      });
    };
    const onMove = () => syncPresence(true);
    const onVis = () => syncPresence(false);
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("keydown", onMove, { passive: true });
    window.addEventListener("pointerdown", onMove, { passive: true });
    window.addEventListener("focus", onVis);
    window.addEventListener("blur", onVis);
    document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(() => syncPresence(false), 30_000);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("keydown", onMove);
      window.removeEventListener("pointerdown", onMove);
      window.removeEventListener("focus", onVis);
      window.removeEventListener("blur", onVis);
      document.removeEventListener("visibilitychange", onVis);
      window.clearInterval(timer);
    };
  }, [partyState?.active, partyChatVisible, workspacePath]);

  // Strict read receipts: only mark messages seen when the central Party view is open, window is visible, and dev is not AFK.
  useEffect(() => {
    if (!partyState?.active) return;
    const pageVisible = document.visibilityState === "visible" && document.hasFocus();
    if (!shouldEmitReadReceipt(partyChatVisible, pageVisible, partyPresence)) return;
    const latest = partyState.messages[partyState.messages.length - 1];
    if (!latest) return;
    void api.partyMarkSeen(workspacePath, latest.id, true).then(setPartyState).catch(() => {});
  }, [partyState?.active, partyState?.messages.length, partyChatVisible, partyPresence, workspacePath]);

  useEffect(() => {
    let cancelled = false;
    void api.partyGetState(workspacePath).then((st) => {
      if (!cancelled) setPartyState(st);
    }).catch(() => {});
    const refetchFriends = () => {
      void api.partyListFriends().then((list) => {
        if (!cancelled) setPartyFriends(list);
      }).catch(() => {});
    };
    refetchFriends();
    void api.partyListInvites().then((list) => {
      if (!cancelled) setPartyInvites(list);
    }).catch(() => {});
    const unlisteners: UnlistenFn[] = [];
    const subscribe = <T,>(name: string, handler: (payload: T) => void) => {
      void listen<T>(name, (event) => {
        if (!cancelled) handler(event.payload);
      }).then((fn) => {
        if (cancelled) fn();
        else unlisteners.push(fn);
      });
    };
    subscribe<{ workspace?: string; state?: PartyStateView }>("party-updated", (payload) => {
      if (payload?.state) setPartyState(payload.state);
    });
    subscribe<{ invites?: PartyInvite[] }>("party-invites", (payload) => {
      setPartyInvites(payload?.invites ?? []);
    });
    subscribe<PartyInvite>("party-invite-received", setPartyInviteToast);
    subscribe<unknown>("party-friends-changed", refetchFriends);
    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [workspacePath]);

  const currentPartyHarness =
    surfaceOf(conversations.find((c) => c.id === activeConv.id)) === "rlm" ? "rlm" : "classic";

  const handlePartyCreate = useCallback(
    async (slug: string) => {
      try {
        setPartyError(null);
        const created = await api.partyCreate(workspacePath, slug, currentPartyHarness);
        setPartyState(created);
        // Launching a Party automatically starts a fresh agent chat on the active harness (Classic or RLM).
        if (currentPartyHarness === "rlm") {
          void createRlmConversation();
        } else {
          void createConversation();
        }
      } catch (err) {
        setPartyError(String(err));
      }
    },
    [workspacePath, currentPartyHarness, createConversation, createRlmConversation],
  );

  const handlePartyAddFriend = useCallback(async (login: string) => {
    try {
      setPartyError(null);
      setPartyFriends(await api.partyAddFriend(login));
    } catch (err) {
      setPartyError(String(err));
    }
  }, []);

  const handlePartyInvite = useCallback(
    async (login: string) => {
      try {
        setPartyError(null);
        setPartyState(await api.partyInvite(workspacePath, login));
      } catch (err) {
        setPartyError(String(err));
      }
    },
    [workspacePath],
  );

  const handlePartyAcceptFriend = useCallback(async (friendId: string) => {
    try {
      setPartyError(null);
      setPartyFriends(await api.partyAcceptFriend(friendId));
    } catch (err) {
      setPartyError(String(err));
    }
  }, []);

  const handlePartyRespondInvite = useCallback(
    async (inviteId: string, accept: boolean) => {
      try {
        setPartyError(null);
        const next = await api.partyRespondInvite(workspacePath, inviteId, accept, currentPartyHarness);
        setPartyState(next);
        setPartyInvites((prev) => prev.filter((i) => i.id !== inviteId));
        setPartyInviteToast((prev) => (prev?.id === inviteId ? null : prev));
        if (accept && next.active) {
          if (currentPartyHarness === "rlm") {
            void createRlmConversation();
          } else {
            void createConversation();
          }
        }
      } catch (err) {
        setPartyError(String(err));
      }
    },
    [workspacePath, currentPartyHarness, createConversation, createRlmConversation],
  );

  const handlePartyPost = useCallback(
    async (kind: PartyMessageKind, body: string, claimedFiles: string[], fromAgentDraft: boolean) => {
      try {
        setPartyError(null);
        setPartyState(
          await api.partyPostMessage(
            workspacePath,
            kind,
            body,
            claimedFiles,
            fromAgentDraft ? "agent_draft_approved" : "human",
          ),
        );
      } catch (err) {
        setPartyError(String(err));
      }
    },
    [workspacePath],
  );

  const handlePartyLeave = useCallback(async () => {
    try {
      setPartyError(null);
      setPartyState(await api.partyLeave(workspacePath));
    } catch (err) {
      setPartyError(String(err));
    }
  }, [workspacePath]);

  const handlePartyToggleShare = useCallback(
    async (enabled: boolean) => {
      if (!partyState) return;
      try {
        setPartyError(null);
        setPartyState(
          await api.partySetPolicy(
            workspacePath,
            enabled,
            partyState.publishMode,
            partyState.maxAutoReplies,
          ),
        );
      } catch (err) {
        setPartyError(String(err));
      }
    },
    [workspacePath, partyState],
  );

  const handlePartyWorktree = useCallback(async () => {
    try {
      setPartyError(null);
      setPartyState(await api.partyCreateWorktree(workspacePath));
    } catch (err) {
      setPartyError(String(err));
    }
  }, [workspacePath]);

  // /party (Classic + RLM) and /factory (RLM) commands never reach the model.
  const interceptFactoryCommand = useCallback(
    async (text: string): Promise<boolean> => {
      const partyCmd = parsePartyCommand(text);
      if (partyCmd) {
        if (partyCmd.kind === "open") {
          openPartyCenter();
        } else if (partyCmd.kind === "create") {
          await handlePartyCreate(partyCmd.slug);
          openPartyCenter();
        } else if (partyCmd.kind === "invite") {
          await handlePartyInvite(partyCmd.login);
          openPartyCenter();
        } else if (partyCmd.kind === "send") {
          await handlePartyPost(partyCmd.messageKind, partyCmd.body, [], false);
        } else if (partyCmd.kind === "leave") {
          await handlePartyLeave();
        } else if (partyCmd.kind === "invalid") {
          setPartyError(partyCmd.reason);
          openPartyCenter();
        }
        return true;
      }
      if (conversations.find((c) => c.id === activeConv.id)?.harness !== "rlm") return false;
      const factory = await handleFactoryText(text, workspacePath, api.factoryStart);
      if (!factory.handled) return false;
      if (factory.run) {
        publishFactoryRun(factory.run);
        setRlmError(null);
      } else if (factory.error === "empty") {
        setRlmError(messages().chat.factory.emptyIntent(factory.mode ?? "feature"));
      } else {
        setRlmError(factory.error ?? null);
      }
      return true;
    },
    [
      conversations,
      activeConv.id,
      workspacePath,
      handlePartyCreate,
      handlePartyInvite,
      handlePartyPost,
      handlePartyLeave,
    ],
  );

  const sendMessage = useCallback(
    async (
      text: string,
      attachments: { path: string; name?: string }[],
      model: SavedConversation["model"],
      thinking: ThinkingLevel,
      mode: AgentMode,
      serviceTier?: ServiceTier | null,
      rewriteFromHistoryIndex?: number,
      planControl?: PlanControl,
      messageVisibility?: MessageVisibility,
      revertWorkspaceChanges?: boolean,
      voice?: boolean,
    ) => {
      const conversationId = activeConv.id;
      const workspaceAtRequest = workspacePath;
      if (await interceptFactoryCommand(text)) return;
      const optimisticTitle = titleFromOutgoingUserText(text);
      const shouldUpdateTitleFromUserMessage =
        messageVisibility !== "systemReminder" &&
        Boolean(optimisticTitle) &&
        (rewriteFromHistoryIndex === 0 ||
          (rewriteFromHistoryIndex === undefined && activeConv.history.length === 0));

      if (shouldUpdateTitleFromUserMessage && optimisticTitle) {
        applyOptimisticConversationTitle(conversationId, optimisticTitle);
      }

      markConversationStreamingModel(conversationId, model, thinking);
      markConversationStreaming(conversationId, true);
      try {
        if (
          conversations.find((c) => c.id === conversationId)?.harness === "rlm"
        ) {
          // RLM turns go to the Prime sidecar; the backend refuses other harnesses.
          await api.sendRlmMessage(workspaceAtRequest, conversationId, text, model, thinking, mode, voice);
          return;
        }
        await sendMessageWithBusyRetry(
          workspaceAtRequest,
          conversationId,
          text,
          attachments,
          model,
          thinking,
          mode,
          serviceTier,
          rewriteFromHistoryIndex,
          planControl,
          messageVisibility,
          revertWorkspaceChanges,
          undefined,
          voice,
        );
      } catch (err) {
        markConversationStreaming(conversationId, false);
        void refreshConversationAfterMessageStart(
          workspaceAtRequest,
          conversationId,
        ).catch((refreshErr) => console.error(refreshErr));
        throw err;
      }

      void refreshConversationAfterMessageStart(
        workspaceAtRequest,
        conversationId,
      ).catch((err) => console.error(err));
    },
    [
      workspacePath,
      activeConv.id,
      activeConv.history.length,
      conversations,
      interceptFactoryCommand,
      applyOptimisticConversationTitle,
      markConversationStreaming,
      markConversationStreamingModel,
      refreshConversationAfterMessageStart,
    ],
  );

  // Tâche transmise par le compagnon Claaky (mode code). Une conversation neuve est créée dans ce
  // projet ; le message part une fois qu'elle est active, car sendMessage lit la conversation active.
  const companionSendRef = useRef<{
    conversationId: string;
    text: string;
    attachments: { path: string; name?: string }[];
    model: SavedConversation["model"];
  } | null>(null);
  const forwardCompanionTask = useCallback(
    async (task: CompanionPendingForward) => {
      try {
        let text = task.text;
        const attachments: { path: string; name?: string }[] = [];
        for (const attachment of task.attachments) {
          if (attachment.kind === "text") {
            text = `${text}\n\n[${attachment.name}]\n${attachment.text}`.trim();
          } else {
            const saved = await api.saveClipboardImage(
              workspacePath,
              attachment.name,
              attachment.mime,
              attachment.dataBase64,
            );
            attachments.push({ path: saved.path, name: saved.name });
          }
        }
        const next = await api.createConversation(workspacePath);
        if (next.workspace.path !== workspacePath) return;
        activeConvIdRef.current = next.activeConversation.id;
        setConversations(next.conversations);
        setActiveConv(next.activeConversation);
        setGlobalModeModelSettings(next.modeModelSettings);
        companionSendRef.current = {
          conversationId: next.activeConversation.id,
          text,
          attachments,
          model: task.model ? modelRefFromId(task.model) : next.activeConversation.model,
        };
      } catch (err) {
        console.error("[companion] unable to forward task", err);
      }
    },
    [workspacePath],
  );

  useCompanionTaskIntake(forwardCompanionTask);
  useCompanionStateReport();

  useEffect(() => {
    const pending = companionSendRef.current;
    if (!pending || pending.conversationId !== activeConv.id) return;
    companionSendRef.current = null;
    void sendMessage(pending.text, pending.attachments, pending.model, thinkingFromRef(pending.model), "act");
  }, [activeConv.id, sendMessage]);

  const compactConversation = useCallback(
    async (
      model: SavedConversation["model"],
      thinking: ThinkingLevel,
      serviceTier?: ServiceTier | null,
      options?: { continueAfter?: boolean; instruction?: string },
    ) => {
      const conversationId = activeConv.id;
      const continueAfter = options?.continueAfter ?? true;
      const continuationMode = conversationContinuationMode(activeConv);
      const continuationPrompt =
        continueAfter && continuationMode === "goal"
          ? GOAL_COMPACTION_CONTINUATION_PROMPT
          : COMPACTION_CONTINUATION_PROMPT;
      markConversationStreamingModel(conversationId, model, thinking);
      markConversationStreaming(conversationId, true);
      try {
        await api.compactConversation(
          workspacePath,
          conversationId,
          model,
          thinking,
          serviceTier,
          options?.instruction,
        );

        markConversationStreaming(conversationId, false);

        const [loaded, summaries] = await Promise.all([
          api.loadConversation(workspacePath, conversationId),
          api.listConversations(workspacePath),
        ]);
        if (workspacePathRef.current !== workspacePath) return;

        setConversations(summaries);
        if (activeConvIdRef.current === conversationId) {
          setActiveConv(loaded);
        }

        if (!continueAfter) return;

        await sleep(0);

        markConversationStreamingModel(conversationId, model, thinking);
        markConversationStreaming(conversationId, true);
        await sendMessageWithBusyRetry(
          workspacePath,
          conversationId,
          continuationPrompt,
          [],
          model,
          thinking,
          continuationMode,
          serviceTier,
          undefined,
          undefined,
          "systemReminder",
        );

        const reloaded = await api.loadConversation(workspacePath, conversationId);
        if (
          workspacePathRef.current === workspacePath &&
          activeConvIdRef.current === conversationId
        ) {
          setActiveConv((current) =>
            current.id === conversationId ? reloaded : current,
          );
        }
      } catch (err) {
        markConversationStreaming(conversationId, false);
        throw err;
      }
    },
    [activeConv, markConversationStreaming, markConversationStreamingModel, workspacePath],
  );

  const changeConversationMode = useCallback(
    async (mode: AgentMode) => {
      const conversationId = activeConv.id;
      const updated = await api.setConversationMode(
        workspacePath,
        conversationId,
        mode,
      );
      const summaries = await api.listConversations(workspacePath);
      startTransition(() => {
        setActiveConv((current) =>
          current.id === conversationId ? updated : current,
        );
        setConversations(summaries);
      });
    },
    [activeConv.id, workspacePath],
  );

  const changeConversationModelPreference = useCallback(
    async (
      mode: AgentMode,
      model: SavedConversation["model"],
      thinking: ThinkingLevel,
    ) => {
      const conversationId = activeConv.id;
      const updated = await api.setConversationModelPreference(
        workspacePath,
        conversationId,
        mode,
        model,
        thinking,
      );
      const selected = modelRefWithThinking(model, thinking);
      setGlobalModeModelSettings((current) => ({
        ...current,
        [mode]: selected,
      }));
      startTransition(() => {
        setActiveConv((current) =>
          current.id === conversationId
            ? {
                ...current,
                model: selected,
                modeModelSettings: updated,
              }
            : current,
        );
      });
    },
    [activeConv.id, workspacePath],
  );

  const implementPlanFresh = useCallback(
    async (
      plan: PlanArtifact,
      prompt = "Implement completely this plan. Use the attached markdown plan as the source of truth.",
    ) => {
      const next = await api.createConversation(workspacePath);
      const conversationId = next.activeConversation.id;
      // The new conversation is seeded with the workspace's global default,
      // which represents the most recent model the user picked anywhere. Per
      // the plan, every brand-new conversation must use that seed (not the
      // preference of whatever conversation the user was sitting in when
      // they triggered the action).
      const seedModel = next.activeConversation.modeModelSettings.act;
      const seedThinking = thinkingFromRef(seedModel);
      const title = titleFromPlanImplementation(plan);
      const titledActiveConversation = {
        ...next.activeConversation,
        title,
      };
      const titledConversations = await api.renameConversation(
        workspacePath,
        conversationId,
        title,
      );
      activeConvIdRef.current = conversationId;
      setConversations(titledConversations);
      setActiveConv(titledActiveConversation);
      setGlobalModeModelSettings(next.modeModelSettings);
      onBootstrapReplace({
        ...next,
        conversations: titledConversations,
        activeConversation: titledActiveConversation,
      });
      markConversationStreamingModel(conversationId, seedModel, seedThinking);
      markConversationStreaming(conversationId, true);
      try {
        await sendMessageWithBusyRetry(
          workspacePath,
          conversationId,
          prompt,
          [
            {
              path: plan.absolutePath ?? plan.path,
              name: basename(plan.path),
            },
          ],
          seedModel,
          seedThinking,
          "act",
          null,
          undefined,
          "implementPlan",
          "systemReminder",
        );
        const loaded = await api.loadConversation(workspacePath, conversationId);
        startTransition(() => {
          setActiveConv((current) =>
            current.id === conversationId ? loaded : current,
          );
        });
      } catch (err) {
        markConversationStreaming(conversationId, false);
        throw err;
      }
    },
    [workspacePath, markConversationStreaming, markConversationStreamingModel, onBootstrapReplace],
  );

  const stopTurn = useCallback(async () => {
    try {
      if (conversations.find((c) => c.id === activeConv.id)?.harness === "rlm") {
        await api.stopRlmTurn(workspacePath, activeConv.id);
        return;
      }
      await api.cancelTurn(workspacePath, activeConv.id);
    } catch (err) {
      console.error(err);
    }
  }, [workspacePath, activeConv.id, conversations]);

  const activeSurface = surfaceOf(conversations.find((c) => c.id === activeConv.id));
  const surfaceConversations = useMemo(
    () => conversations.filter((c) => surfaceOf(c) === surface),
    [conversations, surface],
  );
  const streamingBySurface = useMemo(() => {
    const out: Record<ChatSurface, boolean> = { chat: false, rlm: false };
    for (const c of conversations) {
      if (streamingConversationIds.has(c.id)) out[surfaceOf(c)] = true;
    }
    return out;
  }, [conversations, streamingConversationIds]);
  const selectConversationRef = useRef(selectConversation);
  selectConversationRef.current = selectConversation;
  const createConversationRef = useRef(createConversation);
  createConversationRef.current = createConversation;
  const prevActiveIdRef = useRef(activeConv.id);
  const reconcilingRef = useRef(false);

  // Keeps the visible tab and the active conversation of the same kind.
  useEffect(() => {
    const idChanged = prevActiveIdRef.current !== activeConv.id;
    prevActiveIdRef.current = activeConv.id;
    if (activeSurface === surface) {
      lastIdBySurfaceRef.current[surface] = activeConv.id;
      keepSurfaceRef.current = false;
      return;
    }
    // Activated from elsewhere (workspace switch, restored turn…): the tab follows.
    if (idChanged && !keepSurfaceRef.current) {
      setSurface(activeSurface);
      return;
    }
    if (reconcilingRef.current) return;
    const remembered = lastIdBySurfaceRef.current[surface];
    const target =
      surfaceConversations.find((c) => c.id === remembered) ?? surfaceConversations[0];
    const done = () => {
      reconcilingRef.current = false;
    };
    if (target) {
      reconcilingRef.current = true;
      void selectConversationRef.current(target.id).finally(done);
    } else if (surface === "chat") {
      reconcilingRef.current = true;
      void createConversationRef.current().finally(done);
    }
    // RLM tab without any RLM conversation: the empty state offers to create one.
  }, [activeConv.id, activeSurface, surface, surfaceConversations]);

  const switchSurface = useCallback(
    (next: ChatSurface) => {
      if (next === surface) return;
      keepSurfaceRef.current = true;
      setRlmError(null);
      setSurface(next);
    },
    [surface],
  );

  const createInSurface = useCallback(() => {
    if (surface === "rlm") void createRlmConversation();
    else void createConversation();
  }, [surface, createConversation, createRlmConversation]);

  // Quick starts from Claaky's empty editor screen.
  useEffect(() => {
    const onAction = (event: Event) => {
      const action = (event as CustomEvent<string>).detail;
      if (action === "new-chat") {
        setSurface("chat");
        void createConversation();
      } else if (action === "new-rlm-chat") {
        keepSurfaceRef.current = true;
        setSurface("rlm");
        void createRlmConversation();
      }
    };
    window.addEventListener("claakecode:claaky-action", onAction);
    return () => window.removeEventListener("claakecode:claaky-action", onAction);
  }, [createConversation, createRlmConversation]);

  // The tickets board is only for the super admin; the title bar account button reports the status.
  const onAccountStatus = useCallback((account: AccountStatus | null) => setIsAdmin(account?.isAdmin ?? false), []);

  useEffect(() => {
    window.addEventListener("claakecode:open-tickets", openTickets);
    return () => window.removeEventListener("claakecode:open-tickets", openTickets);
  }, [openTickets]);

  // "Corriger": a new RLM chat; once its worktree exists, the app writes the ticket, links the
  // worktree's branch to it, and /fix-bug is queued in the composer.
  const fixTicket = useCallback(
    (ticketId: string) => {
      void createRlmConversation().then(async (next) => {
        if (!next) return;
        const conversationId = next.activeConversation.id;
        setTicketsActive(false);
        try {
          const fix = await api.adminTicketFix(ticketId, conversationId);
          queueComposerText(conversationId, `/fix-bug ${ticketId} ${fix.ticketPath}`);
        } catch (err) {
          if (activeConvIdRef.current === conversationId) {
            setRlmError(messages().sections.adminTickets.fixFailed(String(err)));
          }
        }
      });
    },
    [createRlmConversation],
  );

  // "Agent tickets": a snapshot of the open tickets, read by the read-only /triage-tickets skill.
  const triageTickets = useCallback(() => {
    void createRlmConversation().then(async (next) => {
      if (!next) return;
      const conversationId = next.activeConversation.id;
      setTicketsActive(false);
      try {
        const snapshot = await api.adminTicketsSnapshot();
        queueComposerText(conversationId, `/triage-tickets ${snapshot.path}`);
      } catch (err) {
        if (activeConvIdRef.current === conversationId) {
          setRlmError(messages().sections.adminTickets.board.agentFailed(String(err)));
        }
      }
    });
  }, [createRlmConversation]);

  const openTicketChat = useCallback(
    async (worktreePath: string): Promise<boolean> => {
      for (const conversation of conversations) {
        if (conversation.harness !== "rlm") continue;
        const binding = await api.getRlmBinding(workspacePath, conversation.id).catch(() => null);
        if (binding?.worktreePath !== worktreePath) continue;
        setTicketsActive(false);
        await selectConversation(conversation.id);
        return true;
      }
      return false;
    },
    [conversations, workspacePath, selectConversation],
  );

  // Auto Compute: one click opens a new RLM chat seeded with the current agent chat, on the
  // same model, and starts the turn. The agent chat itself is left untouched.
  const [autoComputing, setAutoComputing] = useState(false);
  const autoCompute = useCallback(async () => {
    if (autoComputing) return;
    const source = activeConv;
    const transcript = autoComputeTranscript(source.history);
    if (!transcript) return;
    setAutoComputing(true);
    setRlmError(null);
    const seq = ++navigationSeqRef.current;
    try {
      let next: Awaited<ReturnType<typeof api.createRlmConversation>>;
      try {
        next = await api.createRlmConversation(workspacePath);
      } catch (err) {
        // Shown on the RLM tab (non-git workspace, no commit…).
        setRlmError(String(err));
        keepSurfaceRef.current = true;
        setSurface("rlm");
        return;
      }
      const conversationId = next.activeConversation.id;
      const title = `Auto Compute · ${source.title || "chat"}`.slice(0, 80);
      rememberAutoComputeSource(conversationId, source.id);
      const uncommitted = await api
        .gitSnapshot(workspacePath)
        .then((snapshot) => snapshot.status.map((file) => file.path))
        .catch(() => []);
      const prompt = autoComputePrompt(source.title, transcript, uncommitted);
      const model = source.model;
      const thinking = thinkingFromRef(model);
      const [summaries, modeModelSettings] = await Promise.all([
        api.renameConversation(workspacePath, conversationId, title).catch(() => next.conversations),
        api
          .setConversationModelPreference(workspacePath, conversationId, "act", model, thinking)
          .catch(() => null),
      ]);
      if (seq !== navigationSeqRef.current) return;
      // One synchronous update: the chat opens on the new conversation with the handed-over
      // message already visible (the backend persists the same message when the turn starts).
      // It must be committed before the first stream event arrives, otherwise the chat view
      // would be built from the events alone and miss the message.
      keepSurfaceRef.current = true;
      activeConvIdRef.current = conversationId;
      flushSync(() => {
        setSurface("rlm");
        setConversations(summaries);
        setActiveConv({
          ...next.activeConversation,
          title,
          model,
          modeModelSettings: modeModelSettings ?? next.activeConversation.modeModelSettings,
          history: [{ role: "user", parts: [{ type: "text", text: prompt }] }],
        });
        markConversationStreamingModel(conversationId, model, thinking);
        markConversationStreaming(conversationId, true);
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        await api.sendRlmMessage(workspacePath, conversationId, prompt, model, thinking);
      } catch (err) {
        markConversationStreaming(conversationId, false);
        setRlmError(String(err));
      }
      void refreshConversationAfterMessageStart(workspacePath, conversationId).catch((err) =>
        console.error(err),
      );
    } finally {
      setAutoComputing(false);
    }
  }, [
    activeConv,
    autoComputing,
    workspacePath,
    markConversationStreaming,
    markConversationStreamingModel,
    refreshConversationAfterMessageStart,
  ]);

  const surfaceTabs = (
    <ChatSurfaceTabs surface={surface} onChange={switchSurface} streaming={streamingBySurface} />
  );
  const autoComputeAction =
    surface === "chat" ? (
      <div className="chat-head__actions">
        <button
          type="button"
          className="chat-head__action"
          onClick={() => void autoCompute()}
          disabled={autoComputing || activeConv.history.length === 0}
          title={t.ide.workspace.autoComputeTitle}
        >
          <Icon icon="solar:cpu-bolt-linear" width={13} height={13} />
          <span>{autoComputing ? t.ide.workspace.opening : "Auto Compute"}</span>
        </button>
      </div>
    ) : surface === "rlm" && activeSurface === "rlm" ? (
      <div className="chat-head__actions">
        <RlmLearnActions
          conversationId={activeConv.id}
          disabled={activeConv.history.length === 0 || streamingConversationIds.has(activeConv.id)}
          onLearn={() =>
            void sendMessage(LEARN_PROMPT, [], activeConv.model, thinkingFromRef(activeConv.model), "act")
          }
        />
        {autoComputeSourceOf(activeConv.id) && (
          <button
            type="button"
            className="chat-head__action"
            disabled={
              streamingConversationIds.has(activeConv.id) || !lastAssistantText(activeConv.history)
            }
            title={t.ide.workspace.sendBackTitle}
            onClick={() => {
              const sourceId = autoComputeSourceOf(activeConv.id);
              const text = lastAssistantText(activeConv.history);
              if (!sourceId || !text) return;
              queueComposerText(sourceId, messages().ide.workspace.autoComputeResult(text));
              // The tab follows the conversation that becomes active.
              void selectConversation(sourceId);
            }}
          >
            <Icon icon="solar:undo-left-linear" width={13} height={13} />
            <span>{t.ide.workspace.sendBack}</span>
          </button>
        )}
      </div>
    ) : null;

  // Switch this window to another workspace path. Used by the Git
  // panel when the user clicks a worktree row or creates a new one.
  // We refuse the switch while any conversation in the current window
  // is still streaming so the in-flight turn isn't orphaned mid-tool.
  // Throwing here lets the caller surface a contextual error notice
  // instead of swallowing the failure silently.
  const switchWorkspace = useCallback(
    async (targetPath: string): Promise<void> => {
      if (streamingConversationIds.size > 0) {
        throw new Error(
          messages().ide.workspace.streamingBlocksWorkspaceSwitch,
        );
      }
      const nextBootstrap = await api.openWorkspace(targetPath);
      recordRecent(
        nextBootstrap.workspace.path,
        nextBootstrap.workspace.name,
      );
      // Drop editor / settings / search state that belongs to the
      // outgoing workspace so the incoming one boots cleanly. The
      // bootstrap-replace effect refreshes conversations, file tree,
      // etc. on its own.
      setTabs([]);
      setActiveTabIndex(-1);
      setSettingsOpen(false);
      setSettingsActive(false);
      setTicketsOpen(false);
      setTicketsActive(false);
      setFileSearchOpen(false);
      setPendingRootCreate(null);
      setEditorRevealTarget(null);
      setImportError(null);
      onBootstrapReplace(nextBootstrap);
      refreshFileTree();
    },
    [
      onBootstrapReplace,
      refreshFileTree,
      streamingConversationIds,
    ],
  );

  // ---------------- Layout state ----------------
  const [leftWidth, setLeftWidth] = useState(INITIAL_LEFT);
  const [rightWidth, setRightWidth] = useState(INITIAL_RIGHT);
  const [topSplit, setTopSplit] = useState(INITIAL_SPLIT_TOP);
  const [terminalAvailable, setTerminalAvailable] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const diagnostics = useDiagnostics(workspacePath);
  const openProblem = useCallback(
    (problem: Problem) =>
      void openFile(
        {
          name: basename(problem.path),
          relativePath: problem.path,
          absolutePath: `${workspacePath}/${problem.path}`,
          kind: "file",
          hasChildren: false,
        },
        {
          lineNumber: problem.line,
          columnStart: problem.column,
          columnEnd: Math.max(problem.endColumn, problem.column + 1),
          query: "",
        },
      ),
    [openFile, workspacePath],
  );
  const [terminalFullHeight, setTerminalFullHeight] = useState(false);
  const [terminalHeight, setTerminalHeight] = useState(INITIAL_TERMINAL_HEIGHT);
  const [pendingTerminalCommand, setPendingTerminalCommand] = useState<{
    id: number;
    command: string;
    title?: string | null;
  } | null>(null);
  const nextTerminalCommandIdRef = useRef(1);

  const clampColumn = useCallback((v: number) => {
    if (typeof window === "undefined") return v;
    const max = window.innerWidth * MAX_COL_RATIO;
    return Math.max(MIN_COL, Math.min(max, v));
  }, []);

  const clampTerminal = useCallback((v: number) => {
    if (typeof window === "undefined") return v;
    const max = Math.max(MIN_TERMINAL_HEIGHT, window.innerHeight * MAX_TERMINAL_RATIO);
    return Math.max(MIN_TERMINAL_HEIGHT, Math.min(max, v));
  }, []);

  const showTerminal = useCallback(() => {
    setTerminalAvailable(true);
    setTerminalOpen(true);
    setTerminalHeight((value) => clampTerminal(value));
  }, [clampTerminal]);

  const hideTerminal = useCallback(() => {
    setTerminalOpen(false);
    setTerminalFullHeight(false);
  }, []);

  const closeTerminalPanel = useCallback(() => {
    setTerminalOpen(false);
    setTerminalFullHeight(false);
    setTerminalAvailable(false);
  }, []);

  const toggleTerminal = useCallback(() => {
    if (terminalOpen) {
      hideTerminal();
    } else {
      showTerminal();
    }
  }, [hideTerminal, showTerminal, terminalOpen]);
  toggleTerminalRef.current = toggleTerminal;

  const toggleTerminalFullHeight = useCallback(() => {
    setTerminalFullHeight((value) => !value);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;

    void listen(TERMINAL_OPEN_EVENT, () => {
      showTerminal();
    }).then((nextUnlisten) => {
      if (disposed) {
        nextUnlisten();
      } else {
        unlisten = nextUnlisten;
      }
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [showTerminal]);

  useEffect(() => {
    const handler = (event: CustomEvent<TerminalCommandRequestEventDetail>) => {
      const command = event.detail?.command?.trim();
      if (!command) return;
      showTerminal();
      setPendingTerminalCommand({
        id: nextTerminalCommandIdRef.current++,
        command,
        title: event.detail.title ?? null,
      });
    };
    window.addEventListener("claakecode:terminal-command-requested", handler);
    return () => window.removeEventListener("claakecode:terminal-command-requested", handler);
  }, [showTerminal]);

  const handlePendingTerminalCommandHandled = useCallback((id: number) => {
    setPendingTerminalCommand((current) => (current?.id === id ? null : current));
  }, []);

  const sidebarHeightRef = useRef<HTMLDivElement | null>(null);
  const applyTopDelta = useCallback((delta: number) => {
    const el = sidebarHeightRef.current;
    if (!el) return;
    const h = el.clientHeight;
    if (h <= 0) return;
    setTopSplit((prev) => {
      const nextPx = Math.max(80, Math.min(h - 80, prev * h + delta));
      return nextPx / h;
    });
  }, []);

  const onDragFile = useCallback(
    (entry: WorkspaceEntry, event: React.DragEvent) => {
      if (entry.kind !== "file") return;
      const payload = JSON.stringify({
        relativePath: entry.relativePath,
        absolutePath: entry.absolutePath,
        name: entry.name,
      });
      event.dataTransfer.setData("application/x-claakecode-file", payload);
      event.dataTransfer.setData("text/plain", entry.relativePath);
      event.dataTransfer.effectAllowed = "copy";
    },
    [],
  );

  const activeFilePath =
    !settingsActive && !ticketsActive && activeTabIndex >= 0 && tabs[activeTabIndex]
      ? tabs[activeTabIndex].relativePath
      : null;
  const terminalVisible = terminalAvailable && terminalOpen;
  const activeConversationIsStreaming = streamingConversationIds.has(
    activeConv.id,
  );
  const activeStreamingModel = activeConversationIsStreaming
    ? streamingModelsByConversation.get(activeConv.id) ?? activeConv.model
    : null;
  const chatModeModelSettings = activeConv.modeModelSettings;

  return (
    <div className="workspace">
      <div
        className="titlebar"
        data-tauri-drag-region
        data-platform={IS_WINDOWS ? "windows" : undefined}
      >
        <div
          className="titlebar__actions"
          data-tauri-drag-region
          style={{ left: leftWidth, right: rightWidth }}
        >
          <div className="titlebar__pill">
          {isAdmin && (
            <button
              className="titlebar__btn"
              data-on={ticketsActive ? "true" : "false"}
              onClick={openTickets}
              title={t.ide.editor.tickets}
            >
              <Icon icon="solar:ticket-linear" width={14} height={14} />
              {t.ide.editor.tickets}
            </button>
          )}
          <button
            className="titlebar__btn"
            data-on={partyActive || Boolean(partyState?.active) ? "true" : "false"}
            onClick={() => (partyActive ? dockPartyAside() : openPartyCenter())}
            title="Party Claake (chat commun au centre, amis, max 6)"
          >
            <Icon
              icon={
                partyState?.active
                  ? "solar:users-group-rounded-bold-duotone"
                  : "solar:users-group-rounded-linear"
              }
              width={14}
              height={14}
            />
            {partyState?.active && (
              <span className="party-titlebar-dot" data-status={partyPresence} />
            )}
            <span>
              {partyState?.active
                ? `Party ${partyState.members.length}/${MAX_PARTY_MEMBERS}`
                : "Party"}
            </span>
            {partyInvites.length > 0 && (
              <span className="party-invite-badge" title="Invitations Party en attente">
                {partyInvites.length}
              </span>
            )}
          </button>
          <button
            className="titlebar__btn"
            data-on={terminalVisible ? "true" : "false"}
            onClick={toggleTerminal}
            title={terminalVisible ? t.ide.workspace.hideTerminal : t.ide.workspace.showTerminal}
          >
            <Icon
              icon={
                terminalVisible
                  ? "solar:command-bold-duotone"
                  : "solar:command-linear"
              }
              width={14}
              height={14}
            />
            Terminal
          </button>
          <button
            className="titlebar__btn"
            data-on={settingsActive ? "true" : "false"}
            onClick={() => openSettings()}
            title={t.common.settings}
          >
            <Icon icon="solar:settings-linear" width={14} height={14} />
            {t.common.settings}
          </button>
          <UsageBubble onOpen={() => openSettings("usage")} />
          <button
            className="titlebar__btn"
            onClick={() => void openCompanionBubble().catch((err) => console.error("[companion] unable to open Claaky", err))}
            title={t.ide.workspace.openClaaky}
          >
            <Icon icon="solar:ghost-smile-linear" width={14} height={14} />
            Claaky
          </button>
          <button
            className="titlebar__btn"
            onClick={onSwitchWorkspace}
            title={t.ide.workspace.switchWorkspace}
          >
            <Icon icon="solar:folder-with-files-linear" width={14} height={14} />
            {t.ide.workspace.switchLabel}
          </button>
          <button
            className="titlebar__btn"
            onClick={toggleTheme}
            title={theme === "dark" ? t.ide.workspace.toLight : t.ide.workspace.toDark}
            aria-label={t.ide.workspace.toggleTheme}
          >
            <Icon
              icon={theme === "dark" ? "solar:sun-linear" : "solar:moon-linear"}
              width={14}
              height={14}
            />
          </button>
          </div>
        </div>
        <div className="titlebar__end" data-tauri-drag-region>
          <UpdateBadge />
          <div className="titlebar__brand" data-tauri-drag-region>
            <span className="titlebar__brand-mark">
              <ClaakeCodeMark size={16} decorative />
            </span>
            <span className="titlebar__brand-name">Claake Code</span>
          </div>
          <AccountButton onStatus={onAccountStatus} onOpenAccount={() => openSettings("account")} />
        </div>
        <WindowControls />
      </div>

      <div className="main">
        <div
          className="sidebar"
          style={{ width: leftWidth, flex: `0 0 ${leftWidth}px` }}
          ref={sidebarHeightRef}
        >
          <div
            className="sidebar__section"
            style={{ flex: `0 0 ${topSplit * 100}%` }}
            ref={fileTreeDropZoneRef}
            data-drop-active={fileTreeDropState.active ? "true" : "false"}
          >
            <div className="sidebar__head">
              <span className="sidebar__head-title">
                <ClaakeCodeMark size={15} decorative />
                <span>{bootstrap.workspace.name}</span>
              </span>
              <span className="sidebar__head-actions">
                <button
                  type="button"
                  className="sidebar__head-btn"
                  title={t.ide.fileTree.newFile}
                  onClick={() => startRootCreate("file")}
                >
                  <Icon icon="solar:document-add-linear" width={15} height={15} />
                </button>
                <button
                  type="button"
                  className="sidebar__head-btn"
                  title={t.ide.fileTree.newFolder}
                  onClick={() => startRootCreate("directory")}
                >
                  <Icon
                    icon="solar:add-folder-linear"
                    width={15}
                    height={15}
                  />
                </button>
                <button
                  type="button"
                  className="sidebar__head-btn"
                  data-active={fileSearchOpen ? "true" : "false"}
                  title={fileSearchOpen ? t.ide.workspace.showFiles : t.ide.workspace.searchFiles}
                  onClick={() => setFileSearchOpen((value) => !value)}
                >
                  <Icon
                    icon={
                      fileSearchOpen
                        ? "solar:folder-open-linear"
                        : "solar:magnifer-linear"
                    }
                    width={15}
                    height={15}
                  />
                </button>
              </span>
            </div>
            {fileSearchOpen ? (
              <SearchPane
                workspacePath={workspacePath}
                onOpenFile={openFile}
                refreshToken={fileTreeRefreshToken}
              />
            ) : (
              <FileTree
                ref={fileTreeRef}
                workspacePath={workspacePath}
                activeFile={activeFilePath}
                onOpenFile={openFile}
                onDragFile={onDragFile}
                onEntryRenamed={handleTreeEntryRenamed}
                onEntryDeleted={handleTreeEntryDeleted}
                onEntriesMoved={handleTreeEntriesMoved}
                refreshToken={fileTreeRefreshToken}
                dropActive={fileTreeDropState.active}
                dropTargetRelative={fileTreeDropState.targetRelative}
              />
            )}
            {importError && (
              <div
                className="sidebar__import-error"
                onClick={() => setImportError(null)}
                title={t.ide.workspace.clickToDismiss}
              >
                {importError}
              </div>
            )}
          </div>
          <Splitter orientation="horizontal" onDelta={applyTopDelta} />
          <div
            className="sidebar__section sidebar__section--bottom"
            style={{ flex: "1 1 0" }}
          >
            <div className="sidebar__head sidebar__head--tabs">
              <div className="sidebar-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  className="sidebar-tab"
                  data-active={bottomTab === "conversations" ? "true" : "false"}
                  aria-selected={bottomTab === "conversations"}
                  onClick={() => setBottomTab("conversations")}
                >
                  <Icon
                    icon="solar:chat-round-dots-linear"
                    width={13}
                    height={13}
                  />
                  <span>{surface === "rlm" ? "RLM" : t.ide.workspace.conversations}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  className="sidebar-tab"
                  data-active={bottomTab === "git" ? "true" : "false"}
                  aria-selected={bottomTab === "git"}
                  onClick={() => setBottomTab("git")}
                >
                  <GitMark size={13} />
                  <span>Git</span>
                </button>
              </div>
              {bottomTab === "conversations" && (
                <div className="sidebar__head-actions">
                  <button
                    type="button"
                    className="sidebar__head-btn"
                    onClick={createInSurface}
                    disabled={surface === "rlm" && rlmCreating}
                    title={surface === "rlm" ? t.ide.workspace.newRlmChat : t.ide.workspace.newConversation}
                  >
                    <Icon
                      icon="solar:add-square-linear"
                      width={15}
                      height={15}
                    />
                  </button>
                </div>
              )}
            </div>
            {/*
              Both panels stay mounted so swapping tabs preserves any
              transient state (a half-typed commit message, an open
              "New worktree" form, etc). We toggle visibility with
              display:none to avoid double-mounting their effects.
            */}
            <div
              className="sidebar-tab-pane"
              role="tabpanel"
              aria-hidden={bottomTab !== "conversations"}
              style={{
                display: bottomTab === "conversations" ? "flex" : "none",
              }}
            >
              <ConversationList
                conversations={surfaceConversations}
                emptyLabel={surface === "rlm" ? t.ide.workspace.noRlmChat : undefined}
                activeId={activeConv.id}
                streamingIds={streamingConversationIds}
                onSelect={selectConversation}
                onRename={renameConversation}
                onDelete={deleteConversation}
              />
            </div>
            <div
              className="sidebar-tab-pane"
              role="tabpanel"
              aria-hidden={bottomTab !== "git"}
              style={{
                display: bottomTab === "git" ? "flex" : "none",
              }}
            >
              <GitPanel
                workspacePath={workspacePath}
                active={bottomTab === "git"}
                hasStreamingConversation={hasStreamingConversation}
                onSwitchWorkspace={switchWorkspace}
              />
            </div>
          </div>
        </div>
        <Splitter
          orientation="vertical"
          onDelta={(delta) => setLeftWidth((v) => clampColumn(v + delta))}
        />
        <div className="workbench-center">
          <div
            className="editor-shell"
            data-hidden={terminalVisible && terminalFullHeight ? "true" : "false"}
          >
            <EditorPane
              tabs={tabs}
              activeIndex={activeTabIndex}
              onActivate={activateFileTab}
              onClose={closeTab}
              onChange={updateBuffer}
              onSave={saveTab}
              onOpenFile={openChatFile}
              settingsOpen={settingsOpen}
              settingsActive={settingsActive}
              settingsView={<SettingsPane workspacePath={workspacePath} />}
              ticketsOpen={ticketsOpen && isAdmin}
              ticketsActive={ticketsActive && isAdmin}
              ticketsView={
                <TicketsBoard
                  workspacePath={workspacePath}
                  onFix={fixTicket}
                  onTriage={triageTickets}
                  onOpenChat={openTicketChat}
                />
              }
              onTicketsActivate={openTickets}
              onTicketsClose={closeTickets}
              partyOpen={partyOpen || Boolean(partyState?.active)}
              partyActive={partyActive}
              partyTabLabel={
                partyState?.active
                  ? `Party · ${partyState.slug} (${partyState.members.length}/${MAX_PARTY_MEMBERS})`
                  : "Party"
              }
              partyView={
                <PartyCenterView
                  surface={currentPartyHarness}
                  state={partyState}
                  friends={partyFriends}
                  invites={partyInvites}
                  onRespondInvite={(id, accept) => void handlePartyRespondInvite(id, accept)}
                  onAcceptFriend={(id) => void handlePartyAcceptFriend(id)}
                  myLogin={null}
                  myPresence={partyPresence}
                  error={partyError}
                  lastAgentExcerpt={
                    lastAssistantText(activeConv.history)
                      ? lastAssistantText(activeConv.history)!.trim().slice(0, MAX_PARTY_MESSAGE_CHARS)
                      : null
                  }
                  onDockSide={dockPartyAside}
                  onOpenSettings={() => openSettings("party")}
                  onCreateParty={(slug) => void handlePartyCreate(slug)}
                  onAddFriend={(login) => void handlePartyAddFriend(login)}
                  onInviteFriend={(login) => void handlePartyInvite(login)}
                  onPostMessage={(kind, body, files, fromAgent) =>
                    void handlePartyPost(kind, body, files, fromAgent)
                  }
                  onCreateWorktree={() => void handlePartyWorktree()}
                  onLeave={() => void handlePartyLeave()}
                  onActWithAgent={(msg: PartyMessageView) => {
                    if (!partyState?.active) return;
                    const prompt = buildAgentActionPrompt(partyState, msg);
                    void sendMessage(
                      prompt,
                      [],
                      activeConv.model,
                      thinkingFromRef(activeConv.model),
                      "act",
                    );
                  }}
                  onChatTabVisible={setPartyChatTabVisible}
                />
              }
              onPartyActivate={openPartyCenter}
              onPartyClose={closePartyCenter}
              revealTarget={editorRevealTarget}
              onSettingsActivate={() => {
                setTicketsActive(false);
                setPartyActive(false);
                setSettingsActive(true);
              }}
              onSettingsClose={closeSettings}
              problems={diagnostics.snapshot?.enabled ? diagnostics.snapshot.problems : undefined}
            />
          </div>
          <ProblemsPanel
            snapshot={diagnostics.snapshot}
            onEnable={() => void diagnostics.setEnabled(true)}
            onDisable={() => void diagnostics.setEnabled(false)}
            onRerun={() => void diagnostics.rerun()}
            onOpen={openProblem}
          />
          {partyInviteToast && (
            <PartyInviteToast
              invite={partyInviteToast}
              onView={() => {
                setPartyInviteToast(null);
                openPartyCenter();
              }}
              onClose={() => setPartyInviteToast(null)}
            />
          )}
          {partyState?.active && !partyActive && !partyPipDismissed && (
            <PartyPipCard
              state={partyState}
              myPresence={partyPresence}
              unreadCount={Math.max(0, partyState.messages.length - partySeenCount)}
              onRestore={openPartyCenter}
              onDismiss={() => setPartyPipDismissed(true)}
            />
          )}
          {terminalVisible && !terminalFullHeight && (
            <Splitter
              orientation="horizontal"
              onDelta={(delta) =>
                setTerminalHeight((value) => clampTerminal(value - delta))
              }
            />
          )}
          <div
            className="terminal-shell"
            data-full-height={terminalFullHeight ? "true" : "false"}
            style={{
              display: terminalVisible ? "block" : "none",
              height: terminalVisible
                ? terminalFullHeight
                  ? "auto"
                  : terminalHeight
                : 0,
              flex: terminalVisible
                ? terminalFullHeight
                  ? "1 1 0"
                  : `0 0 ${terminalHeight}px`
                : "0 0 0",
            }}
          >
            {terminalAvailable && (
              <TerminalPanel
                key={workspacePath}
                active={terminalVisible}
                fullHeight={terminalFullHeight}
                workspacePath={workspacePath}
                pendingCommand={pendingTerminalCommand}
                onPendingCommandHandled={handlePendingTerminalCommandHandled}
                onClose={hideTerminal}
                onCloseLastSession={closeTerminalPanel}
                onToggleFullHeight={toggleTerminalFullHeight}
                onOpenTerminalPath={openTerminalPath}
              />
            )}
          </div>
          {terminalAvailable && !terminalOpen && (
            <div className="terminal-restore">
              <button
                type="button"
                className="terminal-restore__button"
                onClick={showTerminal}
                title={t.ide.workspace.showTerminal}
              >
                <Icon icon="solar:square-alt-arrow-up-linear" width={14} height={14} />
              </button>
            </div>
          )}
        </div>
        <Splitter
          orientation="vertical"
          onDelta={(delta) => setRightWidth((v) => clampColumn(v - delta))}
        />
        <div
          style={{
            width: rightWidth,
            flex: `0 0 ${rightWidth}px`,
            minWidth: 0,
            display: "flex",
            flexDirection: "column",
          }}
        >
          {surface === "rlm" && activeSurface !== "rlm" ? (
            <div className="chat-col">
              <div className="chat-head">{surfaceTabs}</div>
              <RlmEmptyState
                creating={rlmCreating}
                error={rlmError}
                onCreate={() => void createRlmConversation()}
              />
            </div>
          ) : (
          <ChatPane
            surface={activeSurface}
            headTabs={surfaceTabs}
            headActions={autoComputeAction}
            belowHead={
              <>
                <PartyBanner
                  state={partyState}
                  surface={currentPartyHarness}
                  lastAgentExcerpt={
                    lastAssistantText(activeConv.history)
                      ? lastAssistantText(activeConv.history)!.trim().slice(0, MAX_PARTY_MESSAGE_CHARS)
                      : null
                  }
                  onOpenCenter={openPartyCenter}
                  onToggleShareContext={(enabled) => void handlePartyToggleShare(enabled)}
                  onSendAgentExcerpt={(excerpt) => void handlePartyPost("intent", excerpt, [], true)}
                  onLeave={() => void handlePartyLeave()}
                />
                {activeSurface === "rlm" ? (
                  <>
                    <RlmBanner workspacePath={workspacePath} conversationId={activeConv.id} />
                    <FactoryRuns workspacePath={workspacePath} />
                    {rlmError && <div className="rlm-error" role="alert">{rlmError}</div>}
                  </>
                ) : null}
              </>
            }
            workspacePath={workspacePath}
            conversationId={activeConv.id}
            activeModel={activeConv.model}
            modeModelSettings={chatModeModelSettings}
            streamingModel={activeStreamingModel}
            planWorkflow={activeConv.planWorkflow}
            goalWorkflow={activeConv.goalWorkflow}
            isStreaming={activeConversationIsStreaming}
            history={activeConv.history}
            subscribeEvents={subscribeEvents}
            onSend={sendMessage}
            onSlashCommand={interceptFactoryCommand}
            onCompact={compactConversation}
            onModeChange={changeConversationMode}
            onModelPreferenceChange={changeConversationModelPreference}
            onImplementPlanFresh={implementPlanFresh}
            onStop={stopTurn}
            onOpenFile={openChatFile}
            onOpenSettings={openSettings}
            externalDrops={externalDropFeed}
            dropZoneRef={chatDropZoneRef}
          />
          )}
        </div>
      </div>
    </div>
  );
}

async function sendMessageWithBusyRetry(
  ...args: Parameters<typeof api.sendMessage>
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await api.sendMessage(...args);
      return;
    } catch (err) {
      const delayMs = SEND_BUSY_RETRY_DELAYS_MS[attempt];
      if (!isConversationBusyError(err) || delayMs === undefined) {
        throw err;
      }
      await sleep(delayMs);
    }
  }
}

function isConversationBusyError(err: unknown): boolean {
  return String(err).includes("a turn is already running for this conversation");
}

function conversationContinuationMode(conversation: SavedConversation): AgentMode {
  if (conversation.planWorkflow.status !== "idle") return "plan";
  if (conversation.goalWorkflow.status === "active") return "goal";
  return "act";
}

function titleFromOutgoingUserText(text: string): string | null {
  const title = text.trim();
  if (!title) return null;
  const chars = Array.from(title);
  if (chars.length <= 48) return title;
  return `${chars.slice(0, 45).join("")}...`;
}

function titleFromPlanImplementation(plan: PlanArtifact): string {
  const planTitle = plan.title?.trim();
  const fileTitle = basename(plan.path).replace(/\.md$/i, "").trim();
  const base = planTitle || fileTitle || "plan";
  return titleFromOutgoingUserText(`Implement: ${base}`) ?? "Implement plan";
}

function sortConversationSummaries(
  conversations: ConversationSummary[],
): ConversationSummary[] {
  return [...conversations].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function basename(path: string): string {
  const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function fileChangesFromAgentEvent(event: AgentEvent): FileChange[] {
  if (event.type === "tool_finished") return event.file_changes;
  if (event.type === "sub_agent_event") {
    return fileChangesFromAgentEvent(event.event);
  }
  return [];
}

function entryContainsPath(entry: WorkspaceEntry, relativePath: string): boolean {
  return (
    relativePath === entry.relativePath ||
    (entry.kind === "directory" &&
      relativePath.startsWith(`${entry.relativePath}/`))
  );
}

function replaceTreePath(
  relativePath: string,
  oldRelativePath: string,
  entry: WorkspaceEntry,
): string | null {
  if (relativePath === oldRelativePath) return entry.relativePath;
  if (relativePath.startsWith(`${oldRelativePath}/`)) {
    return `${entry.relativePath}${relativePath.slice(oldRelativePath.length)}`;
  }
  return null;
}

function retargetTab(
  tab: EditorTab,
  relativePath: string,
  workspacePath: string,
  entry: WorkspaceEntry,
): EditorTab {
  const exactEntry = relativePath === entry.relativePath && entry.kind === "file";
  const absolutePath = exactEntry
    ? entry.absolutePath
    : `${workspacePath}/${relativePath}`;
  const name = basename(relativePath);
  return {
    ...tab,
    relativePath,
    doc: {
      ...tab.doc,
      name,
      relativePath,
      absolutePath,
    },
  };
}

function chatPathToRelative(rawPath: string, workspacePath: string): string | null {
  let path = rawPath
    .trim()
    .replace(/^['"`<]+|['"`>,.;:]+$/g, "")
    .replace(/#L\d+(?:C\d+)?$/i, "")
    .replace(/:\d+(?::\d+)?$/, "")
    .replace(/\\/g, "/");

  if (!path || path.includes("://")) return null;

  const root = workspacePath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (path === root) return null;
  if (path.startsWith(`${root}/`)) {
    path = path.slice(root.length + 1);
  } else if (path.startsWith("/")) {
    return null;
  }

  path = path.replace(/^\.\//, "");
  if (!path || path.startsWith("../") || path.includes("/../")) return null;

  return path;
}
