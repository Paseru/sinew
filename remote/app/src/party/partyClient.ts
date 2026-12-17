// Claake Mobile Party client: REST (/v1/friends, /v1/party/invites) + WebSocket (/v1/party/ws).
// Presence automatically switches to AFK on hidden screen / 5 min idle, and read receipts are
// strictly emitted only when the Party chat screen is actively visible.

export type MobilePresence = "online" | "afk" | "offline";

export interface MobileFriend {
  id: string;
  login: string;
  status: "accepted" | "pending_in" | "pending_out";
}

export interface MobileInvite {
  id: string;
  party_id: string;
  slug: string;
  repo_fingerprint: string;
  from_login: string;
  expires_at: number;
}

export interface MobilePartyMessage {
  id: string;
  senderLogin: string;
  kind: string;
  body: string;
  createdAtMs: number;
  seenBy: { login: string; seenAtMs: number }[];
}

export const MOBILE_AFK_IDLE_MS = 5 * 60_000;

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: "include",
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: T; error?: { message?: string } };
  if (!res.ok) throw new Error(json.error?.message ?? `Erreur HTTP ${res.status}`);
  return json.data as T;
}

export const partyMobileApi = {
  listFriends: () => apiJson<{ friends: MobileFriend[] }>("/v1/friends"),
  requestFriend: (login: string) =>
    apiJson<{ friend: MobileFriend }>("/v1/friends/request", {
      method: "POST",
      body: JSON.stringify({ login }),
    }),
  acceptFriend: (id: string) =>
    apiJson<{ accepted: string }>(`/v1/friends/${encodeURIComponent(id)}/accept`, { method: "POST" }),
  listInvites: () => apiJson<{ invites: MobileInvite[] }>("/v1/party/invites"),
  respondInvite: (id: string, accept: boolean) =>
    apiJson<{ id: string; status: string }>(`/v1/party/invites/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify({ accept }),
    }),
};

export interface PartySocketHandlers {
  onMembers(logins: string[]): void;
  onPresence(login: string, status: MobilePresence): void;
  onSeen(messageId: string, login: string, seenAtMs: number): void;
  onStatus(connected: boolean): void;
}

/** Lightweight WebSocket connection to PartyHub with zero-wake ping/pong keepalive. */
export function connectPartySocket(
  partyId: string,
  repoFingerprint: string,
  handlers: PartySocketHandlers,
) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const url = `${proto}//${location.host}/v1/party/ws?partyId=${encodeURIComponent(partyId)}&fp=${encodeURIComponent(repoFingerprint)}`;
  const ws = new WebSocket(url);
  let pingTimer: number | null = null;

  ws.addEventListener("open", () => {
    handlers.onStatus(true);
    pingTimer = window.setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
    }, 25_000);
  });

  ws.addEventListener("close", () => {
    handlers.onStatus(false);
    if (pingTimer !== null) window.clearInterval(pingTimer);
  });

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") return;
    try {
      const frame = JSON.parse(ev.data) as Record<string, unknown>;
      if (frame.type === "party_joined" && Array.isArray(frame.members)) {
        handlers.onMembers(frame.members.map(String));
      } else if (frame.type === "party_presence" && typeof frame.login === "string") {
        handlers.onPresence(frame.login, (frame.status as MobilePresence) ?? "online");
      } else if (
        frame.type === "party_seen" &&
        typeof frame.messageId === "string" &&
        typeof frame.login === "string"
      ) {
        handlers.onSeen(frame.messageId, frame.login, Number(frame.seenAtMs ?? Date.now()));
      }
    } catch {
      // ignore malformed frame
    }
  });

  return {
    sendPresence(status: MobilePresence, chatVisible: boolean) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "party_presence", status, chatVisible }));
      }
    },
    sendSeen(messageId: string, chatVisible: boolean, currentPresence: MobilePresence) {
      if (!chatVisible || currentPresence !== "online") return;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "party_seen", messageId, chatVisible: true }));
      }
    },
    close() {
      if (pingTimer !== null) window.clearInterval(pingTimer);
      ws.close();
    },
  };
}
