/// <reference types="@cloudflare/workers-types" />
export { Room } from "./room";
// Keeps the encrypted files and discussions behind the links of Claake Taff. The key is in the part of the link after `#`, which
// browsers never send: this Worker cannot read what it stores. Format of a file: `crates/claakecode-taff/src/share.rs`.

interface Env {
  ASSETS: Fetcher;
  FILES: KVNamespace;
  ROOMS: DurableObjectNamespace;
  UPLOADS: RateLimit;
}

/** Same limit in share.rs. */
const MAX_BYTES = 8_000_000;
/** Counted again at each change of the file. */
const KEPT_SECONDS = 365 * 24 * 3600;
const ID = /^[A-Za-z0-9_-]{16}$/;

const VIEWER_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; frame-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** Same policy as CONTENT_POLICY in crates/claakecode-taff/src/pages.rs. */
const CONTENT_POLICY =
  "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

const status = (code: number) => new Response(null, { status: code, headers: { "cache-control": "no-store" } });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response("ok");
    if (pathname === "/v1/files") return request.method === "POST" ? create(request, env) : status(405);
    const id = pathname.match(/^\/v1\/files\/([^/]+)$/)?.[1];
    if (id !== undefined) return ID.test(id) ? file(request, env, id) : status(404);
    if (pathname === "/v1/rooms") return request.method === "POST" ? createRoom(request, env) : status(405);
    const room = pathname.match(/^\/v1\/rooms\/([^/]+)$/)?.[1];
    if (room !== undefined) return ID.test(room) ? env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request) : status(404);
    if (request.method !== "GET") return status(405);
    if (pathname === "/frame") return asset(request, env, "/frame.html", CONTENT_POLICY);
    if (/^\/(viewer|room|seal)\.(js|css)$/.test(pathname)) return asset(request, env, pathname, VIEWER_POLICY);
    if (pathname.startsWith("/s/") && ID.test(pathname.slice(3))) {
      // Safari does not count a socket to this same address as 'self'.
      const { host, protocol } = new URL(request.url);
      const socket = `${protocol === "https:" ? "wss" : "ws"}://${host}`;
      return asset(request, env, "/room.html", VIEWER_POLICY.replace("connect-src 'self'", `connect-src 'self' ${socket}`));
    }
    return ID.test(pathname.slice(1)) ? asset(request, env, "/viewer.html", VIEWER_POLICY) : status(404);
  },
} satisfies ExportedHandler<Env>;

async function asset(request: Request, env: Env, path: string, policy: string): Promise<Response> {
  const found = await env.ASSETS.fetch(new URL(path, request.url));
  const headers = new Headers(found.headers);
  headers.set("content-security-policy", policy);
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex");
  return new Response(found.body, { status: found.status, headers });
}

async function create(request: Request, env: Env): Promise<Response> {
  const { success } = await env.UPLOADS.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  if (!success) return status(429);
  const bytes = await body(request);
  if (!bytes) return status(413);
  const id = random(12);
  const editToken = random(32);
  await env.FILES.put(id, bytes, { expirationTtl: KEPT_SECONDS, metadata: { token: await digest(editToken) } });
  return Response.json({ id, editToken }, { status: 201 });
}

async function createRoom(request: Request, env: Env): Promise<Response> {
  const { success } = await env.UPLOADS.limit({ key: request.headers.get("cf-connecting-ip") ?? "unknown" });
  if (!success) return status(429);
  const id = random(12);
  const ownerToken = random(32);
  const headers = { authorization: `Bearer ${ownerToken}` };
  await env.ROOMS.get(env.ROOMS.idFromName(id)).fetch(request.url, { method: "POST", headers });
  return Response.json({ id, ownerToken }, { status: 201 });
}

async function file(request: Request, env: Env, id: string): Promise<Response> {
  if (request.method === "GET") {
    const bytes = await env.FILES.get(id, "stream");
    if (!bytes) return status(404);
    return new Response(bytes, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
  }
  if (request.method !== "PUT" && request.method !== "DELETE") return status(405);
  const { value, metadata } = await env.FILES.getWithMetadata<{ token: string }>(id, "stream");
  if (!value || !metadata) return status(404);
  await value.cancel();
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if ((await digest(token)) !== metadata.token) return status(403);
  if (request.method === "DELETE") {
    await env.FILES.delete(id);
    return status(204);
  }
  const bytes = await body(request);
  if (!bytes) return status(413);
  await env.FILES.put(id, bytes, { expirationTtl: KEPT_SECONDS, metadata });
  return status(204);
}

/** The bytes sent, or null when there are none or too many. */
async function body(request: Request): Promise<ArrayBuffer | null> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
  const bytes = await request.arrayBuffer();
  return bytes.byteLength > 0 && bytes.byteLength <= MAX_BYTES ? bytes : null;
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const random = (length: number) => base64Url(crypto.getRandomValues(new Uint8Array(length)));

const digest = async (text: string) =>
  base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
