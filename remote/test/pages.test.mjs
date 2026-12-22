import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import WebSocket from "ws";
import { openMessage, openSealed, sealMessage } from "../pages/public/seal.js";

const base = "http://127.0.0.1:8797";
const state = fs.mkdtempSync(path.join(os.tmpdir(), "claake-pages-"));
let server;

before(async () => {
  const args = ["wrangler", "dev", "-c", "pages/wrangler.toml", "--port", "8797", "--inspector-port", "9237", "--persist-to", state];
  server = spawn("npx", args, { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "ignore", detached: true });
  for (let i = 0; i < 120; i++) {
    if (await fetch(`${base}/healthz`).then((answer) => answer.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("wrangler dev did not start");
});
after(() => {
  process.kill(-server.pid);
  fs.rmSync(state, { recursive: true, force: true });
});

const send = (method, where, body, token) =>
  fetch(`${base}/v1/files${where}`, { method, body, headers: token ? { authorization: `Bearer ${token}` } : {} });

test("a file sealed by the app opens with its key only", async () => {
  // Same bytes as in crates/claakecode-taff/src/share.rs.
  const sealed = Buffer.from("AgICAgICAgICAgICB9bJRhsiqIfzDxW8nw7s2tbYvdObj-Ia4aiQxRBEyH6qsBwSyoOhfuWRL3Y", "base64url");
  const bytes = sealed.buffer.slice(sealed.byteOffset, sealed.byteOffset + sealed.length);
  const file = await openSealed(bytes, Buffer.alloc(32, 1).toString("base64url"));
  assert.equal(file.name, "Quiz été.html");
  assert.equal(new TextDecoder().decode(file.content), "<p>ok</p>");
  await assert.rejects(openSealed(bytes, Buffer.alloc(32, 3).toString("base64url")));
});

test("only the computer that made a link can change or stop it", async () => {
  const created = await send("POST", "", "one");
  assert.equal(created.status, 201);
  const { id, editToken } = await created.json();
  const read = async () => (await send("GET", `/${id}`)).text();
  assert.equal(await read(), "one");

  for (const token of [undefined, "wrong"]) {
    assert.equal((await send("PUT", `/${id}`, "two", token)).status, 403);
    assert.equal((await send("DELETE", `/${id}`, undefined, token)).status, 403);
  }
  assert.equal((await send("PUT", `/${id}`, "two", editToken)).status, 204);
  assert.equal(await read(), "two");
  assert.equal((await send("DELETE", `/${id}`, undefined, editToken)).status, 204);
  assert.equal((await send("GET", `/${id}`)).status, 404);
});

test("an empty or huge file is refused", async () => {
  assert.equal((await send("POST", "", "")).status, 413);
  assert.equal((await send("POST", "", new Uint8Array(8_000_001))).status, 413);
});

test("a shared page is cut from the network and from the address that shows it", async () => {
  const frame = (await fetch(`${base}/frame`)).headers.get("content-security-policy");
  assert.match(frame, /^sandbox allow-scripts allow-forms allow-modals; default-src 'none';/);
  const rust = fs.readFileSync("../crates/claakecode-taff/src/pages.rs", "utf8");
  const policy = rust.match(/CONTENT_POLICY: &str = "([^"]+)"/)[1].replace(/\\\n\s*/g, "");
  assert.equal(frame, `${policy}; frame-ancestors 'self'`);
  const viewer = await fetch(`${base}/${"a".repeat(16)}`);
  assert.match(viewer.headers.get("content-security-policy"), /script-src 'self';.*frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/somewhere`)).status, 404);
});

/** A socket of a discussion, with the messages it received. */
async function enter(id, after = 0) {
  const socket = new WebSocket(`${base.replace("http", "ws")}/v1/rooms/${id}?after=${after}`);
  const received = [];
  let code = null;
  socket.on("message", (data) => String(data) !== "pong" && received.push(...JSON.parse(data).messages));
  socket.on("close", (reason) => (code = reason));
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject));
  const until = async (done) => {
    for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(done());
  };
  return { send: (body) => socket.send(body), received, has: (count) => until(() => received.length === count), closed: (value) => until(() => code === value) };
}

test("a discussion passes messages on, keeps them, and ends for everyone when its owner closes it", async () => {
  const { id, ownerToken } = await (await fetch(`${base}/v1/rooms`, { method: "POST" })).json();
  const [one, two] = [await enter(id), await enter(id)];
  one.send("first");
  await two.has(1);
  two.send("second");
  await one.has(2);
  assert.deepEqual(one.received.map(({ n, body }) => [n, body]), [[1, "first"], [2, "second"]]);

  const late = await enter(id, 1);
  await late.has(1);
  assert.equal(late.received[0].body, "second");
  late.send("not <base64>");
  await late.closed(1008);

  const close = (token) => fetch(`${base}/v1/rooms/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
  assert.equal((await close("wrong")).status, 403);
  assert.equal((await close(ownerToken)).status, 204);
  await one.closed(4001);
  assert.equal((await fetch(`${base}/v1/rooms/${id}`)).status, 404);
  assert.equal((await fetch(`${base}/v1/rooms/${"a".repeat(16)}`)).status, 404);
});

test("the messages of the app and of the page are the same", async () => {
  // Same bytes as in crates/claakecode-taff/src/rooms.rs.
  const key = Buffer.alloc(32, 1).toString("base64url");
  const message = await openMessage("AgICAgICAgICAgICfPSoPD4_ro_x9p6pfovg3MPYtM3Rk9ceHi7C11qQHRETXSQVGQrbm2UCcJ36XyhZkFcdUMZ6q0frfJHPRixIcrKB460yFXugcOAvQw", key);
  assert.deepEqual(message, { author: "a", name: "Zoé", kind: "text", text: "Ça va ?" });
  assert.deepEqual(await openMessage(await sealMessage(message, key), key), message);
});
