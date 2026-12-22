import { useCallback, useEffect, useState } from "react";
import { SettingsPane } from "../components/SettingsPane";
import { UpdateBadge } from "../components/UpdateBadge";
import { WindowControls } from "../components/WindowControls";
import { queueComposerText } from "../components/chat/ChatSurface";
import { AppModeSwitch } from "./AppModeSwitch";
import { useLanguage } from "../lib/i18n";
import { TaffChat } from "./chat/TaffChat";
import { methodsApi } from "./methods/api";
import { useSpaceChat } from "./chat/useSpaceChat";
import { APP_PAGES, PROJECT_TABS } from "./slices";
import { spacesApi, type TaffHome } from "./spaces/api";
import { Sidebar } from "./spaces/Sidebar";
import { SPACES_TEXT } from "./spaces/text";
import { useSpacesText } from "./spaces/useSpacesText";
import { setAppMode, type AppMode } from "./appMode";
import { useText } from "./useText";
import "./taff.css";

type SpacesMode = Exclude<AppMode, "code">;

/** Projects and conversations for everyday work or for research, on the backend of Claake Code. */
export function TaffApp({ mode }: { mode: SpacesMode }) {
  const t = useText(SPACES_TEXT);
  const [all, setAll] = useState<TaffHome | null>(null);
  /** Open space of each mode. */
  const [paths, setPaths] = useState<Partial<Record<SpacesMode, string>>>({});
  const [error, setError] = useState(false);
  const [pendingChat, setPendingChat] = useState<string | null>(null);

  const loadHome = useCallback(async () => {
    try {
      setAll(await spacesApi.home());
      setError(false);
    } catch (err) {
      console.error(err);
      setError(true);
    }
  }, []);
  useEffect(() => void loadHome(), [loadHome]);

  const modeOf = (path: string): SpacesMode =>
    path === all?.researchPath || all?.projects.some((project) => project.path === path && project.kind === "research") ? "research" : "taff";
  const home = all && {
    ...all,
    freePath: mode === "research" ? all.researchPath : all.freePath,
    projects: all.projects.filter((project) => (project.kind === "research") === (mode === "research")),
  };
  const spacePath = paths[mode] ?? home?.freePath;
  const setSpacePath = (path: string) => setPaths((current) => ({ ...current, [mode]: path }));
  /** From an automation, the conversation can be in the other mode. */
  const openChat = (path: string, id: string) => {
    const target = modeOf(path);
    setPendingChat(id);
    setPaths((current) => ({ ...current, [target]: path }));
    setAppMode(target);
  };

  return (
    <div className="taff">
      <div className="titlebar" data-tauri-drag-region>
        <div className="titlebar__actions taff-switch" data-tauri-drag-region>
          <AppModeSwitch />
        </div>
        <div className="titlebar__end" data-tauri-drag-region>
          <UpdateBadge />
        </div>
        <WindowControls />
      </div>
      {error && (
        <div className="taff-failed" role="alert">
          <p>{t.failed}</p>
          <button type="button" className="taff-btn" onClick={() => void loadHome()}>{t.retry}</button>
        </div>
      )}
      {home && spacePath && (
        <Space key={spacePath} mode={mode} home={home} spacePath={spacePath} onOpenSpace={setSpacePath} reloadHome={loadHome}
          pendingChat={pendingChat} onOpenChat={openChat}
          onChatOpened={() => setPendingChat(null)} />
      )}
    </div>
  );
}

function Space({ mode, home, spacePath, onOpenSpace, reloadHome, pendingChat, onOpenChat, onChatOpened }: {
  mode: SpacesMode;
  home: TaffHome;
  spacePath: string;
  onOpenSpace: (path: string) => void;
  reloadHome: () => Promise<void>;
  /** A conversation to show as soon as this space is loaded. */
  pendingChat: string | null;
  onOpenChat: (spacePath: string, id: string) => void;
  onChatOpened: () => void;
}) {
  const t = useSpacesText();
  const chat = useSpaceChat(spacePath);
  const language = useLanguage();
  const [page, setPage] = useState<string | null>(null);
  const [tab, setTab] = useState("chat");
  const project = home.projects.find((entry) => entry.path === spacePath) ?? null;
  const research = mode === "research";
  // The quick questions of the research have tabs too: their sources must be visible.
  const title = project?.name ?? (research ? t.noProject : null);
  const tabs = PROJECT_TABS.filter((entry) => (!entry.researchOnly || research) && (!entry.projectOnly || project));

  const showChat = () => {
    setPage(null);
    setTab("chat");
  };
  const select = chat.select;
  const ready = chat.boot !== null;
  useEffect(() => {
    if (!pendingChat || !ready) return;
    showChat();
    select(pendingChat).catch(console.error);
    onChatOpened();
  }, [pendingChat, ready, select, onChatOpened]);
  const newChat = async () => {
    showChat();
    return chat.create();
  };
  const slice = page
    ? APP_PAGES.find((entry) => entry.id === page)
    : tabs.find((entry) => entry.id === tab);
  const sliceProps = {
    spacePath,
    projectId: project?.id ?? null,
    openConversation: onOpenChat,
    startChat: (text: string) => void newChat().then((id) => id && queueComposerText(id, text)).catch(console.error),
  };

  return (
    <div className="taff-body">
      <Sidebar
        home={home}
        spacePath={spacePath}
        page={page}
        chat={chat}
        onOpenSpace={(path) => (path === spacePath ? showChat() : onOpenSpace(path))}
        onOpenPage={setPage}
        onNewChat={() => void newChat().catch(console.error)}
        onOpenChat={(id) => {
          showChat();
          void chat.select(id).catch(console.error);
        }}
        projectActions={{
          create: async (name, goal, pack) => {
            const created = await spacesApi.create(research ? "research" : "everyday", name, goal);
            if (pack) await methodsApi.installPack(pack, language, created.id).catch(console.error);
            await reloadHome();
            onOpenSpace(created.path);
          },
          rename: async (id, name) => {
            await spacesApi.rename(id, name);
            await reloadHome();
          },
          archive: async (target) => {
            await spacesApi.archive(target.id);
            if (target.path === spacePath) onOpenSpace(home.freePath);
            await reloadHome();
          },
        }}
      />
      <main className="taff-main">
        {title && !page && (
          <header className="taff-project">
            <h1>{title}</h1>
            <div role="tablist" aria-label={title}>
              <Tab label={{ fr: SPACES_TEXT.fr.conversations, en: SPACES_TEXT.en.conversations }} selected={tab === "chat"} onSelect={() => setTab("chat")} />
              {tabs.map((entry) => (
                <Tab key={entry.id} label={entry.label} selected={tab === entry.id} onSelect={() => setTab(entry.id)} />
              ))}
            </div>
          </header>
        )}
        {chat.error && (
          <div className="taff-failed" role="alert">
            <p>{t.failed}</p>
            <button type="button" className="taff-btn" onClick={chat.load}>{t.retry}</button>
          </div>
        )}
        {/* The chat stays mounted: a draft or a running turn survives a visit to another page. */}
        <div className="taff-chat" hidden={page !== null || tab !== "chat"}>
          <TaffChat research={research} spacePath={spacePath} projectId={project?.id ?? null} chat={chat} onOpenSettings={() => setPage("settings")} />
        </div>
        {page === "settings" ? <SettingsPane workspacePath={spacePath} /> : slice && <slice.Component {...sliceProps} />}
      </main>
    </div>
  );
}

function Tab({ label, selected, onSelect }: { label: { fr: string; en: string }; selected: boolean; onSelect: () => void }) {
  const text = useText(label);
  return <button type="button" role="tab" aria-selected={selected} onClick={onSelect}>{text}</button>;
}
