/// <reference types="@cloudflare/workers-types" />
// Friends roster, Party invitations, and PartyHub Durable Object
// (max 4 members, E2EE opaque frames, live WebSocket presence/AFK, strict seen receipts, sleep replay).
import { DurableObject } from "cloudflare:workers";
import { bearerAccount } from "./accounts";
import { ApiError, body, currentUser, newId, now, ok, type AskEnv } from "./ask";
import {
  appendCipherBuffer,
  canJoinRoom,
  canRequestFriend,
  isValidRepoFingerprint,
  removeMemberAndElectHost,
  replaySince,
  validateEncryptedRelayFrame,
  validatePresenceFrame,
  validateSeenFrame,
  type BufferedCipher,
  type FriendshipStatus,
  type PartyRoomState,
  type PresenceStatus,
} from "./party-logic";

const INVITE_TTL_MS = 5 * 60_000;
const MAX_BUFFER_FRAMES = 100;

type FriendRow = {
  id: string;
  requester_id: string;
  addressee_id: string;
  status: FriendshipStatus;
  peer_login: string;
};

type InviteRow = {
  id: string;
  party_id: string;
  slug: string;
  repo_fingerprint: string;
  from_login: string;
  status: string;
  expires_at: number;
};

async function requirePartyUser(env: AskEnv, request: Request): Promise<{ id: string; login: string }> {
  const desktop = await bearerAccount(env, request);
  if (desktop) return { id: desktop.id, login: desktop.login };
  const mobile = await currentUser(env, request);
  if (mobile) return { id: mobile.id, login: mobile.login };
  throw new ApiError(401, "unauthenticated", "Connecte-toi avec GitHub.");
}

async function findFriendshipBetween(env: AskEnv, a: string, b: string) {
  return await env.DB.prepare(
    `SELECT id, requester_id, addressee_id, status FROM friendships
     WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?)
     LIMIT 1`,
  )
    .bind(a, b, b, a)
    .first<{ id: string; requester_id: string; addressee_id: string; status: FriendshipStatus }>();
}

/** Routes under /v1/friends/* and /v1/party/* (desktop Bearer token OR Claake Mobile cookie). */
export async function handleParty(
  request: Request,
  env: AskEnv,
  url: URL,
  parts: string[],
): Promise<Response | null> {
  const [resource, id, sub] = parts;
  if (resource !== "friends" && resource !== "party") return null;

  const user = await requirePartyUser(env, request);

  if (resource === "party" && id === "ws" && request.method === "GET") {
    if (!env.PARTY_HUB) throw new ApiError(503, "party_unavailable", "PartyHub non configuré.");
    const partyId = url.searchParams.get("partyId")?.trim() ?? "";
    const fp = url.searchParams.get("fp")?.trim() ?? "";
    if (!partyId || !isValidRepoFingerprint(fp)) {
      throw new ApiError(400, "invalid_field", "partyId ou empreinte de dépôt invalide.");
    }
    const stub = env.PARTY_HUB.get(env.PARTY_HUB.idFromName(partyId));
    const fwdUrl = new URL(request.url);
    fwdUrl.searchParams.set("userId", user.id);
    fwdUrl.searchParams.set("login", user.login);
    return await stub.fetch(new Request(fwdUrl.toString(), request));
  }

  if (resource === "friends") {
    if (!id && request.method === "GET") {
      const rows = await env.DB.prepare(
        `SELECT f.id, f.requester_id, f.addressee_id, f.status,
                CASE WHEN f.requester_id = ? THEN u2.login ELSE u1.login END AS peer_login
         FROM friendships f
         JOIN users u1 ON u1.id = f.requester_id
         JOIN users u2 ON u2.id = f.addressee_id
         WHERE (f.requester_id = ? OR f.addressee_id = ?) AND f.status != 'blocked'
         ORDER BY f.updated_at DESC`,
      )
        .bind(user.id, user.id, user.id)
        .all<FriendRow>();
      const friends = (rows.results ?? []).map((r) => ({
        id: r.id,
        login: r.peer_login,
        status:
          r.status === "accepted"
            ? "accepted"
            : r.requester_id === user.id
              ? "pending_out"
              : "pending_in",
      }));
      return ok({ friends });
    }

    if (id === "request" && request.method === "POST") {
      const payload = await body<{ login?: unknown }>(request);
      const login = typeof payload.login === "string" ? payload.login.trim().replace(/^@/, "").toLowerCase() : "";
      if (!login) throw new ApiError(400, "invalid_field", "Pseudo GitHub requis.");
      const target = await env.DB.prepare("SELECT id, login FROM users WHERE lower(login) = ?")
        .bind(login)
        .first<{ id: string; login: string }>();
      if (!target) throw new ApiError(404, "user_not_found", "Utilisateur Claake introuvable.");
      const existing = await findFriendshipBetween(env, user.id, target.id);
      const check = canRequestFriend(
        user.id,
        target.id,
        existing
          ? { requesterId: existing.requester_id, addresseeId: existing.addressee_id, status: existing.status }
          : null,
      );
      if (!check.ok) throw new ApiError(400, check.code, "Demande d'ami impossible.");
      const ts = now();
      const fid = newId("fr");
      await env.DB.prepare(
        "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)",
      )
        .bind(fid, user.id, target.id, ts, ts)
        .run();
      return ok({ friend: { id: fid, login: target.login, status: "pending_out" } }, 201);
    }

    if (id && sub === "accept" && request.method === "POST") {
      const updated = await env.DB.prepare(
        "UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ? AND addressee_id = ? AND status = 'pending'",
      )
        .bind(now(), id, user.id)
        .run();
      if (!updated.meta.changes) throw new ApiError(404, "not_found", "Invitation introuvable.");
      return ok({ accepted: id });
    }

    if (id && !sub && request.method === "DELETE") {
      await env.DB.prepare(
        "DELETE FROM friendships WHERE id = ? AND (requester_id = ? OR addressee_id = ?)",
      )
        .bind(id, user.id, user.id)
        .run();
      return ok({ removed: id });
    }
  }

  if (resource === "party") {
    if (id === "invites" && !sub && request.method === "GET") {
      const rows = await env.DB.prepare(
        `SELECT i.id, i.party_id, i.slug, i.repo_fingerprint, u.login AS from_login, i.status, i.expires_at
         FROM party_invites i JOIN users u ON u.id = i.from_user_id
         WHERE i.to_user_id = ? AND i.status = 'pending' AND i.expires_at > ?
         ORDER BY i.created_at DESC`,
      )
        .bind(user.id, now())
        .all<InviteRow>();
      return ok({ invites: rows.results ?? [] });
    }

    if (id === "invites" && !sub && request.method === "POST") {
      const payload = await body<{
        partyId?: unknown;
        slug?: unknown;
        repoFingerprint?: unknown;
        toLogin?: unknown;
      }>(request);
      const partyId = typeof payload.partyId === "string" ? payload.partyId.trim() : "";
      const slug = typeof payload.slug === "string" ? payload.slug.trim().slice(0, 40) : "";
      const toLogin = typeof payload.toLogin === "string" ? payload.toLogin.trim().replace(/^@/, "").toLowerCase() : "";
      if (!partyId || !slug || !toLogin) throw new ApiError(400, "invalid_field", "Champs d'invitation manquants.");
      if (!isValidRepoFingerprint(payload.repoFingerprint)) {
        throw new ApiError(400, "invalid_fingerprint", "Empreinte SHA-256 de dépôt invalide.");
      }
      const target = await env.DB.prepare("SELECT id, login FROM users WHERE lower(login) = ?")
        .bind(toLogin)
        .first<{ id: string; login: string }>();
      if (!target) throw new ApiError(404, "user_not_found", "Ami introuvable.");
      const friendship = await findFriendshipBetween(env, user.id, target.id);
      if (!friendship || friendship.status !== "accepted") {
        throw new ApiError(403, "not_friends", "Vous devez être amis pour inviter dans une Party.");
      }
      const ts = now();
      const inviteId = newId("pinv");
      await env.DB.prepare(
        `INSERT INTO party_invites (id, party_id, slug, repo_fingerprint, from_user_id, to_user_id, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      )
        .bind(inviteId, partyId, slug, payload.repoFingerprint, user.id, target.id, ts + INVITE_TTL_MS, ts)
        .run();
      return ok({ inviteId, expiresAtMs: ts + INVITE_TTL_MS }, 201);
    }

    if (id === "invites" && sub && request.method === "POST") {
      const payload = await body<{ accept?: unknown }>(request);
      const nextStatus = payload.accept === true ? "accepted" : "declined";
      const updated = await env.DB.prepare(
        "UPDATE party_invites SET status = ? WHERE id = ? AND to_user_id = ? AND status = 'pending' AND expires_at > ?",
      )
        .bind(nextStatus, sub, user.id, now())
        .run();
      if (!updated.meta.changes) throw new ApiError(404, "not_found", "Invitation expirée ou introuvable.");
      return ok({ id: sub, status: nextStatus });
    }
  }

  return null;
}

type HubAttachment = {
  userId: string;
  login: string;
  partyId: string;
  repoFingerprint: string;
  presence: PresenceStatus;
  chatVisible: boolean;
};

/**
 * Durable Object relaying opaque E2EE frames, presence/AFK, and strict seen receipts
 * for a single Party room (max 4 members). Uses WebSocket Hibernation with zero-wake ping/pong.
 */
export class PartyHub extends DurableObject<AskEnv> {
  private seq = 0;
  private cipherBuffer: BufferedCipher[] = [];

  constructor(ctx: DurableObjectState, env: AskEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  private roomState(partyId: string, repoFingerprint: string): PartyRoomState {
    const members = this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.READY_STATE_OPEN)
      .map((ws, idx) => {
        const att = ws.deserializeAttachment() as HubAttachment;
        return { userId: att.userId, login: att.login, isHost: idx === 0, joinedAtMs: idx };
      });
    return { partyId, repoFingerprint, members };
  }

  private broadcast(sender: WebSocket | null, payload: Record<string, unknown>) {
    const encoded = JSON.stringify(payload);
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== sender && peer.readyState === WebSocket.READY_STATE_OPEN) {
        try {
          peer.send(encoded);
        } catch {
          // ignore closed peer
        }
      }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const url = new URL(request.url);
    const partyId = url.searchParams.get("partyId") ?? "";
    const repoFingerprint = url.searchParams.get("fp") ?? "";
    const userId = url.searchParams.get("userId") ?? "";
    const login = url.searchParams.get("login") ?? "";
    if (!partyId || !userId || !login || !isValidRepoFingerprint(repoFingerprint)) {
      return new Response("Bad party parameters", { status: 400 });
    }

    const state = this.roomState(partyId, repoFingerprint);
    const joinCheck = canJoinRoom(state, userId, repoFingerprint);
    if (!joinCheck.ok) {
      return new Response(JSON.stringify({ error: joinCheck.code }), { status: 403 });
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const att: HubAttachment = {
      userId,
      login,
      partyId,
      repoFingerprint,
      presence: "online",
      chatVisible: false,
    };
    server.serializeAttachment(att);
    server.send(
      JSON.stringify({
        type: "party_joined",
        partyId,
        latestSeq: this.seq,
        members: [...state.members.map((m) => m.login), login],
      }),
    );
    this.broadcast(server, { type: "party_presence", login, status: "online", chatVisible: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== "string") return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }

    const senderAtt = ws.deserializeAttachment() as HubAttachment;
    const type = parsed?.type;

    if (type === "party_presence") {
      const check = validatePresenceFrame(parsed);
      if (!check.ok) {
        ws.send(JSON.stringify({ type: "party_error", code: check.code }));
        return;
      }
      const nextAtt: HubAttachment = {
        ...senderAtt,
        presence: parsed.status as PresenceStatus,
        chatVisible: Boolean(parsed.chatVisible) && parsed.status === "online",
      };
      ws.serializeAttachment(nextAtt);
      this.broadcast(ws, {
        type: "party_presence",
        login: nextAtt.login,
        status: nextAtt.presence,
        chatVisible: nextAtt.chatVisible,
      });
      return;
    }

    if (type === "party_seen") {
      const check = validateSeenFrame(parsed, senderAtt.presence);
      if (!check.ok) {
        ws.send(JSON.stringify({ type: "party_error", code: check.code }));
        return;
      }
      this.broadcast(ws, {
        type: "party_seen",
        messageId: parsed.messageId,
        login: senderAtt.login,
        seenAtMs: now(),
      });
      return;
    }

    if (type === "party_sync") {
      const sinceSeq = typeof parsed.sinceSeq === "number" ? parsed.sinceSeq : 0;
      const missed = replaySince(this.cipherBuffer, sinceSeq);
      ws.send(JSON.stringify({ type: "party_sync_replay", frames: missed }));
      return;
    }

    const check = validateEncryptedRelayFrame(parsed);
    if (!check.ok) {
      ws.send(JSON.stringify({ type: "party_error", code: check.code }));
      return;
    }
    this.seq += 1;
    const buffered: BufferedCipher = {
      seq: this.seq,
      ciphertextB64: String(parsed.ciphertextB64),
      nonceB64: String(parsed.nonceB64),
      keyEpoch: typeof parsed.keyEpoch === "number" ? parsed.keyEpoch : 1,
      fromLogin: senderAtt.login,
    };
    this.cipherBuffer = appendCipherBuffer(this.cipherBuffer, buffered, MAX_BUFFER_FRAMES);
    this.broadcast(ws, { ...parsed, seq: this.seq, fromLogin: senderAtt.login });
  }

  webSocketClose(ws: WebSocket): void {
    const att = ws.deserializeAttachment() as HubAttachment | null;
    if (!att) return;
    const updated = removeMemberAndElectHost(this.roomState(att.partyId, att.repoFingerprint), att.userId);
    this.broadcast(ws, {
      type: "party_member_left",
      login: att.login,
      status: "offline",
      hostLogin: updated.members.find((m) => m.isHost)?.login ?? null,
    });
  }
}
