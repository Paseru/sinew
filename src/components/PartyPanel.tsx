import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import { BlobAvatar, shortRelativeTime } from "./BlobAvatar";
import {
  MAX_PARTY_CONFLICT_CHARS,
  MAX_PARTY_MEMBERS,
  MAX_PARTY_MESSAGE_CHARS,
  agentOriginBadge,
  canPublishToParty,
  formatPartyBannerSummary,
  friendInviteAction,
  harnessTag,
  inviteMinutesLeft,
  isSameRepoInvite,
  remainingPartySlots,
  seenByOthers,
  sortFriendsForLobby,
  type PartyConnection,
  type PartyFriend,
  type PartyHarness,
  type PartyInvite,
  type PartyMessageKind,
  type PartyMessageView,
  type PartyPresenceStatus,
  type PartyStateView,
} from "../lib/party";

const CONNECTION_LABEL: Record<PartyConnection, string> = {
  connected: "Connecté",
  connecting: "Connexion…",
  offline: "Hors ligne",
  denied: "Accès refusé",
};

const KIND_OPTIONS: { value: PartyMessageKind; label: string }[] = [
  { value: "chat", label: "Chat" },
  { value: "intent", label: "Intention" },
  { value: "claim", label: "Verrou" },
  { value: "contract", label: "Contrat" },
  { value: "question", label: "Question" },
  { value: "conflict", label: "Conflit" },
  { value: "sync", label: "Sync Git" },
];

type BannerProps = {
  state: PartyStateView | null;
  surface: PartyHarness;
  lastAgentExcerpt: string | null;
  onOpenCenter: () => void;
  onToggleShareContext: (enabled: boolean) => void;
  onSendAgentExcerpt: (excerpt: string) => void;
  onLeave: () => void;
};

/** Compact soft banner shown at the top of BOTH Classic and RLM chats while in a Party. */
export function PartyBanner({
  state,
  surface,
  lastAgentExcerpt,
  onOpenCenter,
  onToggleShareContext,
  onSendAgentExcerpt,
  onLeave,
}: BannerProps) {
  if (!state) return null;
  const summary = formatPartyBannerSummary(state, surface);
  if (!summary) return null;

  return (
    <div className="party-banner" role="region" aria-label="Party active">
      <div className="party-banner__info">
        <Icon icon="solar:users-group-rounded-bold-duotone" width={15} height={15} />
        <span>{summary}</span>
      </div>
      <div className="party-banner__actions">
        <label className="party-banner__toggle">
          <input
            type="checkbox"
            checked={state.shareContextWithAgent}
            onChange={(e) => onToggleShareContext(e.target.checked)}
          />
          <span>Contexte agent</span>
        </label>
        {lastAgentExcerpt && (
          <button
            type="button"
            className="party-btn party-btn--sm party-btn--primary"
            onClick={() => onSendAgentExcerpt(lastAgentExcerpt)}
            title="Envoyer la synthèse de ton agent au chat commun"
          >
            Envoyer au chat commun
          </button>
        )}
        <button type="button" className="party-btn party-btn--sm" onClick={onOpenCenter}>
          Party ({state.messages.length})
        </button>
        <button type="button" className="party-btn party-btn--sm party-btn--danger" onClick={onLeave}>
          Quitter
        </button>
      </div>
    </div>
  );
}

type BladeTab = "party" | "friends" | "chat" | "session";

type CenterViewProps = {
  surface: PartyHarness;
  state: PartyStateView | null;
  friends: PartyFriend[];
  invites: PartyInvite[];
  onRespondInvite: (inviteId: string, accept: boolean) => void;
  onAcceptFriend: (friendId: string) => void;
  myLogin: string | null;
  myPresence: PartyPresenceStatus;
  error: string | null;
  lastAgentExcerpt: string | null;
  onDockSide: () => void;
  onOpenSettings: () => void;
  onCreateParty: (slug: string) => void;
  onAddFriend: (login: string) => void;
  onInviteFriend: (login: string) => void;
  onPostMessage: (
    kind: PartyMessageKind,
    body: string,
    claimedFiles: string[],
    fromAgentDraft: boolean,
  ) => void;
  onCreateWorktree: () => void;
  onLeave: () => void;
  onActWithAgent?: (message: PartyMessageView) => void;
  onChatTabVisible?: (visible: boolean) => void;
};

function formatClock(date: Date): string {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/**
 * Claake Party center view — Xbox 360 Party Guide structure rendered in the
 * exact Soft-UI DA of Claake's chat selector (BlobAvatar, .conv-row lists,
 * .chat-surface-tabs pill switcher, floating .composer__box).
 */
type InviteToastProps = {
  invite: PartyInvite;
  onView: () => void;
  onClose: () => void;
};

export function PartyInviteToast({ invite, onView, onClose }: InviteToastProps) {
  return (
    <div className="ticket-toast party-invite-toast" role="status">
      <span>
        @{invite.fromLogin} t&apos;invite dans la Party « {invite.slug} »
      </span>
      <button type="button" className="party-btn party-btn--sm party-btn--primary" onClick={onView}>
        Voir
      </button>
      <button type="button" className="party-btn party-btn--sm" onClick={onClose}>
        Fermer
      </button>
    </div>
  );
}

export function PartyCenterView({
  surface,
  state,
  friends,
  invites,
  onRespondInvite,
  onAcceptFriend,
  myLogin,
  myPresence,
  error,
  lastAgentExcerpt,
  onDockSide,
  onOpenSettings,
  onCreateParty,
  onAddFriend,
  onInviteFriend,
  onPostMessage,
  onCreateWorktree,
  onLeave,
  onActWithAgent,
  onChatTabVisible,
}: CenterViewProps) {
  const [bladeTab, setBladeTab] = useState<BladeTab>("party");
  const prevActiveRef = useRef(Boolean(state?.active));
  const [slugInput, setSlugInput] = useState("feature");
  const [friendInput, setFriendInput] = useState("");
  const [msgKind, setMsgKind] = useState<PartyMessageKind>("chat");
  const [msgBody, setMsgBody] = useState("");
  const [agentDraft, setAgentDraft] = useState<string | null>(null);
  const [claimInput, setClaimInput] = useState("");
  const [clock, setClock] = useState(() => formatClock(new Date()));
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => {
      setClock(formatClock(new Date()));
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Automatically open the shared Party Chat as soon as a Party is launched.
  useEffect(() => {
    const isNowActive = Boolean(state?.active);
    if (!prevActiveRef.current && isNowActive) {
      setBladeTab("chat");
    }
    prevActiveRef.current = isNowActive;
  }, [state?.active]);

  // Strict read receipt visibility: only true when actually viewing the Chat commun tab.
  useEffect(() => {
    onChatTabVisible?.(bladeTab === "chat");
    return () => onChatTabVisible?.(false);
  }, [bladeTab, onChatTabVisible]);

  const sortedFriends = useMemo(() => sortFriendsForLobby(friends), [friends]);
  const slotsLeft = state ? remainingPartySlots(state) : MAX_PARTY_MEMBERS;
  const maxLen = msgKind === "conflict" ? MAX_PARTY_CONFLICT_CHARS : MAX_PARTY_MESSAGE_CHARS;
  const publishCheck = state
    ? canPublishToParty(state, msgKind, msgBody)
    : { ok: false as const, reason: "Crée d'abord une Party." };

  const localUser = (myLogin ?? state?.members[0]?.login ?? "claake").toLowerCase();
  const memberCount = state?.active ? state.members.length : 0;

  const submitMessage = () => {
    if (!publishCheck.ok) return;
    const files = claimInput
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    // Approved only when the user sends the agent draft unchanged; any edit makes it their own text.
    onPostMessage(msgKind, msgBody, files, agentDraft !== null && msgBody === agentDraft);
    setAgentDraft(null);
    setMsgBody("");
    setClaimInput("");
  };

  return (
    <div className="xblade-stage">
      <div className="xblade-shell">
        {/* Top bar: Claake Party | Centered BlobAvatar | Clock */}
        <div className="xblade-topbar">
          <span className="xblade-topbar__title">
            <span className="party-titlebar-dot" data-status={myPresence} />
            <span>{state?.active ? `Party · ${state.slug}` : "Claake Party"}</span>
          </span>
          <span className="xblade-topbar__avatar" title={`@${localUser}`}>
            <BlobAvatar seed={localUser} size={24} />
            <span className="xblade-topbar__avatar-dot" data-status={myPresence} />
          </span>
          <span className="xblade-topbar__clock">{clock}</span>
        </div>

        {/* Main Soft-UI Floating Card */}
        <div className="xblade-card">
          {/* Segmented Pill Tabs (1-to-1 match with ChatSurfaceTabs) */}
          <div className="xblade-tabs-bar">
            <div className="xblade-tabs" role="tablist" aria-label="Navigation Party">
              <button
                type="button"
                role="tab"
                aria-selected={bladeTab === "party"}
                className="xblade-tab"
                data-active={bladeTab === "party"}
                onClick={() => setBladeTab("party")}
              >
                <Icon icon="solar:users-group-rounded-bold-duotone" width={14} height={14} />
                <span>Party</span>
                <span className="xblade-tab__count">{memberCount}/{MAX_PARTY_MEMBERS}</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={bladeTab === "friends"}
                className="xblade-tab"
                data-active={bladeTab === "friends"}
                onClick={() => setBladeTab("friends")}
              >
                <Icon icon="solar:user-bold-duotone" width={14} height={14} />
                <span>Amis</span>
                <span className="xblade-tab__count">{sortedFriends.length}</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={bladeTab === "chat"}
                className="xblade-tab"
                data-active={bladeTab === "chat"}
                onClick={() => setBladeTab("chat")}
              >
                <Icon icon="solar:chat-square-code-bold-duotone" width={14} height={14} />
                <span>Chat commun</span>
                <span className="xblade-tab__count">{state?.messages.length ?? 0}</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={bladeTab === "session"}
                className="xblade-tab"
                data-active={bladeTab === "session"}
                onClick={() => setBladeTab("session")}
              >
                <Icon icon="solar:branching-paths-up-bold-duotone" width={14} height={14} />
                <span>Git</span>
              </button>
            </div>

            <button
              type="button"
              className="party-btn party-btn--sm"
              onClick={onDockSide}
              title="Mettre de côté (miniature flottante)"
            >
              <Icon icon="solar:pip-2-linear" width={13} height={13} />
              <span>Mettre de côté</span>
            </button>
          </div>

          {error && (
            <div className="xblade-error" role="alert">
              {error}
            </div>
          )}

          {/* Tab 1: Party Roster & Quick Actions (Soft .conv-row style) */}
          {bladeTab === "party" && (
            <div className="xblade-body">
              {invites.map((invite) => {
                const sameRepo = isSameRepoInvite(invite, state);
                return (
                  <div className="xblade-invite" key={invite.id}>
                    <span className="xblade-player-avatar">
                      <BlobAvatar seed={invite.fromLogin} size={24} />
                    </span>
                    <span className="xblade-player-text">
                      <span className="xblade-invite__title">
                        @{invite.fromLogin} t&apos;invite dans la Party « {invite.slug} »
                      </span>
                      <span className="xblade-activity">
                        {sameRepo
                          ? `Expire dans ${inviteMinutesLeft(invite, nowMs)} min`
                          : "Ouvre le même dépôt (même remote origin) pour rejoindre"}
                      </span>
                    </span>
                    <span className="xblade-row-end">
                      <button
                        type="button"
                        className="party-btn party-btn--sm party-btn--primary"
                        disabled={!sameRepo}
                        onClick={() => onRespondInvite(invite.id, true)}
                      >
                        Accepter
                      </button>
                      <button
                        type="button"
                        className="party-btn party-btn--sm"
                        onClick={() => onRespondInvite(invite.id, false)}
                      >
                        Refuser
                      </button>
                    </span>
                  </div>
                );
              })}

              {state && (state.active || state.connection === "denied") && (
                <div className="xblade-connection" data-status={state.connection}>
                  <span className="xblade-connection__label">{CONNECTION_LABEL[state.connection]}</span>
                  {state.active && !state.keyReady && (
                    <span className="xblade-activity">Échange des clés de chiffrement…</span>
                  )}
                </div>
              )}

              {!state?.active ? (
                <>
                  <div className="xblade-inline-form">
                    <input
                      className="xblade-input"
                      value={slugInput}
                      onChange={(e) => setSlugInput(e.target.value)}
                      placeholder="Nom de la Party (ex. auth-refactor)"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") onCreateParty(slugInput);
                      }}
                    />
                    <button
                      type="button"
                      className="party-btn party-btn--primary"
                      onClick={() => onCreateParty(slugInput)}
                    >
                      Lancer ({harnessTag(surface)})
                    </button>
                  </div>

                  <button
                    type="button"
                    className="xblade-action"
                    data-primary="true"
                    onClick={() => onCreateParty(slugInput)}
                  >
                    <span className="xblade-action__left">
                      <span className="xblade-action__icon">
                        <Icon icon="solar:users-group-rounded-bold-duotone" width={15} height={15} />
                      </span>
                      <span>Démarrer une Party (max {MAX_PARTY_MEMBERS} joueurs)</span>
                    </span>
                    <span className="xblade-action__sub">Ouvre le chat automatiquement</span>
                  </button>

                  <button
                    type="button"
                    className="xblade-action"
                    onClick={() => setBladeTab("friends")}
                  >
                    <span className="xblade-action__left">
                      <span className="xblade-action__icon">
                        <Icon icon="solar:user-plus-linear" width={14} height={14} />
                      </span>
                      <span>Liste d&apos;amis ({sortedFriends.length})</span>
                    </span>
                    <span className="xblade-action__sub">Ajouter ou inviter</span>
                  </button>

                  <button type="button" className="xblade-action" onClick={onOpenSettings}>
                    <span className="xblade-action__left">
                      <span className="xblade-action__icon">
                        <Icon icon="solar:settings-linear" width={14} height={14} />
                      </span>
                      <span>Options de Party</span>
                    </span>
                    <span className="xblade-action__sub">Manuel · E2EE · Contexte borné</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="xblade-action"
                    data-primary="true"
                    disabled={slotsLeft <= 0}
                    onClick={() => setBladeTab("friends")}
                  >
                    <span className="xblade-action__left">
                      <span className="xblade-action__icon">
                        <Icon icon="solar:user-plus-bold-duotone" width={15} height={15} />
                      </span>
                      <span>
                        {slotsLeft > 0
                          ? `Inviter des amis dans la Party`
                          : `Party complète (${MAX_PARTY_MEMBERS}/${MAX_PARTY_MEMBERS})`}
                      </span>
                    </span>
                    <span className="xblade-action__sub">
                      {slotsLeft > 0 ? `${slotsLeft} ${slotsLeft > 1 ? "places" : "place"}` : "Max"}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="xblade-action"
                    onClick={() => setBladeTab("chat")}
                  >
                    <span className="xblade-action__left">
                      <span className="xblade-action__icon">
                        <Icon icon="solar:chat-square-code-linear" width={14} height={14} />
                      </span>
                      <span>Ouvrir le Chat commun</span>
                    </span>
                    <span className="xblade-action__sub">{state.messages.length} msg</span>
                  </button>

                  <button type="button" className="xblade-action" onClick={onOpenSettings}>
                    <span className="xblade-action__left">
                      <span className="xblade-action__icon">
                        <Icon icon="solar:settings-linear" width={14} height={14} />
                      </span>
                      <span>Options de Party</span>
                    </span>
                    <span className="xblade-action__sub">
                      {state.publishMode === "manual"
                        ? "Manuel"
                        : `Auto ${state.autoRepliesUsed}/${state.maxAutoReplies}`}{" "}
                      · Contexte {state.shareContextWithAgent ? "ON" : "OFF"}
                    </span>
                  </button>

                  <div className="xblade-section-kicker">
                    Joueurs dans la Party ({state.members.length}/{MAX_PARTY_MEMBERS})
                  </div>

                  {state.members.map((m) => {
                    const presence = m.presence ?? "online";
                    const isMe = m.login.toLowerCase() === localUser;
                    return (
                      <div
                        className="xblade-player-row"
                        key={m.login}
                        data-active={isMe ? "true" : "false"}
                      >
                        <span className="xblade-player-avatar">
                          <BlobAvatar seed={m.login} size={24} />
                          <span className="xblade-player-dot" data-status={presence} />
                        </span>

                        <span className="xblade-player-text">
                          <span className="xblade-player-line">
                            <span className="xblade-gamertag">@{m.login}</span>
                            <span
                              className="xblade-bubble__kind"
                              title={m.harness === "rlm" ? "RLM" : "Tool Calling"}
                            >
                              {harnessTag(m.harness)}
                            </span>
                            {m.isHost && (
                              <span className="xblade-host-star" title="Chef de Party">
                                <Icon icon="solar:crown-star-bold" width={12} height={12} />
                              </span>
                            )}
                          </span>
                          <span className="xblade-activity">{m.branch}</span>
                        </span>

                        <span className="xblade-row-end">
                          <span className="xblade-status-text" data-status={presence}>
                            {presence === "afk" ? "AFK" : presence === "offline" ? "hors ligne" : "en ligne"}
                          </span>
                        </span>
                      </div>
                    );
                  })}

                  {state.pendingInvites.map((p) => (
                    <div className="xblade-player-row" key={`invite-${p.login}`}>
                      <span className="xblade-player-avatar">
                        <BlobAvatar seed={p.login} size={24} />
                      </span>
                      <span className="xblade-player-text">
                        <span className="xblade-player-line">
                          <span className="xblade-gamertag">@{p.login}</span>
                          <span className="xblade-activity">· invitation envoyée</span>
                        </span>
                      </span>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}

          {/* Tab 2: Friends List (.conv-row + BlobAvatar) */}
          {bladeTab === "friends" && (
            <div className="xblade-body">
              <div className="xblade-inline-form">
                <input
                  className="xblade-input"
                  value={friendInput}
                  onChange={(e) => setFriendInput(e.target.value)}
                  placeholder="Ajouter un ami par pseudo GitHub (@login)"
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && friendInput.trim()) {
                      onAddFriend(friendInput.trim());
                      setFriendInput("");
                    }
                  }}
                />
                <button
                  type="button"
                  className="party-btn party-btn--primary"
                  onClick={() => {
                    if (!friendInput.trim()) return;
                    onAddFriend(friendInput.trim());
                    setFriendInput("");
                  }}
                >
                  Ajouter
                </button>
              </div>

              {sortedFriends.length === 0 ? (
                <div className="xblade-chat__empty" style={{ marginTop: 28 }}>
                  Aucun ami pour l&apos;instant. Ajoute le pseudo GitHub d&apos;un contributeur pour l&apos;inviter en cours de partie.
                </div>
              ) : (
                sortedFriends.map((f) => {
                  const action = friendInviteAction(f, state);
                  return (
                    <div className="xblade-player-row" key={f.login}>
                      <span className="xblade-player-avatar">
                        <BlobAvatar seed={f.login} size={24} />
                        <span
                          className="xblade-player-dot"
                          data-status={f.online ? "online" : "offline"}
                        />
                      </span>

                      <span className="xblade-player-text">
                        <span className="xblade-player-line">
                          <span className="xblade-gamertag">@{f.login}</span>
                          {f.sameRepo && <span className="xblade-same-tag">Même repo</span>}
                        </span>
                        <span className="xblade-activity">
                          {f.sameRepo ? "Sur le même dépôt" : f.online ? "En ligne" : "Hors ligne"}
                        </span>
                      </span>

                      <span className="xblade-row-end">
                        {f.status === "pending_in" ? (
                          <button
                            type="button"
                            className="party-btn party-btn--sm party-btn--primary"
                            onClick={() => onAcceptFriend(f.id)}
                          >
                            Accepter
                          </button>
                        ) : f.status === "pending_out" ? (
                          <button type="button" className="party-btn party-btn--sm" disabled>
                            Demande envoyée
                          </button>
                        ) : (
                          <button
                            type="button"
                            className={`party-btn party-btn--sm ${action === "invite" ? "party-btn--primary" : ""}`}
                            disabled={action !== "invite"}
                            onClick={() => {
                              onInviteFriend(f.login);
                              setBladeTab("party");
                            }}
                          >
                            {action === "member"
                              ? "Présent"
                              : action === "pending"
                                ? "Invitation envoyée"
                                : "Inviter"}
                          </button>
                        )}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Tab 3: Shared Party Chat (exact match to ChatPane + .composer__box) */}
          {bladeTab === "chat" && (
            <div className="xblade-chat">
              <div className="xblade-chat__feed">
                {!state?.active ? (
                  <div className="xblade-chat__empty">
                    Lance une Party dans l&apos;onglet <strong>Party</strong> pour ouvrir automatiquement le chat commun et un chat d&apos;agent.
                  </div>
                ) : state.messages.length === 0 ? (
                  <div className="xblade-chat__empty">
                    <strong>Chat commun de la Party</strong>
                    <br />
                    Partage ici la synthèse de ton agent, un contrat d&apos;API ou un verrou fichier. Les pastilles « Vu » n&apos;apparaissent que si le destinataire est en ligne sur cet onglet (jamais si AFK).
                  </div>
                ) : (
                  state.messages.map((m) => {
                    const readers = seenByOthers(m);
                    const mine = m.senderLogin.toLowerCase() === localUser;
                    const senderMember = state.members.find(
                      (member) => member.login.toLowerCase() === m.senderLogin.toLowerCase(),
                    );
                    const tag = harnessTag(senderMember?.harness ?? surface);
                    const agentBadge = agentOriginBadge(m.origin);
                    return (
                      <div
                        key={m.id}
                        className={`xblade-msg-row ${mine ? "xblade-msg-row--mine" : ""}`}
                      >
                        {!mine && <BlobAvatar seed={m.senderLogin} size={22} />}
                        <article className={`xblade-bubble ${mine ? "xblade-bubble--mine" : ""}`}>
                          <div className="xblade-bubble__head">
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <span className="xblade-bubble__author">@{m.senderLogin}</span>
                              <span
                                className="xblade-bubble__kind"
                                title={tag === "RLM" ? "RLM" : "Tool Calling"}
                              >
                                {tag}
                              </span>
                              {agentBadge && (
                                <span
                                  className="xblade-bubble__kind"
                                  data-testid="party-origin-badge"
                                  data-approved={agentBadge.approved}
                                >
                                  {agentBadge.label}
                                </span>
                              )}
                            </span>
                            <span>{shortRelativeTime(m.createdAtMs)}</span>
                          </div>
                          <div className="xblade-bubble__body">{m.body}</div>
                          {m.claimedFiles.length > 0 && (
                            <div className="xblade-bubble__files">
                              {m.claimedFiles.map((file) => (
                                <span className="xblade-bubble__file" key={file}>
                                  {file}
                                </span>
                              ))}
                            </div>
                          )}
                          {onActWithAgent && (
                            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
                              <button
                                type="button"
                                className="party-btn party-btn--sm"
                                onClick={() => onActWithAgent(m)}
                                title="Demander à ton agent local (Chat ou RLM) d'utiliser ces infos pour modifier ton code sur ta branche"
                              >
                                <Icon icon="solar:bolt-linear" width={12} height={12} />
                                <span>Agir avec mon agent</span>
                              </button>
                            </div>
                          )}
                          {readers.length > 0 && (
                            <div
                              className="xblade-seen-row"
                              title={`Vu par ${readers.map((r) => `@${r.login}`).join(", ")}`}
                            >
                              <span className="xblade-seen-label">Vu</span>
                              {readers.map((r) => (
                                <span
                                  className="xblade-seen-dot"
                                  key={r.login}
                                  aria-label={`Vu par @${r.login}`}
                                >
                                  {r.login.slice(0, 1).toUpperCase()}
                                </span>
                              ))}
                            </div>
                          )}
                        </article>
                      </div>
                    );
                  })
                )}
              </div>

              {state?.active && (
                <div className="xblade-composer-wrap">
                  <div className="xblade-composer">
                    <textarea
                      className="xblade-textarea"
                      value={msgBody}
                      onChange={(e) => setMsgBody(e.target.value)}
                      placeholder="Écrire au chat commun (secrets masqués automatiquement)…"
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && publishCheck.ok) {
                          e.preventDefault();
                          submitMessage();
                        }
                      }}
                    />
                    <div className="xblade-composer__row">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <select
                          className="xblade-select"
                          value={msgKind}
                          onChange={(e) => setMsgKind(e.target.value as PartyMessageKind)}
                        >
                          {KIND_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                        <input
                          className="xblade-input"
                          style={{ maxWidth: 190, fontSize: 11.5 }}
                          value={claimInput}
                          onChange={(e) => setClaimInput(e.target.value)}
                          placeholder="Fichiers (opt.)"
                        />
                        <span style={{ fontSize: 10.5, color: "var(--text-3)" }}>
                          {Array.from(msgBody.trim()).length}/{maxLen}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        {lastAgentExcerpt && (
                          <button
                            type="button"
                            className="party-btn party-btn--sm"
                            onClick={() => {
                              const draft = lastAgentExcerpt.slice(0, maxLen);
                              setMsgKind("intent");
                              setMsgBody(draft);
                              setAgentDraft(draft);
                            }}
                          >
                            Synthèse agent
                          </button>
                        )}
                        <button
                          type="button"
                          className="party-btn party-btn--sm party-btn--primary"
                          disabled={!publishCheck.ok}
                          onClick={submitMessage}
                        >
                          Envoyer
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Tab 4: Isolated Git Worktree */}
          {bladeTab === "session" && (
            <div className="xblade-body">
              <button
                type="button"
                className="xblade-action"
                data-primary="true"
                disabled={!state?.active}
                onClick={onCreateWorktree}
              >
                <span className="xblade-action__left">
                  <span className="xblade-action__icon">
                    <Icon icon="solar:branching-paths-up-bold-duotone" width={15} height={15} />
                  </span>
                  <span>Créer ma copie de branche isolée</span>
                </span>
                <span className="xblade-action__sub">
                  {state?.active ? `party/${state.slug}/${localUser}` : "Party inactive"}
                </span>
              </button>

              <button type="button" className="xblade-action" onClick={onOpenSettings}>
                <span className="xblade-action__left">
                  <span className="xblade-action__icon">
                    <Icon icon="solar:shield-check-linear" width={15} height={15} />
                  </span>
                  <span>Réglages Party &amp; garde-fous</span>
                </span>
                <span className="xblade-action__sub">Réglages → Party</span>
              </button>

              {state?.worktreePath && (
                <div className="xblade-player-row" data-active="true">
                  <span className="xblade-action__icon">
                    <Icon icon="solar:folder-with-files-linear" width={14} height={14} />
                  </span>
                  <span className="xblade-player-text">
                    <span className="xblade-gamertag">Worktree actif</span>
                    <span className="xblade-activity">{state.worktreePath}</span>
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Bottom Soft Pill Legend Bar (A / B / X / Y) */}
        <div className="xblade-footer">
          <div className="xblade-footer__group">
            <button
              type="button"
              className="xblade-legend-btn"
              onClick={() => setBladeTab(bladeTab === "chat" ? "party" : "chat")}
            >
              <span className="xblade-abxy xblade-abxy--a">A</span>
              <span>{bladeTab === "chat" ? "Joueurs" : "Chat commun"}</span>
            </button>
            <button type="button" className="xblade-legend-btn" onClick={onDockSide}>
              <span className="xblade-abxy xblade-abxy--b">B</span>
              <span>Mettre de côté</span>
            </button>
            <button
              type="button"
              className="xblade-legend-btn"
              disabled={!state?.active}
              onClick={onLeave}
            >
              <span className="xblade-abxy xblade-abxy--x">X</span>
              <span>Quitter</span>
            </button>
            <button type="button" className="xblade-legend-btn" onClick={onOpenSettings}>
              <span className="xblade-abxy xblade-abxy--y">Y</span>
              <span>Options</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

type PipProps = {
  state: PartyStateView | null;
  myPresence: PartyPresenceStatus;
  unreadCount: number;
  onRestore: () => void;
  onDismiss: () => void;
};

/** iPhone-style Picture-in-Picture floating card matching Soft-UI elevation. */
export function PartyPipCard({
  state,
  myPresence,
  unreadCount,
  onRestore,
  onDismiss,
}: PipProps) {
  if (!state?.active) return null;
  const last = state.messages[state.messages.length - 1];

  return (
    <div
      className="party-pip"
      role="button"
      tabIndex={0}
      onClick={onRestore}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onRestore();
        }
      }}
      title="Cliquer pour remettre la Party au centre"
    >
      <div className="party-pip__top">
        <div className="party-pip__title">
          <BlobAvatar seed={state.slug ?? "party"} size={20} />
          <span className="party-titlebar-dot" data-status={myPresence} />
          <span>
            Party · {state.slug} ({state.members.length}/{MAX_PARTY_MEMBERS})
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {unreadCount > 0 && <span className="party-pip__badge">+{unreadCount}</span>}
          <button
            type="button"
            className="party-btn party-btn--sm"
            onClick={(e) => {
              e.stopPropagation();
              onDismiss();
            }}
            aria-label="Masquer la miniature Party"
            title="Masquer"
          >
            ✕
          </button>
        </div>
      </div>
      <div className="party-pip__preview">
        {last ? `@${last.senderLogin} : ${last.body}` : "Party mise de côté — aucun « Vu » envoyé."}
      </div>
      <div className="party-pip__foot">
        <span>{myPresence === "afk" ? "AFK" : "En arrière-plan"}</span>
        <span className="party-pip__restore">Remettre au centre ↗</span>
      </div>
    </div>
  );
}
