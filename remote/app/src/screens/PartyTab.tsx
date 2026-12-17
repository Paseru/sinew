import { useEffect, useRef, useState } from "react";
import type { AskUser } from "../ask/api";
import {
  MOBILE_AFK_IDLE_MS,
  connectPartySocket,
  partyMobileApi,
  type MobileFriend,
  type MobileInvite,
  type MobilePartyMessage,
  type MobilePresence,
} from "../party/partyClient";

type Props = {
  user: AskUser;
  active: boolean;
};

/** Claake Mobile Party tab: Xbox-style friends & invites + WhatsApp-like Party chat with AFK & seen dots. */
export function PartyTab({ user, active }: Props) {
  const [friends, setFriends] = useState<MobileFriend[]>([]);
  const [invites, setInvites] = useState<MobileInvite[]>([]);
  const [friendLogin, setFriendLogin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [joinedParty, setJoinedParty] = useState<{ id: string; slug: string; fp: string } | null>(null);
  const [members, setMembers] = useState<string[]>([]);
  const [presenceMap, setPresenceMap] = useState<Record<string, MobilePresence>>({});
  const [myPresence, setMyPresence] = useState<MobilePresence>("online");
  const [wsConnected, setWsConnected] = useState(false);
  const [messages, setMessages] = useState<MobilePartyMessage[]>([]);
  const [draft, setDraft] = useState("");
  const lastTouchRef = useRef(Date.now());
  const socketRef = useRef<ReturnType<typeof connectPartySocket> | null>(null);

  const refresh = async () => {
    try {
      setError(null);
      const [f, inv] = await Promise.all([partyMobileApi.listFriends(), partyMobileApi.listInvites()]);
      setFriends(f.friends);
      setInvites(inv.invites);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    if (active) void refresh();
  }, [active]);

  // Connect WebSocket when inside a Party
  useEffect(() => {
    if (!joinedParty) return;
    const sock = connectPartySocket(joinedParty.id, joinedParty.fp, {
      onMembers: (logins) => setMembers(logins),
      onPresence: (login, status) => setPresenceMap((prev) => ({ ...prev, [login]: status })),
      onSeen: (messageId, login, seenAtMs) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId && m.senderLogin !== login && !m.seenBy.some((r) => r.login === login)
              ? { ...m, seenBy: [...m.seenBy, { login, seenAtMs }] }
              : m,
          ),
        );
      },
      onStatus: setWsConnected,
    });
    socketRef.current = sock;
    return () => {
      sock.close();
      socketRef.current = null;
    };
  }, [joinedParty]);

  // Mobile AFK detection (touch inactivity or backgrounded app) + strict visible-only read receipts
  useEffect(() => {
    const sync = (touched = false) => {
      const nowMs = Date.now();
      if (touched) lastTouchRef.current = nowMs;
      const visible = active && document.visibilityState === "visible";
      const next: MobilePresence = !visible || nowMs - lastTouchRef.current > MOBILE_AFK_IDLE_MS ? "afk" : "online";
      setMyPresence(next);
      socketRef.current?.sendPresence(next, visible && Boolean(joinedParty));
    };
    const onTouch = () => sync(true);
    const onVis = () => sync(false);
    window.addEventListener("pointerdown", onTouch, { passive: true });
    document.addEventListener("visibilitychange", onVis);
    const timer = window.setInterval(() => sync(false), 30_000);
    sync(false);
    return () => {
      window.removeEventListener("pointerdown", onTouch);
      document.removeEventListener("visibilitychange", onVis);
      window.clearInterval(timer);
    };
  }, [active, joinedParty]);

  // Emit seen ONLY when Party chat is visible on screen and user is Online (not AFK)
  useEffect(() => {
    if (!joinedParty || !active || document.visibilityState !== "visible" || myPresence !== "online") return;
    const latest = messages[messages.length - 1];
    if (latest && latest.senderLogin !== user.login) {
      socketRef.current?.sendSeen(latest.id, true, myPresence);
    }
  }, [messages.length, joinedParty, active, myPresence, user.login]);

  const sendLocalMessage = () => {
    const body = draft.trim();
    if (!body || !joinedParty) return;
    const msg: MobilePartyMessage = {
      id: `m_${Date.now()}`,
      senderLogin: user.login,
      kind: "chat",
      body: body.slice(0, 600),
      createdAtMs: Date.now(),
      seenBy: [],
    };
    setMessages((prev) => [...prev, msg]);
    setDraft("");
  };

  return (
    <div style={{ padding: "16px", display: "flex", flexDirection: "column", gap: 12, height: "100%", overflowY: "auto" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2 style={{ margin: 0, fontSize: 20 }}>Party</h2>
        <span style={{ fontSize: 12, opacity: 0.7 }}>
          @{user.login} · {myPresence === "afk" ? "AFK" : "En ligne"}
        </span>
      </div>

      {error && <div style={{ color: "#d6336c", fontSize: 13 }}>{error}</div>}

      {invites.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: 13 }}>Invitations reçues</strong>
          {invites.map((inv) => (
            <div key={inv.id} style={{ padding: 10, borderRadius: 12, border: "1px solid var(--line, #ddd)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div style={{ fontSize: 13 }}>
                <strong>@{inv.from_login}</strong> t&apos;invite sur <code>{inv.slug}</code>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  onClick={async () => {
                    await partyMobileApi.respondInvite(inv.id, true);
                    setJoinedParty({ id: inv.party_id, slug: inv.slug, fp: inv.repo_fingerprint });
                    void refresh();
                  }}
                >
                  Rejoindre
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await partyMobileApi.respondInvite(inv.id, false);
                    void refresh();
                  }}
                >
                  Refuser
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {joinedParty ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10, flex: 1 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13 }}>
            <span>
              <strong>Party {joinedParty.slug}</strong> ({members.length || 1}/6) · {wsConnected ? "WS connecté" : "Connexion…"}
            </span>
            <button type="button" onClick={() => setJoinedParty(null)}>Quitter</button>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(members.length ? members : [user.login]).map((m) => {
              const st = m === user.login ? myPresence : (presenceMap[m] ?? "online");
              return (
                <span key={m} style={{ fontSize: 12, padding: "2px 8px", borderRadius: 999, border: "1px solid var(--line, #ddd)" }}>
                  <span style={{ color: st === "online" ? "#2f9e44" : st === "afk" ? "#f08c00" : "#868e96" }}>●</span> @{m}
                  {st === "afk" ? " (AFK)" : ""}
                </span>
              );
            })}
          </div>
          <div style={{ flex: 1, minHeight: 180, border: "1px solid var(--line, #ddd)", borderRadius: 12, padding: 10, display: "flex", flexDirection: "column", gap: 8, overflowY: "auto" }}>
            {messages.length === 0 ? (
              <div style={{ fontSize: 13, opacity: 0.65 }}>Chat commun de la Party (max 600 car. par message).</div>
            ) : (
              messages.map((m) => (
                <div key={m.id} style={{ padding: 8, borderRadius: 10, background: "rgba(128,128,128,0.1)", fontSize: 13 }}>
                  <div style={{ fontSize: 11, opacity: 0.7 }}>@{m.senderLogin} · {m.kind}</div>
                  <div>{m.body}</div>
                  {m.seenBy.length > 0 && (
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 4, marginTop: 4, fontSize: 10, opacity: 0.75 }}>
                      <span>Vu</span>
                      {m.seenBy.map((r) => (
                        <span
                          key={r.login}
                          title={`Vu par @${r.login}`}
                          style={{ width: 16, height: 16, borderRadius: "50%", background: "#007aff", color: "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: 700 }}
                        >
                          {r.login.slice(0, 1).toUpperCase()}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Message au chat commun…"
              style={{ flex: 1, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--line, #ddd)" }}
            />
            <button type="button" onClick={sendLocalMessage} disabled={!draft.trim()}>Envoyer</button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ fontSize: 13 }}>Amis Claake</strong>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              value={friendLogin}
              onChange={(e) => setFriendLogin(e.target.value)}
              placeholder="Ajouter @pseudo GitHub"
              style={{ flex: 1, padding: "8px 10px", borderRadius: 10, border: "1px solid var(--line, #ddd)" }}
            />
            <button
              type="button"
              onClick={async () => {
                if (!friendLogin.trim()) return;
                try {
                  await partyMobileApi.requestFriend(friendLogin.trim());
                  setFriendLogin("");
                  void refresh();
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              Ajouter
            </button>
          </div>
          {friends.map((f) => (
            <div key={f.id} style={{ padding: 8, borderRadius: 10, border: "1px solid var(--line, #ddd)", display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 13 }}>
              <span>@{f.login} ({f.status})</span>
              {f.status === "pending_in" && (
                <button type="button" onClick={async () => { await partyMobileApi.acceptFriend(f.id); void refresh(); }}>
                  Accepter
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
