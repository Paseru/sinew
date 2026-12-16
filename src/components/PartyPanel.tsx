import { useMemo, useState } from "react";
import { Icon } from "@iconify/react";
import {
  MAX_PARTY_CONFLICT_CHARS,
  MAX_PARTY_MEMBERS,
  MAX_PARTY_MESSAGE_CHARS,
  canPublishToParty,
  formatPartyBannerSummary,
  remainingPartySlots,
  sortFriendsForLobby,
  type PartyFriend,
  type PartyHarness,
  type PartyMessageKind,
  type PartyStateView,
} from "../lib/party";

const KIND_OPTIONS: { value: PartyMessageKind; label: string }[] = [
  { value: "chat", label: "Chat" },
  { value: "intent", label: "Intention" },
  { value: "claim", label: "Verrou fichier" },
  { value: "contract", label: "Contrat API" },
  { value: "question", label: "Question" },
  { value: "conflict", label: "Conflit" },
  { value: "sync", label: "Sync Git" },
];

type BannerProps = {
  state: PartyStateView | null;
  surface: PartyHarness;
  lastAgentExcerpt: string | null;
  onOpenPanel: () => void;
  onToggleShareContext: (enabled: boolean) => void;
  onSendAgentExcerpt: (excerpt: string) => void;
  onLeave: () => void;
};

/** Compact banner shown at the top of BOTH Classic and RLM chats while in a Party. */
export function PartyBanner({
  state,
  surface,
  lastAgentExcerpt,
  onOpenPanel,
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
        <Icon icon="solar:users-group-rounded-linear" width={14} height={14} />
        <span>{summary}</span>
      </div>
      <div className="party-banner__actions">
        <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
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
            className="party-banner__btn party-banner__btn--primary"
            onClick={() => onSendAgentExcerpt(lastAgentExcerpt)}
            title="Envoyer un extrait borné de la dernière réponse de ton agent au chat commun"
          >
            Envoyer au chat commun
          </button>
        )}
        <button type="button" className="party-banner__btn" onClick={onOpenPanel}>
          Chat commun ({state.messages.length})
        </button>
        <button type="button" className="party-banner__btn" onClick={onLeave}>
          Quitter
        </button>
      </div>
    </div>
  );
}

type PanelProps = {
  open: boolean;
  surface: PartyHarness;
  state: PartyStateView | null;
  friends: PartyFriend[];
  error: string | null;
  lastAgentExcerpt: string | null;
  onClose: () => void;
  onCreateParty: (slug: string) => void;
  onAddFriend: (login: string) => void;
  onInviteFriend: (login: string) => void;
  onPostMessage: (kind: PartyMessageKind, body: string, claimedFiles: string[], fromAgentDraft: boolean) => void;
  onCreateWorktree: () => void;
  onLeave: () => void;
};

/** Xbox-360 style Friends & Party drawer + Shared Party Chat (up to 4 members). */
export function PartyPanel({
  open,
  surface,
  state,
  friends,
  error,
  lastAgentExcerpt,
  onClose,
  onCreateParty,
  onAddFriend,
  onInviteFriend,
  onPostMessage,
  onCreateWorktree,
  onLeave,
}: PanelProps) {
  const [tab, setTab] = useState<"chat" | "friends">("chat");
  const [slugInput, setSlugInput] = useState("feature");
  const [friendInput, setFriendInput] = useState("");
  const [msgKind, setMsgKind] = useState<PartyMessageKind>("chat");
  const [msgBody, setMsgBody] = useState("");
  const [claimInput, setClaimInput] = useState("");

  const sortedFriends = useMemo(() => sortFriendsForLobby(friends), [friends]);
  if (!open) return null;

  const slotsLeft = state ? remainingPartySlots(state) : MAX_PARTY_MEMBERS;
  const maxLen = msgKind === "conflict" ? MAX_PARTY_CONFLICT_CHARS : MAX_PARTY_MESSAGE_CHARS;
  const publishCheck = state ? canPublishToParty(state, msgKind, msgBody) : { ok: false as const, reason: "Crée d'abord une Party." };

  const submitMessage = () => {
    if (!publishCheck.ok) return;
    const files = claimInput
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    onPostMessage(msgKind, msgBody, files, false);
    setMsgBody("");
    setClaimInput("");
  };

  return (
    <div className="party-overlay" onClick={onClose}>
      <aside className="party-drawer" onClick={(e) => e.stopPropagation()} aria-label="Party Claake">
        <div className="party-drawer__head">
          <div className="party-drawer__title">
            Party Claake ({state?.active ? `${state.members.length}/${MAX_PARTY_MEMBERS}` : "hors partie"})
          </div>
          <button type="button" className="party-banner__btn" onClick={onClose}>
            Fermer
          </button>
        </div>

        <div className="party-drawer__tabs">
          <button
            type="button"
            className="party-drawer__tab"
            data-active={tab === "chat"}
            onClick={() => setTab("chat")}
          >
            Chat commun
          </button>
          <button
            type="button"
            className="party-drawer__tab"
            data-active={tab === "friends"}
            onClick={() => setTab("friends")}
          >
            Amis & Escouade ({slotsLeft} places)
          </button>
        </div>

        {error && <div className="party-error" role="alert">{error}</div>}

        {!state?.active && (
          <div className="party-input-row">
            <input
              className="party-input"
              value={slugInput}
              onChange={(e) => setSlugInput(e.target.value)}
              placeholder="Nom de la session (ex. auth)"
            />
            <button
              type="button"
              className="party-banner__btn party-banner__btn--primary"
              onClick={() => onCreateParty(slugInput)}
            >
              Créer ({surface === "rlm" ? "RLM" : "Classic"})
            </button>
          </div>
        )}

        {tab === "friends" ? (
          <div className="party-section">
            <div className="party-input-row">
              <input
                className="party-input"
                value={friendInput}
                onChange={(e) => setFriendInput(e.target.value)}
                placeholder="Ajouter un ami (@pseudo GitHub)"
              />
              <button
                type="button"
                className="party-banner__btn"
                onClick={() => {
                  if (!friendInput.trim()) return;
                  onAddFriend(friendInput.trim());
                  setFriendInput("");
                }}
              >
                Ajouter
              </button>
            </div>

            {state?.active && (
              <>
                <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.75 }}>
                  Dans la Party ({state.members.length}/{MAX_PARTY_MEMBERS}) · branche {state.integrationBranch ?? `party/${state.slug}`}
                </div>
                {state.members.map((m) => (
                  <div className="party-row" key={m.login}>
                    <div>
                      <strong>@{m.login}</strong> {m.isHost ? "★" : ""}
                      <div style={{ fontSize: 11, opacity: 0.7 }}>
                        {m.harness.toUpperCase()} · {m.branch}
                      </div>
                    </div>
                  </div>
                ))}
                <div className="party-input-row">
                  <button type="button" className="party-banner__btn" onClick={onCreateWorktree}>
                    Créer ma copie de branche
                  </button>
                  <button type="button" className="party-banner__btn" onClick={onLeave}>
                    Quitter la Party
                  </button>
                </div>
              </>
            )}

            <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.75, marginTop: 6 }}>
              Liste d&apos;amis
            </div>
            {sortedFriends.length === 0 ? (
              <div style={{ fontSize: 12, opacity: 0.65 }}>
                Aucun ami ajouté. Ajoute un contributeur par pseudo GitHub.
              </div>
            ) : (
              sortedFriends.map((f) => {
                const alreadyIn = Boolean(state?.members.some((m) => m.login === f.login));
                return (
                  <div className="party-row" key={f.login}>
                    <div>
                      <strong>@{f.login}</strong>{" "}
                      {f.sameRepo && <span className="party-pill party-pill--same">Même repo</span>}
                    </div>
                    <button
                      type="button"
                      className="party-banner__btn"
                      disabled={!state?.active || slotsLeft <= 0 || alreadyIn}
                      onClick={() => onInviteFriend(f.login)}
                    >
                      {alreadyIn ? "Dans la Party" : "Inviter"}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <div className="party-section">
            <div className="party-chat-feed">
              {!state?.active || state.messages.length === 0 ? (
                <div style={{ fontSize: 12, opacity: 0.65 }}>
                  Le chat commun est vide. Rien n&apos;est envoyé aux autres agents tant que tu ne cliques pas « Envoyer au chat commun ».
                </div>
              ) : (
                state.messages.map((m) => (
                  <div className="party-msg" key={m.id}>
                    <div className="party-msg__meta">
                      <span>@{m.senderLogin}</span>
                      <span className="party-msg__kind">{m.kind}</span>
                    </div>
                    <div>{m.body}</div>
                    {m.claimedFiles.length > 0 && (
                      <div style={{ fontSize: 11, opacity: 0.7 }}>
                        Fichiers : {m.claimedFiles.join(", ")}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>

            {state?.active && (
              <div className="party-composer">
                <div className="party-input-row">
                  <select
                    className="party-input"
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
                    className="party-input"
                    value={claimInput}
                    onChange={(e) => setClaimInput(e.target.value)}
                    placeholder="Fichiers (opt., séparés par ,)"
                  />
                </div>
                <textarea
                  value={msgBody}
                  onChange={(e) => setMsgBody(e.target.value)}
                  placeholder="Résumé court pour le groupe (secrets expurgés automatiquement)…"
                />
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                  <span style={{ fontSize: 11, opacity: 0.7 }}>
                    {Array.from(msgBody.trim()).length}/{maxLen}
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    {lastAgentExcerpt && (
                      <button
                        type="button"
                        className="party-banner__btn"
                        onClick={() => setMsgBody(lastAgentExcerpt.slice(0, maxLen))}
                      >
                        Reprendre mon agent
                      </button>
                    )}
                    <button
                      type="button"
                      className="party-banner__btn party-banner__btn--primary"
                      disabled={!publishCheck.ok}
                      onClick={submitMessage}
                    >
                      Envoyer au chat commun
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
