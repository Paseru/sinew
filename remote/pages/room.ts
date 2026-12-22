/// <reference types="@cloudflare/workers-types" />
import { DurableObject } from "cloudflare:workers";

/** Messages kept in a discussion; older ones are forgotten. */
const KEPT = 500;
const MAX_BODY_CHARS = 48_000;
/** A discussion without any message for this long is deleted. */
const IDLE_MS = 180 * 24 * 3600 * 1000;
const PER_MINUTE = 40;
const CLOSED = 4001;

type Row = { n: number; at: number; body: string };

/** One discussion. It passes on and keeps messages it cannot read: they are encrypted with the key of the link. */
export class Room extends DurableObject {
  private sent = new Map<WebSocket, { minute: number; count: number }>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const { sql } = this.ctx.storage;
    if (request.method === "POST") {
      sql.exec("create table if not exists messages (n integer primary key autoincrement, at integer not null, body text not null)");
      await this.ctx.storage.put("owner", token);
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return new Response(null, { status: 201 });
    }
    const owner = await this.ctx.storage.get<string>("owner");
    if (!owner) return new Response(null, { status: 404 });
    if (request.method === "DELETE") {
      if (token !== owner) return new Response(null, { status: 403 });
      await this.alarm();
      return new Response(null, { status: 204 });
    }
    if (request.headers.get("upgrade") !== "websocket") return new Response(null, { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const after = Number(new URL(request.url).searchParams.get("after")) || 0;
    const rows = sql.exec<Row>("select n, at, body from messages where n > ? order by n", after).toArray();
    server.send(JSON.stringify({ messages: rows }));
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string" || data.length > MAX_BODY_CHARS || !/^[\w-]+$/.test(data)) return ws.close(1008, "unreadable message");
    const minute = Math.floor(Date.now() / 60_000);
    const sent = this.sent.get(ws);
    const count = sent?.minute === minute ? sent.count + 1 : 1;
    this.sent.set(ws, { minute, count });
    if (count > PER_MINUTE) return ws.close(1008, "too many messages");
    const { sql } = this.ctx.storage;
    const row = sql.exec<Row>("insert into messages (at, body) values (?, ?) returning n, at, body", Date.now(), data).one();
    sql.exec("delete from messages where n <= ?", row.n - KEPT);
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    const frame = JSON.stringify({ messages: [row] });
    for (const socket of this.ctx.getWebSockets()) socket.send(frame);
  }

  webSocketClose(ws: WebSocket): void {
    this.sent.delete(ws);
  }

  /** Ends the discussion for everyone. */
  async alarm(): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) socket.close(CLOSED, "closed");
    await this.ctx.storage.deleteAll();
  }
}
