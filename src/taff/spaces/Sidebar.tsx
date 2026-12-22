import { useState, type ReactNode } from "react";
import { Icon } from "@iconify/react";
import { BlobAvatar, shortRelativeTime } from "../../components/BlobAvatar";
import { useT } from "../../lib/i18n";
import type { ConversationSummary } from "../../types";
import { Claaky } from "../../components/claaky/Claaky";
import type { SpaceChat } from "../chat/useSpaceChat";
import type { Companion } from "../companion/api";
import { COMPANION_TEXT } from "../companion/text";
import "../companion/companion.css";
import { useRooms } from "../rooms/api";
import { APP_PAGES } from "../slices";
import { useText } from "../useText";
import type { TaffHome, TaffProject } from "./api";
import { ConfirmDialog, NewProjectDialog, RenameDialog } from "./SpaceDialogs";
import { SPACES_TEXT } from "./text";
import { useSpacesText } from "./useSpacesText";

type OpenDialog =
  | { kind: "new-project" }
  | { kind: "rename-project" | "archive-project"; project: TaffProject }
  | { kind: "rename-chat" | "remove-chat"; conversation: ConversationSummary };

/** Same look as the conversation list of Claake Code (`conv-row`), with real buttons for the keyboard. */
function Row({ avatar, label, kind, time, news, active, busy, onOpen, actions }: {
  avatar: ReactNode;
  label: string;
  kind?: string;
  time?: string;
  news?: string;
  active: boolean;
  busy?: boolean;
  onOpen: () => void;
  actions?: { icon: string; label: string; onClick: () => void }[];
}) {
  return (
    <li className="conv-row taff-row" data-active={active} data-streaming={busy}>
      <span className="conv-row__avatar">
        {avatar}
        {busy && <span className="conv-row__spinner" />}
      </span>
      <button type="button" className="conv-row__text taff-row__open" aria-current={active || undefined} onClick={onOpen}>
        <span className="conv-row__line">
          <span className="conv-row__title">{label}</span>
          {(news ?? time) && <span className="conv-row__time" data-news={news !== undefined || undefined}>{news ?? time}</span>}
        </span>
        {kind && <span className="conv-row__sub">{kind}</span>}
      </button>
      {actions && (
        <span className="conv-row__actions">
          {actions.map((action) => (
            <button key={action.label} type="button" className="conv-row__btn" title={action.label}
              aria-label={`${action.label} : ${label}`} onClick={action.onClick}>
              <Icon icon={action.icon} width={13} height={13} />
            </button>
          ))}
        </span>
      )}
    </li>
  );
}

export function Sidebar({ home, spacePath, page, chat, companion, onOpenSpace, onOpenPage, onNewChat, onOpenChat, projectActions }: {
  home: TaffHome;
  spacePath: string;
  /** Open sidebar page, or null while a space is shown. */
  page: string | null;
  chat: SpaceChat;
  /** Null where the conversation with Claaky is not offered. */
  companion: Companion | null;
  onOpenSpace: (path: string) => void;
  onOpenPage: (id: string) => void;
  onNewChat: () => void;
  onOpenChat: (id: string) => void;
  projectActions: {
    create: (name: string, goal: string, pack: string) => Promise<void>;
    rename: (id: string, name: string) => Promise<void>;
    archive: (project: TaffProject) => Promise<void>;
  };
}) {
  const t = useSpacesText();
  const shared = useT().chat.conversations;
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const close = () => setDialog(null);
  const then = (action: Promise<void>) => action.then(close);
  const activeChat = chat.boot?.activeConversation.id;
  const claaky = useText(COMPANION_TEXT);
  const unread = useRooms()?.reduce((sum, room) => sum + room.unread, 0) ?? 0;
  const withClaaky = spacePath === home.companionPath;
  return (
    <nav className="taff-side" aria-label="Claake Taff">
      <button type="button" className="taff-btn taff-btn--main" onClick={onNewChat}>
        <Icon icon="solar:pen-new-square-linear" width={16} height={16} />
        {t.newChat}
      </button>

      {companion && (
        <div className="sidebar__body taff-side__claaky"><ul className="conv-list">
          <Row avatar={<Claaky state="idle" size={26} decorative />} label="Claaky" kind={claaky.role} news={companion.unread ? claaky.news : undefined}
            active={!page && withClaaky} onOpen={() => onOpenSpace(home.companionPath)} />
        </ul></div>
      )}

      <header className="sidebar__head">
        <h2 className="sidebar__head-title">{t.projects}</h2>
        <button type="button" className="sidebar__head-btn" title={t.newProject} aria-label={t.newProject}
          onClick={() => setDialog({ kind: "new-project" })}>
          <Icon icon="solar:add-square-linear" width={15} height={15} />
        </button>
      </header>
      <div className="sidebar__body taff-side__projects"><ul className="conv-list">
        <Row avatar={<Icon icon="solar:chat-round-dots-linear" width={16} height={16} />} label={t.noProject}
          active={!page && spacePath === home.freePath} onOpen={() => onOpenSpace(home.freePath)} />
        {home.projects.map((project) => (
          <Row key={project.id} avatar={<BlobAvatar seed={project.id} size={22} />} label={project.name}
            active={!page && spacePath === project.path} onOpen={() => onOpenSpace(project.path)}
            actions={[
              { icon: "solar:pen-linear", label: t.rename, onClick: () => setDialog({ kind: "rename-project", project }) },
              { icon: "solar:archive-linear", label: t.archive, onClick: () => setDialog({ kind: "archive-project", project }) },
            ]} />
        ))}
      </ul></div>

      {!withClaaky && <header className="sidebar__head"><h2 className="sidebar__head-title">{t.conversations}</h2></header>}
      <div className="sidebar__body taff-side__chats"><ul className="conv-list">
        {!withClaaky && chat.boot?.conversations.map((conversation) => {
          const busy = chat.running.has(conversation.id);
          return (
            <Row key={conversation.id} avatar={<BlobAvatar seed={conversation.id} size={22} />} label={conversation.title}
              kind={shared.conversation} time={busy ? t.working : shortRelativeTime(conversation.updatedAtMs)} busy={busy}
              active={!page && conversation.id === activeChat} onOpen={() => onOpenChat(conversation.id)}
              actions={[
                { icon: "solar:pen-linear", label: t.rename, onClick: () => setDialog({ kind: "rename-chat", conversation }) },
                { icon: "solar:trash-bin-minimalistic-linear", label: t.remove, onClick: () => setDialog({ kind: "remove-chat", conversation }) },
              ]} />
          );
        })}
      </ul></div>

      <footer>
        {[...APP_PAGES.map(({ id, icon, label }) => ({ id, icon, label: label })),
          { id: "settings", icon: "solar:settings-linear", label: { fr: SPACES_TEXT.fr.settings, en: SPACES_TEXT.en.settings } }]
          .map((item) => <PageLink key={item.id} item={item} count={item.id === "discussions" ? unread : 0} active={page === item.id} onOpen={() => onOpenPage(item.id)} />)}
      </footer>

      {dialog?.kind === "new-project" && (
        <NewProjectDialog onClose={close} onCreate={(name, goal, pack) => then(projectActions.create(name, goal, pack))} />
      )}
      {dialog?.kind === "rename-project" && (
        <RenameDialog title={t.renameProject} current={dialog.project.name} onClose={close}
          onRename={(name) => then(projectActions.rename(dialog.project.id, name))} />
      )}
      {dialog?.kind === "archive-project" && (
        <ConfirmDialog title={t.archive} message={t.archiveConfirm(dialog.project.name)} confirm={t.archive} onClose={close}
          onConfirm={() => then(projectActions.archive(dialog.project))} />
      )}
      {dialog?.kind === "rename-chat" && (
        <RenameDialog title={t.renameChat} current={dialog.conversation.title} onClose={close}
          onRename={(name) => then(chat.rename(dialog.conversation.id, name))} />
      )}
      {dialog?.kind === "remove-chat" && (
        <ConfirmDialog title={t.remove} message={t.removeConfirm(dialog.conversation.title)} confirm={t.remove} onClose={close}
          onConfirm={() => then(chat.remove(dialog.conversation.id))} />
      )}
    </nav>
  );
}

function PageLink({ item, count, active, onOpen }: {
  item: { icon: string; label: { fr: string; en: string } };
  /** Messages that wait to be read. */
  count: number;
  active: boolean;
  onOpen: () => void;
}) {
  const label = useText(item.label);
  return (
    <button type="button" className="taff-side__page" aria-current={active || undefined} onClick={onOpen}>
      <Icon icon={item.icon} width={17} height={17} />
      {label}
      {count > 0 && <span className="taff-side__count">{count}</span>}
    </button>
  );
}
