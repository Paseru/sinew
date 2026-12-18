/// <reference types="@cloudflare/workers-types" />
// Live ticket change hints for the desktop app. Tickets stay in D1: a frame only says which ticket changed,
// and clients refetch it through the REST routes. Sockets authenticate with a one-use upgrade ticket.
import { DurableObject } from "cloudflare:workers";
import { bearerToken, isSuperAdmin, requireAccount } from "./accounts";
import { now, ok, randomToken, sha256, type AskEnv } from "./ask";

const UPGRADE_MS = 60_000;
/** Maximum socket lifetime: the client then reconnects with a fresh upgrade ticket. */
const SOCKET_MS = 5 * 60_000;
type Attachment = { userId: string; bearerHash: string; isAdmin: boolean; expiresAtMs: number };

export const ticketEvents = (env: AskEnv) => env.TICKET_EVENTS.get(env.TICKET_EVENTS.idFromName("tickets"));

/** POST /v1/tickets/events/token, desktop Bearer only (no cookie, no anonymous fallback). */
export async function issueTicketUpgrade(env: AskEnv, request: Request): Promise<Response> {
  const user = await requireAccount(env, request);
  const ticket = randomToken();
  const expiresAtMs = now() + UPGRADE_MS;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM ticket_event_tokens WHERE expires_at <= ?").bind(now()),
    env.DB.prepare("INSERT INTO ticket_event_tokens (token_hash, user_id, bearer_hash, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256(ticket), user.id, await sha256(bearerToken(request)!), expiresAtMs),
  ]);
  return ok({ ticket, expiresAtMs });
}

/** Best-effort hint after a committed D1 mutation; a failure never undoes the mutation. */
export async function broadcastTicket(env: AskEnv, id: string): Promise<void> {
  try {
    await ticketEvents(env).publish(id);
  } catch {
    console.warn("ticket event delivery failed");
  }
}

export type PartyHint = "party_invites_changed" | "friends_changed";

/** Best-effort Party hint: the desktop refetches over REST, so a lost hint is only a delay. */
export async function notifyUser(env: AskEnv, userId: string, type: PartyHint): Promise<void> {
  try {
    await ticketEvents(env).notifyUser(userId, type);
  } catch {
    console.warn("party hint delivery failed");
  }
}

/** The subset of `userIds` with an open desktop event socket; empty when the lookup fails. */
export async function onlineUsers(env: AskEnv, userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  try {
    return new Set(await ticketEvents(env).onlineUserIds(userIds));
  } catch {
    return new Set();
  }
}

/** Closes the sockets opened with a desktop token that was just signed out. */
export async function revokeTicketEvents(env: AskEnv, bearerHash: string): Promise<void> {
  try {
    await env.DB.prepare("DELETE FROM ticket_event_tokens WHERE bearer_hash = ?").bind(bearerHash).run();
    await ticketEvents(env).revoke(bearerHash);
  } catch {
    console.warn("ticket event revocation failed");
  }
}

export class TicketEvents extends DurableObject<AskEnv> {
  constructor(ctx: DurableObjectState, env: AskEnv) {
    super(ctx, env);
    // An exact keepalive is answered without waking the object; other spellings reach webSocketMessage.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/v1/tickets/events" || request.method !== "GET") return new Response(null, { status: 404 });
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
    const ticket = url.searchParams.get("ticket");
    if (!ticket || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return new Response(null, { status: 401 });
    // DELETE ... RETURNING consumes the ticket once, even with two simultaneous upgrades.
    const used = await this.env.DB.prepare("DELETE FROM ticket_event_tokens WHERE token_hash = ? AND expires_at > ? RETURNING user_id, bearer_hash")
      .bind(await sha256(ticket), now()).first<{ user_id: string; bearer_hash: string }>();
    if (!used) return new Response(null, { status: 401 });
    const user = await this.env.DB.prepare("SELECT github_id FROM users WHERE id = ?").bind(used.user_id).first<{ github_id: number }>();
    if (!user) return new Response(null, { status: 401 });
    const expiresAtMs = now() + SOCKET_MS;
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      userId: used.user_id, bearerHash: used.bearer_hash, isAdmin: isSuperAdmin(this.env, user.github_id), expiresAtMs,
    } satisfies Attachment);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > expiresAtMs) await this.ctx.storage.setAlarm(expiresAtMs);
    server.send(JSON.stringify({ type: "ready" }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** RPC only, never mapped to an HTTP route. Routing comes from the ticket owner in D1. */
  async publish(ticketId: string): Promise<void> {
    const row = await this.env.DB.prepare("SELECT user_id, updated_at FROM tickets WHERE id = ?")
      .bind(ticketId).first<{ user_id: string | null; updated_at: number }>();
    if (!row) return;
    const frame = JSON.stringify({ type: "ticket_changed", ticketId, updatedAtMs: row.updated_at });
    for (const { ws, att } of this.open()) {
      if (att.isAdmin || (row.user_id !== null && att.userId === row.user_id)) send(ws, frame);
    }
  }

  /** RPC only: a content-free hint on every open socket of one user. */
  async notifyUser(userId: string, type: PartyHint): Promise<void> {
    const frame = JSON.stringify({ type });
    for (const { ws, att } of this.open()) if (att.userId === userId) send(ws, frame);
  }

  /** RPC only. */
  async onlineUserIds(userIds: string[]): Promise<string[]> {
    const wanted = new Set(userIds);
    return [...new Set(this.open().map((s) => s.att.userId))].filter((id) => wanted.has(id));
  }

  /** RPC only. */
  async revoke(bearerHash: string): Promise<void> {
    for (const { ws, att } of this.open()) if (att.bearerHash === bearerHash) close(ws, 4001, "signed out");
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (!this.open().some((s) => s.ws === ws) || typeof message !== "string" || message.length > 100) return;
    try {
      if (JSON.parse(message)?.type === "ping") send(ws, JSON.stringify({ type: "pong" }));
    } catch {
      // Clients cannot publish anything: other frames are ignored.
    }
  }

  webSocketClose(ws: WebSocket, code: number): void {
    close(ws, code === 1005 || code === 1006 ? 1000 : code, "");
  }

  async alarm(): Promise<void> {
    const open = this.open();
    if (open.length) await this.ctx.storage.setAlarm(Math.min(...open.map((s) => s.att.expiresAtMs)));
  }

  /** Open, unexpired sockets; expired ones are closed so the client reauthenticates. */
  private open(): { ws: WebSocket; att: Attachment }[] {
    const out = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment;
      if (att.expiresAtMs <= now()) close(ws, 4001, "reauthenticate");
      else if (ws.readyState === WebSocket.READY_STATE_OPEN) out.push({ ws, att });
    }
    return out;
  }
}

function send(ws: WebSocket, frame: string): void {
  try {
    ws.send(frame);
  } catch {
    // Already closing.
  }
}

function close(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}
