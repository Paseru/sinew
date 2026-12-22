import { useEffect, useState, type ReactNode } from "react";
import type { Creation, TaffHome } from "../protocol/types";
import type { Remote } from "../state";
import { ConnectionBanner, NavBar, NavButton, Spinner, conversationTitle, relativeTime } from "../ui/common";
import { Icon, type IconName } from "../ui/Icon";
import { useEdgeSwipe, useStack } from "../ui/stack";
import { ChatScreen } from "./Chat";
import { SwipeRow } from "./Home";
import { SettingsScreen } from "./Settings";
import "./taff.css";

type Route = { kind: "home" } | { kind: "space"; path: string; name: string } | { kind: "chat"; claaky: boolean } | { kind: "settings" };

/** Claake Taff on the phone: Claaky, the projects, the research, the discussions of the Mac. */
export function TaffTab({ remote, active, onBar }: { remote: Remote; active: boolean; onBar(hidden: boolean): void }) {
  const stack = useStack<Route>({ kind: "home" });
  const { taff } = remote;
  const top = stack.top;
  const back = () => {
    if (top.kind === "chat") {
      void remote.actions.loadTaff();
      window.setTimeout(remote.actions.closeConversation, 320);
    }
    stack.pop();
  };
  const swipe = useEdgeSwipe(stack.routes.length > 1 && !stack.leaving, back);
  useEffect(() => onBar(top.kind !== "home"), [top.kind]);

  const openClaaky = () => {
    if (!taff) return;
    void remote.actions.openLink(taff.companion.spacePath, taff.companion.conversation);
    if (taff.companion.unread) void remote.actions.taffSeen();
    stack.push({ kind: "chat", claaky: true });
  };
  // A tapped notification already opened the conversation: show it.
  useEffect(() => {
    if (!active || !remote.inTaff || remote.currentId === null || top.kind === "chat") return;
    stack.push({ kind: "chat", claaky: remote.currentId === taff?.companion.conversation });
  }, [active, remote.inTaff, remote.currentId]);

  return (
    <div className="stack taff" {...swipe.handlers}>
      {stack.routes.map(({ key, route }, index) => {
        const depth = stack.depth(index);
        const isTop = index === stack.routes.length - 1;
        return (
          <div key={key} className={index ? "stack__screen stack__screen--pushed" : "stack__screen"} data-depth={depth === "hidden" ? "behind" : depth} hidden={depth === "hidden"}
            style={isTop && index > 0 && swipe.offset ? { transform: `translateX(${swipe.offset}px)`, transition: "none" } : undefined}>
            {route.kind === "home" && (
              <Home remote={remote} taff={taff} onClaaky={openClaaky} onSettings={() => stack.push({ kind: "settings" })}
                onSpace={(path, name) => {
                  void remote.actions.selectWorkspace(path);
                  stack.push({ kind: "space", path, name });
                }} />
            )}
            {route.kind === "space" && (
              <Space remote={remote} path={route.path} name={route.name} onBack={back} onChat={() => stack.push({ kind: "chat", claaky: false })} />
            )}
            {route.kind === "chat" && <ChatScreen remote={remote} onBack={back} simple={route.claaky ? "claaky" : "project"} />}
            {route.kind === "settings" && <SettingsScreen remote={remote} onBack={back} />}
          </div>
        );
      })}
    </div>
  );
}

function Row({ icon, tone = "mode", title, detail, end, onClick }: { icon: IconName; tone?: string; title: string; detail?: string; end?: ReactNode; onClick(): void }) {
  return (
    <button type="button" className="row" onClick={onClick}>
      <span className="row__icon" data-tone={tone}><Icon name={icon} size={18} /></span>
      <span className="row__text">
        <strong>{title}</strong>
        {detail && <span>{detail}</span>}
      </span>
      {end ?? <span className="row__chevron"><Icon name="chevron" size={16} /></span>}
    </button>
  );
}

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="group">
    <h2 className="group__title">{title}</h2>
    <div className="group__body">{children}</div>
  </section>
);

function Home({ remote, taff, onClaaky, onSpace, onSettings }: {
  remote: Remote;
  taff: TaffHome | null;
  onClaaky(): void;
  onSpace(path: string, name: string): void;
  onSettings(): void;
}) {
  const [scrolled, setScrolled] = useState(false);
  const projects = (kind: "everyday" | "research") => taff?.home.projects.filter((project) => project.kind === kind) ?? [];
  return (
    <div className="screen">
      <NavBar title="Taff" showTitle={scrolled} left={<NavButton icon="gear" label="Réglages" onClick={onSettings} />} />
      <div className="scroll" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 40)}>
        <h1 className="large-title">Taff</h1>
        <ConnectionBanner connection={remote.connection} />
        {!taff && remote.synced && (
          <div className="empty">
            <Icon name="laptop" size={34} stroke={1.5} />
            <strong>Mets Claake à jour sur ton ordinateur</strong>
            <span>Cette version ne connaît pas encore Taff.</span>
          </div>
        )}
        {taff && (
          <>
            <button type="button" className="claaky-card" onClick={onClaaky}>
              <i aria-hidden="true" />
              <span>
                <strong>Claaky</strong>
                <span>{taff.companion.unread ? "J'ai quelque chose à te dire." : "Demande-moi quelque chose, ou délègue."}</span>
              </span>
              {taff.companion.unread && <em>Nouveau</em>}
            </button>
            <Group title="Projets">
              <Row icon="bubble" title="Sans projet" detail="Questions et demandes rapides" onClick={() => onSpace(taff.home.freePath, "Sans projet")} />
              {projects("everyday").map((project) => (
                <Row key={project.id} icon="folder" tone="folder" title={project.name} onClick={() => onSpace(project.path, project.name)} />
              ))}
            </Group>
            <Group title="Recherche">
              <Row icon="search" title="Questions rapides" detail="IA et logiciel, avec les sources" onClick={() => onSpace(taff.home.researchPath, "Questions rapides")} />
              {projects("research").map((project) => (
                <Row key={project.id} icon="folder" tone="folder" title={project.name} onClick={() => onSpace(project.path, project.name)} />
              ))}
            </Group>
            {taff.rooms.length > 0 && (
              <Group title="Discussions">
                {taff.rooms.map((room) => (
                  <Row key={room.id} icon="users" title={room.name} onClick={() => window.open(room.link, "_blank")}
                    detail={room.last ? `${room.last.mine ? "Toi" : room.last.name} : ${room.last.kind === "joined" ? "a rejoint" : room.last.text}` : "Aucun message"}
                    end={room.unread > 0 ? <span className="badge">{room.unread}</span> : undefined} />
                ))}
              </Group>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function Space({ remote, path, name, onBack, onChat }: { remote: Remote; path: string; name: string; onBack(): void; onChat(): void }) {
  const [creations, setCreations] = useState<Creation[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const ready = remote.workspacePath === path && remote.synced;
  const running = new Set(remote.activeTurns.map((turn) => turn.conversationId));
  useEffect(() => {
    if (ready) void remote.actions.creations().then(setCreations);
  }, [ready, remote.activeTurns.length]);

  const open = (id: string) => {
    void remote.actions.openConversation(id);
    onChat();
  };
  const create = async () => {
    setBusy("new");
    if (await remote.actions.createConversation("classic")) onChat();
    setBusy(null);
  };
  const openCreation = async (creation: Creation) => {
    // Opened during the tap: iOS blocks a window that opens after a wait.
    const page = window.open("", "_blank");
    setBusy(creation.path);
    const link = await remote.actions.creationLink(creation.path);
    setBusy(null);
    if (link && page) page.location.href = link;
    else if (link) location.href = link;
    else page?.close();
  };

  return (
    <div className="screen">
      <NavBar title={name} left={<NavButton icon="back" label="Retour" onClick={onBack} />}
        right={busy === "new" ? <Spinner /> : <NavButton icon="plus" label="Nouvelle conversation" disabled={!ready} onClick={() => void create()} />} />
      <div className="scroll">
        <h1 className="large-title">{name}</h1>
        <ConnectionBanner connection={remote.connection} />
        {!ready && <div className="empty"><Spinner /></div>}
        {ready && remote.conversations.length > 0 && (
          <Group title="Conversations">
            {remote.conversations.map((conversation) => (
              <SwipeRow key={conversation.id} onDelete={() => void remote.actions.deleteConversation(conversation.id)}>
                <Row icon="bubble" tone="chat" title={conversationTitle(conversation.title)}
                  detail={running.has(conversation.id) ? "Claaky travaille…" : relativeTime(conversation.updatedAtMs)}
                  end={running.has(conversation.id) ? <Spinner size={16} /> : undefined} onClick={() => open(conversation.id)} />
              </SwipeRow>
            ))}
          </Group>
        )}
        {ready && creations.length > 0 && (
          <Group title="Créations">
            {creations.map((creation) => (
              <Row key={creation.path} icon="doc" title={creation.kind === "page" ? creation.name.replace(/\.html?$/i, "") : creation.name}
                detail={relativeTime(creation.modifiedMs)} end={busy === creation.path ? <Spinner size={16} /> : undefined} onClick={() => void openCreation(creation)} />
            ))}
          </Group>
        )}
      </div>
    </div>
  );
}
