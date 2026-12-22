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
import { useText } from "./useText";
import "./taff.css";

/** Claake Taff: projects and conversations for everyday work, on the backend of Claake Code. */
export function TaffApp() {
  const t = useText(SPACES_TEXT);
  const [home, setHome] = useState<TaffHome | null>(null);
  const [spacePath, setSpacePath] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [pendingChat, setPendingChat] = useState<string | null>(null);

  const loadHome = useCallback(async () => {
    try {
      const next = await spacesApi.home();
      setHome(next);
      setSpacePath((current) => current ?? next.freePath);
      setError(false);
    } catch (err) {
      console.error(err);
      setError(true);
    }
  }, []);
  useEffect(() => void loadHome(), [loadHome]);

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
        <Space key={spacePath} home={home} spacePath={spacePath} onOpenSpace={setSpacePath} reloadHome={loadHome}
          pendingChat={pendingChat} onOpenChat={(path, id) => { setPendingChat(id); setSpacePath(path); }}
          onChatOpened={() => setPendingChat(null)} />
      )}
    </div>
  );
}

function Space({ home, spacePath, onOpenSpace, reloadHome, pendingChat, onOpenChat, onChatOpened }: {
  home: TaffHome;
  spacePath: string;
  onOpenSpace: (path: string) => void;
  reloadHome: () => Promise<void>;
  /** A conversation to show as soon as this space is loaded. */
  pendingChat: string | null;
  onOpenChat: (spacePath: string, id: string) => void;
  onChatOpened: () => void;
}) {
  const t = useText(SPACES_TEXT);
  const chat = useSpaceChat(spacePath);
  const language = useLanguage();
  const [page, setPage] = useState<string | null>(null);
  const [tab, setTab] = useState("chat");
  const project = home.projects.find((entry) => entry.path === spacePath) ?? null;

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
    : PROJECT_TABS.find((entry) => entry.id === tab);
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
            const created = await spacesApi.create(name, goal);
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
        {project && !page && (
          <header className="taff-project">
            <h1>{project.name}</h1>
            {PROJECT_TABS.length > 0 && (
              <div role="tablist" aria-label={project.name}>
                <Tab label={{ fr: SPACES_TEXT.fr.conversations, en: SPACES_TEXT.en.conversations }} selected={tab === "chat"} onSelect={() => setTab("chat")} />
                {PROJECT_TABS.map((entry) => (
                  <Tab key={entry.id} label={entry.label} selected={tab === entry.id} onSelect={() => setTab(entry.id)} />
                ))}
              </div>
            )}
          </header>
        )}
        {chat.error && (
          <div className="taff-failed" role="alert">
            <p>{t.failed}</p>
            <button type="button" className="taff-btn" onClick={chat.load}>{t.retry}</button>
          </div>
        )}
        {/* The chat stays mounted: a draft or a running turn survives a visit to another page. */}
        <div className="taff-chat" hidden={page !== null || (project !== null && tab !== "chat")}>
          <TaffChat spacePath={spacePath} projectId={project?.id ?? null} chat={chat} onOpenSettings={() => setPage("settings")} />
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
