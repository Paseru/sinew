/// <reference types="@cloudflare/workers-types" />
// Friends roster, Party rooms and invitations, and the PartyHub Durable Object (max 6 members,
// E2EE opaque frames, live WebSocket presence/AFK, strict seen receipts, replay that survives hibernation).
import { DurableObject } from "cloudflare:workers";
import { bearerAccount } from "./accounts";
import { ApiError, body, currentUser, newId, now, ok, type AskEnv } from "./ask";
import { notifyUser, onlineUsers } from "./ticket-events";
import {
  MAX_HUB_MESSAGE_CHARS,
  MAX_PARTY_MEMBERS,
  appendCipherBuffer,
  canRequestFriend,
  isValidPartyId,
  isValidPublicKey,
  isValidRepoFingerprint,
  replaySince,
  validateEncryptedRelayFrame,
  validateKeySealFrame,
  validatePresenceFrame,
  validateSeenFrame,
  type BufferedCipher,
  type FriendshipStatus,
  type PresenceStatus,
} from "./party-logic";

const INVITE_TTL_MS = 5 * 60_000;
const MAX_BUFFER_FRAMES = 100;
const MAX_SLUG_CHARS = 40;

type FriendRow = {
  id: string;
  requester_id: string;
  addressee_id: string;
  status: FriendshipStatus;
  peer_id: string;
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

type PartyRow = { id: string; owner_id: string; slug: string; repo_fingerprint: string; owner_login: string };

type PartyUser = { id: string; login: string; viaCookie: boolean };

async function requirePartyUser(env: AskEnv, request: Request): Promise<PartyUser> {
  const desktop = await bearerAccount(env, request);
  if (desktop) return { id: desktop.id, login: desktop.login, viaCookie: false };
  const mobile = await currentUser(env, request);
  if (mobile) return { id: mobile.id, login: mobile.login, viaCookie: true };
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

async function findParty(env: AskEnv, partyId: string): Promise<PartyRow | null> {
  if (!isValidPartyId(partyId)) return null;
  return await env.DB.prepare(
    `SELECT p.id, p.owner_id, p.slug, p.repo_fingerprint, u.login AS owner_login
     FROM parties p JOIN users u ON u.id = p.owner_id WHERE p.id = ?`,
  )
    .bind(partyId)
    .first<PartyRow>();
}

/** The owner plus every user with an accepted invite; bind the party id twice. */
const MEMBER_IDS_SQL = `SELECT owner_id AS uid FROM parties WHERE id = ?
  UNION SELECT to_user_id FROM party_invites WHERE party_id = ? AND status = 'accepted'`;

async function isMember(env: AskEnv, partyId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT 1 AS found FROM (${MEMBER_IDS_SQL}) WHERE uid = ?`)
    .bind(partyId, partyId, userId)
    .first();
  return Boolean(row);
}

async function memberCount(env: AskEnv, partyId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (${MEMBER_IDS_SQL})`)
    .bind(partyId, partyId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const normalizeLogin = (value: unknown) =>
  typeof value === "string" ? value.trim().replace(/^@/, "").toLowerCase() : "";

const partyBody = (party: PartyRow) => ({
  id: party.id,
  slug: party.slug,
  repoFingerprint: party.repo_fingerprint,
  ownerLogin: party.owner_login,
});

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
  const isSocket = resource === "party" && id === "ws";
  const writes = request.method !== "GET" && request.method !== "HEAD";
  if (user.viaCookie && (writes || isSocket) && request.headers.get("origin") !== url.origin) {
    throw new ApiError(403, "bad_origin", "Origine refusée.");
  }

  if (isSocket && request.method === "GET") {
    if (!env.PARTY_HUB) throw new ApiError(503, "party_unavailable", "PartyHub non configuré.");
    const partyId = url.searchParams.get("partyId")?.trim() ?? "";
    const fp = url.searchParams.get("fp")?.trim() ?? "";
    const pk = url.searchParams.get("pk");
    if (!isValidPartyId(partyId) || !isValidRepoFingerprint(fp)) {
      throw new ApiError(400, "invalid_field", "partyId ou empreinte de dépôt invalide.");
    }
    const party = await findParty(env, partyId);
    if (!party) throw new ApiError(404, "party_not_found", "Party introuvable.");
    if (party.repo_fingerprint !== fp) throw new ApiError(403, "repo_mismatch", "Cette Party concerne un autre dépôt.");
    if (!(await isMember(env, partyId, user.id))) throw new ApiError(403, "not_member", "Tu n'es pas membre de cette Party.");
    if (pk !== null && !isValidPublicKey(pk)) throw new ApiError(400, "invalid_field", "Clé publique invalide.");
    const stub = env.PARTY_HUB.get(env.PARTY_HUB.idFromName(partyId));
    const fwdUrl = new URL(request.url);
    fwdUrl.searchParams.set("userId", user.id);
    fwdUrl.searchParams.set("login", user.login);
    fwdUrl.searchParams.set("ownerLogin", party.owner_login);
    return await stub.fetch(new Request(fwdUrl.toString(), request));
  }

  if (resource === "friends") {
    if (!id && request.method === "GET") {
      const rows = await env.DB.prepare(
        `SELECT f.id, f.requester_id, f.addressee_id, f.status,
                CASE WHEN f.requester_id = ? THEN u2.id ELSE u1.id END AS peer_id,
                CASE WHEN f.requester_id = ? THEN u2.login ELSE u1.login END AS peer_login
         FROM friendships f
         JOIN users u1 ON u1.id = f.requester_id
         JOIN users u2 ON u2.id = f.addressee_id
         WHERE (f.requester_id = ? OR f.addressee_id = ?) AND f.status != 'blocked'
         ORDER BY f.updated_at DESC`,
      )
        .bind(user.id, user.id, user.id, user.id)
        .all<FriendRow>();
      const list = rows.results ?? [];
      // Presence is only shown to accepted friends.
      const online = await onlineUsers(env, list.filter((r) => r.status === "accepted").map((r) => r.peer_id));
      const friends = list.map((r) => ({
        id: r.id,
        login: r.peer_login,
        status:
          r.status === "accepted"
            ? "accepted"
            : r.requester_id === user.id
              ? "pending_out"
              : "pending_in",
        online: r.status === "accepted" && online.has(r.peer_id),
      }));
      return ok({ friends });
    }

    if (id === "request" && request.method === "POST") {
      const payload = await body<{ login?: unknown }>(request);
      const login = normalizeLogin(payload.login);
      if (!login) throw new ApiError(400, "invalid_field", "Pseudo GitHub requis.");
      const target = await env.DB.prepare("SELECT id, login FROM users WHERE lower(login) = ?")
        .bind(login)
        .first<{ id: string; login: string }>();
      if (!target) throw new ApiError(404, "user_not_found", "Utilisateur Claake introuvable.");
      const existing = await findFriendshipBetween(env, user.id, target.id);
      // The target already asked us: answering the request accepts it.
      if (existing?.status === "pending" && existing.requester_id === target.id) {
        const accepted = await env.DB.prepare(
          "UPDATE friendships SET status = 'accepted', updated_at = ? WHERE id = ? AND status = 'pending'",
        )
          .bind(now(), existing.id)
          .run();
        if (accepted.meta.changes) {
          await notifyUser(env, target.id, "friends_changed");
          return ok({ friend: { id: existing.id, login: target.login, status: "accepted" } }, 201);
        }
      }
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
      const inserted = await env.DB.prepare(
        `INSERT INTO friendships (id, requester_id, addressee_id, status, created_at, updated_at)
         SELECT ?, ?, ?, 'pending', ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM friendships
           WHERE (requester_id = ? AND addressee_id = ?) OR (requester_id = ? AND addressee_id = ?))`,
      )
        .bind(fid, user.id, target.id, ts, ts, user.id, target.id, target.id, user.id)
        .run();
      if (!inserted.meta.changes) throw new ApiError(400, "already_pending", "Demande d'ami impossible.");
      await notifyUser(env, target.id, "friends_changed");
      return ok({ friend: { id: fid, login: target.login, status: "pending_out" } }, 201);
    }

    if (id && sub === "accept" && request.method === "POST") {
      const updated = await env.DB.prepare(
        `UPDATE friendships SET status = 'accepted', updated_at = ?
         WHERE id = ? AND addressee_id = ? AND status = 'pending' RETURNING requester_id`,
      )
        .bind(now(), id, user.id)
        .first<{ requester_id: string }>();
      if (!updated) throw new ApiError(404, "not_found", "Invitation introuvable.");
      await notifyUser(env, updated.requester_id, "friends_changed");
      return ok({ accepted: id });
    }

    if (id && !sub && request.method === "DELETE") {
      const removed = await env.DB.prepare(
        `DELETE FROM friendships WHERE id = ? AND (requester_id = ? OR addressee_id = ?)
         RETURNING requester_id, addressee_id`,
      )
        .bind(id, user.id, user.id)
        .first<{ requester_id: string; addressee_id: string }>();
      if (removed) {
        await notifyUser(env, removed.requester_id === user.id ? removed.addressee_id : removed.requester_id, "friends_changed");
      }
      return ok({ removed: id });
    }
  }

  if (resource === "party") {
    if (!id && request.method === "POST") {
      const payload = await body<{ partyId?: unknown; slug?: unknown; repoFingerprint?: unknown }>(request);
      const slug = typeof payload.slug === "string" ? payload.slug.trim() : "";
      if (!isValidPartyId(payload.partyId)) throw new ApiError(400, "invalid_field", "Identifiant de Party invalide.");
      if (!slug || slug.length > MAX_SLUG_CHARS) throw new ApiError(400, "invalid_field", "Nom de Party invalide.");
      if (!isValidRepoFingerprint(payload.repoFingerprint)) {
        throw new ApiError(400, "invalid_fingerprint", "Empreinte SHA-256 de dépôt invalide.");
      }
      const created = await env.DB.prepare(
        "INSERT INTO parties (id, owner_id, slug, repo_fingerprint, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      )
        .bind(payload.partyId, user.id, slug, payload.repoFingerprint, now())
        .run();
      const party = await findParty(env, payload.partyId);
      if (!party || party.owner_id !== user.id) throw new ApiError(409, "party_exists", "Cette Party existe déjà.");
      return ok({ party: partyBody(party) }, created.meta.changes ? 201 : 200);
    }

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
      const payload = await body<{ partyId?: unknown; toLogin?: unknown }>(request);
      const toLogin = normalizeLogin(payload.toLogin);
      if (typeof payload.partyId !== "string" || !toLogin) {
        throw new ApiError(400, "invalid_field", "Champs d'invitation manquants.");
      }
      const party = await findParty(env, payload.partyId);
      if (!party) throw new ApiError(404, "party_not_found", "Party introuvable.");
      if (!(await isMember(env, party.id, user.id))) {
        throw new ApiError(403, "not_member", "Tu n'es pas membre de cette Party.");
      }
      const target = await env.DB.prepare("SELECT id, login FROM users WHERE lower(login) = ?")
        .bind(toLogin)
        .first<{ id: string; login: string }>();
      if (!target) throw new ApiError(404, "user_not_found", "Ami introuvable.");
      const friendship = await findFriendshipBetween(env, user.id, target.id);
      if (!friendship || friendship.status !== "accepted") {
        throw new ApiError(403, "not_friends", "Vous devez être amis pour inviter dans une Party.");
      }
      // Inviting a member again is how one rejoins after leaving or restarting the app: no new seat.
      if (!(await isMember(env, party.id, target.id)) && (await memberCount(env, party.id)) >= MAX_PARTY_MEMBERS) {
        throw new ApiError(409, "party_full", "La Party est complète.");
      }
      const ts = now();
      const expiresAtMs = ts + INVITE_TTL_MS;
      const refreshed = await env.DB.prepare(
        `UPDATE party_invites SET expires_at = ?
         WHERE party_id = ? AND to_user_id = ? AND status = 'pending' AND expires_at > ? RETURNING id`,
      )
        .bind(expiresAtMs, party.id, target.id, ts)
        .first<{ id: string }>();
      let inviteId = refreshed?.id;
      if (!inviteId) {
        inviteId = newId("pinv");
        await env.DB.prepare(
          `INSERT INTO party_invites (id, party_id, slug, repo_fingerprint, from_user_id, to_user_id, status, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
          .bind(inviteId, party.id, party.slug, party.repo_fingerprint, user.id, target.id, expiresAtMs, ts)
          .run();
      }
      await notifyUser(env, target.id, "party_invites_changed");
      return ok({ inviteId, expiresAtMs }, 201);
    }

    if (id === "invites" && sub && request.method === "POST") {
      const payload = await body<{ accept?: unknown }>(request);
      const accept = payload.accept === true;
      const invite = await env.DB.prepare(
        "SELECT party_id, from_user_id FROM party_invites WHERE id = ? AND to_user_id = ? AND status = 'pending' AND expires_at > ?",
      )
        .bind(sub, user.id, now())
        .first<{ party_id: string; from_user_id: string }>();
      if (!invite) throw new ApiError(404, "not_found", "Invitation expirée ou introuvable.");
      // The capacity check and the status change are one statement, so two accepts cannot both take the last seat.
      const updated = accept
        ? await env.DB.prepare(
            `UPDATE party_invites SET status = 'accepted'
             WHERE id = ? AND to_user_id = ? AND status = 'pending' AND expires_at > ?
               AND (? IN (${MEMBER_IDS_SQL}) OR (SELECT COUNT(*) FROM (${MEMBER_IDS_SQL})) < ?)`,
          )
            .bind(sub, user.id, now(), user.id, invite.party_id, invite.party_id, invite.party_id, invite.party_id, MAX_PARTY_MEMBERS)
            .run()
        : await env.DB.prepare(
            "UPDATE party_invites SET status = 'declined' WHERE id = ? AND to_user_id = ? AND status = 'pending' AND expires_at > ?",
          )
            .bind(sub, user.id, now())
            .run();
      if (!updated.meta.changes) {
        if (accept && (await memberCount(env, invite.party_id)) >= MAX_PARTY_MEMBERS) {
          throw new ApiError(409, "party_full", "La Party est complète.");
        }
        throw new ApiError(404, "not_found", "Invitation expirée ou introuvable.");
      }
      await notifyUser(env, invite.from_user_id, "party_invites_changed");
      return ok({ id: sub, status: accept ? "accepted" : "declined" });
    }

    if (id && sub === "leave" && request.method === "POST") {
      if (!isValidPartyId(id)) throw new ApiError(400, "invalid_field", "Party invalide.");
      // The owner stays a member; an invitee who left needs a new invite to come back.
      await env.DB.prepare("DELETE FROM party_invites WHERE party_id = ? AND to_user_id = ? AND status = 'accepted'")
        .bind(id, user.id)
        .run();
      return ok({ left: id });
    }
  }

  return null;
}

type HubAttachment = {
  userId: string;
  login: string;
  ownerLogin: string;
  partyId: string;
  /** The member's X25519 public key, when its client sent one. */
  pk: string | null;
  presence: PresenceStatus;
  chatVisible: boolean;
};

const SEQ_KEY = "seq";
const FRAME_PREFIX = "f:";
const frameKey = (seq: number) => `${FRAME_PREFIX}${String(seq).padStart(12, "0")}`;

const sameLogin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Durable Object relaying opaque E2EE frames, group key seals, presence/AFK, and strict seen receipts
 * for a single Party room. Membership is decided by the Worker before the upgrade.
 * Uses WebSocket Hibernation; the sequence number and the last cipher frames live in storage.
 */
export class PartyHub extends DurableObject<AskEnv> {
  private seq = 0;
  private cipherBuffer: BufferedCipher[] = [];

  constructor(ctx: DurableObjectState, env: AskEnv) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    void ctx.blockConcurrencyWhile(async () => {
      this.seq = (await ctx.storage.get<number>(SEQ_KEY)) ?? 0;
      const frames = await ctx.storage.list<BufferedCipher>({ prefix: FRAME_PREFIX, limit: MAX_BUFFER_FRAMES });
      this.cipherBuffer = [...frames.values()];
    });
  }

  private open(): { ws: WebSocket; att: HubAttachment }[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.READY_STATE_OPEN)
      .map((ws) => ({ ws, att: ws.deserializeAttachment() as HubAttachment }));
  }

  private broadcast(sender: WebSocket | null, payload: Record<string, unknown>) {
    const encoded = JSON.stringify(payload);
    for (const { ws } of this.open()) if (ws !== sender) sendFrame(ws, encoded);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const url = new URL(request.url);
    const partyId = url.searchParams.get("partyId") ?? "";
    const userId = url.searchParams.get("userId") ?? "";
    const login = url.searchParams.get("login") ?? "";
    const ownerLogin = url.searchParams.get("ownerLogin") ?? "";
    const pk = url.searchParams.get("pk");
    if (!isValidPartyId(partyId) || !userId || !login || !ownerLogin || (pk !== null && !isValidPublicKey(pk))) {
      return new Response("Bad party parameters", { status: 400 });
    }

    // A user may have several sockets (desktop and phone); peers lists each other member once,
    // preferring the socket that has a public key.
    const byLogin = new Map<string, HubAttachment>();
    for (const { att } of this.open()) {
      if (att.userId === userId) continue;
      const known = byLogin.get(att.userId);
      if (!known || (!known.pk && att.pk)) byLogin.set(att.userId, att);
    }
    const peers = [...byLogin.values()].map((att) => ({
      login: att.login,
      pk: att.pk,
      presence: att.presence,
      chatVisible: att.chatVisible,
    }));
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      userId,
      login,
      ownerLogin,
      partyId,
      pk,
      presence: "online",
      chatVisible: false,
    } satisfies HubAttachment);
    server.send(
      JSON.stringify({
        type: "party_joined",
        partyId,
        latestSeq: this.seq,
        members: [...peers.map((p) => p.login), login],
        peers,
      }),
    );
    this.broadcast(server, { type: "party_presence", login, status: "online", chatVisible: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    if (message.length > MAX_HUB_MESSAGE_CHARS) {
      sendFrame(ws, JSON.stringify({ type: "party_error", code: "frame_too_large" }));
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(message) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") return;

    const senderAtt = ws.deserializeAttachment() as HubAttachment;
    const type = parsed.type;
    const reject = (code: string) => sendFrame(ws, JSON.stringify({ type: "party_error", code }));

    if (type === "ping") {
      sendFrame(ws, '{"type":"pong"}');
      return;
    }

    if (type === "party_presence") {
      const check = validatePresenceFrame(parsed);
      if (!check.ok) return reject(check.code);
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
      if (!check.ok) return reject(check.code);
      this.broadcast(ws, {
        type: "party_seen",
        messageId: parsed.messageId,
        login: senderAtt.login,
        seenAtMs: now(),
      });
      return;
    }

    if (type === "party_sync") {
      const sinceSeq = Number.isSafeInteger(parsed.sinceSeq) && (parsed.sinceSeq as number) > 0 ? (parsed.sinceSeq as number) : 0;
      sendFrame(ws, JSON.stringify({ type: "party_sync_replay", frames: replaySince(this.cipherBuffer, sinceSeq) }));
      return;
    }

    if (type === "party_key_request") {
      if (!senderAtt.pk) return;
      const frame = JSON.stringify({ type: "party_key_request", fromLogin: senderAtt.login, pk: senderAtt.pk });
      for (const { ws: peer, att } of this.open()) if (att.userId !== senderAtt.userId) sendFrame(peer, frame);
      return;
    }

    if (type === "party_key_seal") {
      const check = validateKeySealFrame(parsed);
      if (!check.ok) return reject(check.code);
      if (parsed.partyId !== senderAtt.partyId) return reject("party_mismatch");
      const frame = JSON.stringify({
        type: "party_key_seal",
        partyId: parsed.partyId,
        toLogin: parsed.toLogin,
        senderPublicB64: parsed.senderPublicB64,
        nonceB64: parsed.nonceB64,
        ciphertextB64: parsed.ciphertextB64,
        keyEpoch: parsed.keyEpoch,
        fromLogin: senderAtt.login,
      });
      for (const { ws: peer, att } of this.open()) {
        if (att.userId !== senderAtt.userId && sameLogin(att.login, String(parsed.toLogin))) sendFrame(peer, frame);
      }
      return;
    }

    if (type === "party_cipher") {
      const check = validateEncryptedRelayFrame(parsed);
      if (!check.ok) return reject(check.code);
      if (parsed.partyId !== senderAtt.partyId) return reject("party_mismatch");
      const seq = this.seq + 1;
      this.seq = seq;
      const buffered: BufferedCipher = {
        seq,
        ciphertextB64: String(parsed.ciphertextB64),
        nonceB64: String(parsed.nonceB64),
        keyEpoch: parsed.keyEpoch as number,
        fromLogin: senderAtt.login,
      };
      const previous = this.cipherBuffer;
      this.cipherBuffer = appendCipherBuffer(previous, buffered, MAX_BUFFER_FRAMES);
      const dropped = previous.length >= MAX_BUFFER_FRAMES ? previous[0] : null;
      await this.ctx.storage.put({ [SEQ_KEY]: seq, [frameKey(seq)]: buffered });
      if (dropped) await this.ctx.storage.delete(frameKey(dropped.seq));
      this.broadcast(ws, {
        type: "party_cipher",
        partyId: parsed.partyId,
        nonceB64: buffered.nonceB64,
        ciphertextB64: buffered.ciphertextB64,
        keyEpoch: buffered.keyEpoch,
        seq,
        fromLogin: senderAtt.login,
      });
      return;
    }

    reject("unknown_type");
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    // 1005 and 1006 are not valid codes to send back.
    closeSocket(ws, code === 1005 || code === 1006 ? 1000 : code, reason);
    this.memberGone(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.memberGone(ws);
  }

  /** Tells the others a member left, unless another socket of that member is still open. */
  private memberGone(ws: WebSocket): void {
    const att = ws.deserializeAttachment() as HubAttachment | null;
    if (!att) return;
    const remaining = this.open().filter((s) => s.ws !== ws);
    if (remaining.some((s) => s.att.userId === att.userId)) return;
    const host = remaining.find((s) => sameLogin(s.att.login, att.ownerLogin)) ?? remaining[0];
    this.broadcast(ws, {
      type: "party_member_left",
      login: att.login,
      status: "offline",
      hostLogin: host?.att.login ?? null,
    });
  }
}

function sendFrame(ws: WebSocket, frame: string): void {
  try {
    ws.send(frame);
  } catch {
    // Already closing.
  }
}

function closeSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}
