import { useState } from "react";
import { Icon } from "@iconify/react";
import type { ConversationSummary } from "../../types";
import type { SpaceChat } from "../chat/useSpaceChat";
import { APP_PAGES } from "../slices";
import { useText } from "../useText";
import type { TaffHome, TaffProject } from "./api";
import { ConfirmDialog, NewProjectDialog, RenameDialog } from "./SpaceDialogs";
import { SPACES_TEXT } from "./text";

type OpenDialog =
  | { kind: "new-project" }
  | { kind: "rename-project" | "archive-project"; project: TaffProject }
  | { kind: "rename-chat" | "remove-chat"; conversation: ConversationSummary };

/** Row with its main action and, on hover or focus, its two secondary actions. */
function Row({ label, active, busy, onOpen, actions }: {
  label: string;
  active: boolean;
  busy?: string;
  onOpen: () => void;
  actions?: { icon: string; label: string; onClick: () => void }[];
}) {
  return (
    <li className="taff-row" data-active={active || undefined}>
      <button type="button" className="taff-row__open" aria-current={active || undefined} onClick={onOpen}>
        <span>{label}</span>
        {busy && <span className="taff-row__busy" role="status" aria-label={busy} />}
      </button>
      {actions?.map((action) => (
        <button key={action.label} type="button" className="taff-row__action" title={action.label}
          aria-label={`${action.label} : ${label}`} onClick={action.onClick}>
          <Icon icon={action.icon} width={14} height={14} />
        </button>
      ))}
    </li>
  );
}

export function Sidebar({ home, spacePath, page, chat, onOpenSpace, onOpenPage, onNewChat, onOpenChat, projectActions }: {
  home: TaffHome;
  spacePath: string;
  /** Open sidebar page, or null while a space is shown. */
  page: string | null;
  chat: SpaceChat;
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
  const t = useText(SPACES_TEXT);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const close = () => setDialog(null);
  const then = (action: Promise<void>) => action.then(close);
  const activeChat = chat.boot?.activeConversation.id;
  return (
    <nav className="taff-side" aria-label="Claake Taff">
      <button type="button" className="taff-btn taff-btn--main" onClick={onNewChat}>
        <Icon icon="solar:pen-new-square-linear" width={16} height={16} />
        {t.newChat}
      </button>

      <header>
        <h2>{t.projects}</h2>
        <button type="button" title={t.newProject} aria-label={t.newProject} onClick={() => setDialog({ kind: "new-project" })}>
          <Icon icon="solar:add-circle-linear" width={17} height={17} />
        </button>
      </header>
      <ul>
        <Row label={t.noProject} active={!page && spacePath === home.freePath} onOpen={() => onOpenSpace(home.freePath)} />
        {home.projects.map((project) => (
          <Row key={project.id} label={project.name} active={!page && spacePath === project.path}
            onOpen={() => onOpenSpace(project.path)}
            actions={[
              { icon: "solar:pen-linear", label: t.rename, onClick: () => setDialog({ kind: "rename-project", project }) },
              { icon: "solar:archive-linear", label: t.archive, onClick: () => setDialog({ kind: "archive-project", project }) },
            ]} />
        ))}
      </ul>

      <header><h2>{t.conversations}</h2></header>
      <ul className="taff-side__chats">
        {chat.boot?.conversations.map((conversation) => (
          <Row key={conversation.id} label={conversation.title} active={!page && conversation.id === activeChat}
            busy={chat.running.has(conversation.id) ? t.working : undefined}
            onOpen={() => onOpenChat(conversation.id)}
            actions={[
              { icon: "solar:pen-linear", label: t.rename, onClick: () => setDialog({ kind: "rename-chat", conversation }) },
              { icon: "solar:trash-bin-trash-linear", label: t.remove, onClick: () => setDialog({ kind: "remove-chat", conversation }) },
            ]} />
        ))}
      </ul>

      <footer>
        {[...APP_PAGES.map(({ id, icon, label }) => ({ id, icon, label: label })),
          { id: "settings", icon: "solar:settings-linear", label: { fr: SPACES_TEXT.fr.settings, en: SPACES_TEXT.en.settings } }]
          .map((item) => <PageLink key={item.id} item={item} active={page === item.id} onOpen={() => onOpenPage(item.id)} />)}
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

function PageLink({ item, active, onOpen }: {
  item: { icon: string; label: { fr: string; en: string } };
  active: boolean;
  onOpen: () => void;
}) {
  const label = useText(item.label);
  return (
    <button type="button" className="taff-side__page" aria-current={active || undefined} onClick={onOpen}>
      <Icon icon={item.icon} width={17} height={17} />
      {label}
    </button>
  );
}
