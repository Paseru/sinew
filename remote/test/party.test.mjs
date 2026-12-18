// Party: friends, rooms, invites with live hints, and the PartyHub relay (membership, key relay, replay).
// Ports: relay 8826 (inspector 9266), fake GitHub 8825.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import WebSocket from "ws";
import { startRelay } from "./wrangler.mjs";

const GITHUB_PORT = 8825;
const LOGINS = ["alice", "bob", "carol", "dave", "erin", "frank", "gina", "mallory"];
const users = Object.fromEntries(LOGINS.map((login, i) => [`code-${login}`, { id: 401 + i, login, name: login }]));

const github = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${GITHUB_PORT}`);
  if (url.pathname === "/login/oauth/authorize") {
    const back = new URL(url.searchParams.get("redirect_uri"));
    back.searchParams.set("code", url.searchParams.get("login_hint"));
    back.searchParams.set("state", url.searchParams.get("state"));
    res.writeHead(302, { location: back.toString() }).end();
  } else if (url.pathname === "/login/oauth/access_token") {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { code } = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(users[code] ? { access_token: `tok-${code}` } : { error: "bad" }));
    });
  } else if (url.pathname === "/user") {
    const user = users[(req.headers.authorization || "").replace("Bearer tok-", "")];
    if (!user) return res.writeHead(401).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...user, avatar_url: null }));
  } else res.writeHead(404).end();
});
await new Promise((resolve) => github.listen(GITHUB_PORT, "127.0.0.1", resolve));

const relay = await startRelay(8826, 9266, {
  GITHUB_CLIENT_ID: "test-client",
  GITHUB_CLIENT_SECRET: "test-secret",
  ALLOWED_GITHUB_LOGINS: LOGINS.join(","),
  GITHUB_OAUTH_URL: `http://127.0.0.1:${GITHUB_PORT}`,
  GITHUB_API_URL: `http://127.0.0.1:${GITHUB_PORT}`,
});
const BASE = relay.base;
const WS_BASE = BASE.replace(/^http/, "ws");
const sockets = new Set();
test.after(() => {
  for (const ws of sockets) ws.terminate();
  relay.stop();
  github.close();
});

async function api(method, path, { token, cookie, origin, data } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { cookie } : {}),
      ...(origin ? { origin } : {}),
      ...(data !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function githubCallback(login, query = "") {
  const start = await fetch(`${BASE}/v1/auth/github/start${query}`, { redirect: "manual" });
  const stateCookie = start.headers.getSetCookie().find((c) => c.startsWith("claake_oauth_state="));
  const authorize = new URL(start.headers.get("location"));
  authorize.searchParams.set("login_hint", `code-${login}`);
  const fromGithub = await fetch(authorize, { redirect: "manual" });
  return fetch(fromGithub.headers.get("location"), { redirect: "manual", headers: { cookie: stateCookie.split(";")[0] } });
}

/** Desktop account: returns the Bearer token. */
async function signIn(login) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const back = new URL((await githubCallback(login, `?client=desktop&port=54321&nonce=${nonce}`)).headers.get("location"));
  const res = await api("POST", "/v1/auth/desktop/token", { data: { code: back.searchParams.get("code"), nonce } });
  assert.equal(res.status, 200);
  return res.body.data.token;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 400));

/** Wraps a ws: collects JSON frames and resolves `closed` with { code, reason }. */
function track(ws) {
  sockets.add(ws);
  const frames = [];
  const closed = new Promise((done) => ws.on("close", (code, reason) => {
    sockets.delete(ws);
    done({ code, reason: reason.toString() });
  }));
  ws.on("message", (data) => frames.push(JSON.parse(data.toString())));
  return { ws, frames, closed };
}

async function waitFor(socket, predicate, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = socket.frames.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`no matching frame; got ${JSON.stringify(socket.frames)}`);
}
const ofType = (type) => (frame) => frame.type === type;

/** Desktop event socket: resolves once the server says ready. */
async function eventSocket(token) {
  const { ticket } = (await api("POST", "/v1/tickets/events/token", { token })).body.data;
  const socket = track(new WebSocket(`${WS_BASE}/v1/tickets/events?ticket=${encodeURIComponent(ticket)}`));
  await waitFor(socket, ofType("ready"));
  return socket;
}

/** Party socket: resolves with { ws, frames, closed } after party_joined, or { status } when refused. */
function partySocket(token, { partyId, fp = FP, pk } = {}) {
  const query = new URLSearchParams({ partyId, fp, ...(pk ? { pk } : {}) });
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}/v1/party/ws?${query}`, { headers: { authorization: `Bearer ${token}` } });
    const socket = track(ws);
    ws.on("unexpected-response", (_req, res) => {
      sockets.delete(ws);
      resolve({ status: res.statusCode });
      ws.terminate();
    });
    ws.on("error", (err) => (ws.readyState === WebSocket.CONNECTING ? undefined : reject(err)));
    ws.on("message", (data) => {
      if (JSON.parse(data.toString()).type === "party_joined") resolve(socket);
    });
  });
}

const sendJson = (socket, frame) => socket.ws.send(JSON.stringify(frame));
const newPk = () => crypto.randomBytes(32).toString("base64");
const FP = "a".repeat(64);
const PARTY = `party_${crypto.randomBytes(16).toString("hex")}`;
const tokens = {};
for (const login of LOGINS) tokens[login] = await signIn(login);
const keys = { alice: newPk(), bob: newPk(), carol: newPk() };

async function befriend(a, b) {
  const sent = await api("POST", "/v1/friends/request", { token: tokens[a], data: { login: b } });
  assert.equal(sent.status, 201);
  assert.equal((await api("POST", `/v1/friends/${sent.body.data.friend.id}/accept`, { token: tokens[b] })).status, 200);
}
const friendsOf = async (login) => (await api("GET", "/v1/friends", { token: tokens[login] })).body.data.friends;
const invite = (from, toLogin, partyId = PARTY) => api("POST", "/v1/party/invites", { token: tokens[from], data: { partyId, toLogin } });
const respond = (login, inviteId, accept) => api("POST", `/v1/party/invites/${inviteId}`, { token: tokens[login], data: { accept } });
const pending = async (login) => (await api("GET", "/v1/party/invites", { token: tokens[login] })).body.data.invites;

test("friend requests hint the target, accepting hints the requester and shows who is online", async () => {
  const bobEvents = await eventSocket(tokens.bob);
  const aliceEvents = await eventSocket(tokens.alice);

  const sent = await api("POST", "/v1/friends/request", { token: tokens.alice, data: { login: "@Bob" } });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.data.friend.status, "pending_out");
  await waitFor(bobEvents, ofType("friends_changed"));
  assert.deepEqual((await friendsOf("bob")).map((f) => [f.login, f.status, f.online]), [["alice", "pending_in", false]]);

  assert.equal((await api("POST", "/v1/friends/request", { token: tokens.alice, data: { login: "bob" } })).status, 400);
  assert.equal((await api("POST", "/v1/friends/request", { token: tokens.alice, data: { login: "alice" } })).status, 400);
  assert.equal((await api("POST", "/v1/friends/request", { token: tokens.alice, data: { login: "nobody" } })).status, 404);
  assert.equal((await api("POST", `/v1/friends/${sent.body.data.friend.id}/accept`, { token: tokens.alice })).status, 404);

  assert.equal((await api("POST", `/v1/friends/${sent.body.data.friend.id}/accept`, { token: tokens.bob })).status, 200);
  await waitFor(aliceEvents, ofType("friends_changed"));
  assert.deepEqual((await friendsOf("alice")).map((f) => [f.login, f.status, f.online]), [["bob", "accepted", true]]);

  await befriend("alice", "carol");
  const alice = await friendsOf("alice");
  assert.equal(alice.find((f) => f.login === "carol").online, false, "carol has no event socket");
  assert.equal(alice.find((f) => f.login === "bob").online, true);

  bobEvents.ws.close();
  await bobEvents.closed;
  await settle();
  assert.equal((await friendsOf("alice")).find((f) => f.login === "bob").online, false);
  aliceEvents.ws.close();
});

test("a request answered by a request accepts it, and removing a friend hints the other user", async () => {
  const malloryEvents = await eventSocket(tokens.mallory);
  const first = await api("POST", "/v1/friends/request", { token: tokens.carol, data: { login: "mallory" } });
  assert.equal(first.status, 201);
  const mutual = await api("POST", "/v1/friends/request", { token: tokens.mallory, data: { login: "carol" } });
  assert.equal(mutual.status, 201);
  assert.equal(mutual.body.data.friend.status, "accepted");
  assert.equal(mutual.body.data.friend.id, first.body.data.friend.id);
  assert.equal((await friendsOf("carol")).find((f) => f.login === "mallory").status, "accepted");

  malloryEvents.frames.length = 0;
  assert.equal((await api("DELETE", `/v1/friends/${first.body.data.friend.id}`, { token: tokens.carol })).status, 200);
  await waitFor(malloryEvents, ofType("friends_changed"));
  assert.equal((await friendsOf("mallory")).length, 0);
  malloryEvents.ws.close();
});

test("a party is registered once by its owner, and cookie writes need a same-origin Origin", async () => {
  const body = { partyId: PARTY, slug: "feature", repoFingerprint: FP };
  const created = await api("POST", "/v1/party", { token: tokens.alice, data: body });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.data.party, { id: PARTY, slug: "feature", repoFingerprint: FP, ownerLogin: "alice" });
  const again = await api("POST", "/v1/party", { token: tokens.alice, data: body });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.data, created.body.data);
  const stolen = await api("POST", "/v1/party", { token: tokens.bob, data: body });
  assert.equal(stolen.status, 409);
  assert.equal(stolen.body.error.code, "party_exists");
  assert.equal((await api("POST", "/v1/party", { token: tokens.alice, data: { ...body, partyId: "party_nope" } })).status, 400);
  assert.equal((await api("POST", "/v1/party", { token: tokens.alice, data: { ...body, partyId: `party_${"b".repeat(32)}`, repoFingerprint: "x" } })).status, 400);
  assert.equal((await api("POST", "/v1/party", { data: body })).status, 401);

  const callback = await githubCallback("alice");
  const cookie = callback.headers.getSetCookie().find((c) => c.startsWith("claake_session=")).split(";")[0];
  assert.equal((await api("POST", "/v1/party", { cookie, data: body })).status, 403);
  assert.equal((await api("POST", "/v1/party", { cookie, origin: BASE, data: body })).status, 200);
});

test("invites need a friend and a member inviter, refresh instead of duplicating, and hint the invitee", async () => {
  await befriend("alice", "dave");
  await befriend("alice", "erin");
  await befriend("alice", "frank");
  await befriend("alice", "gina");

  assert.equal((await invite("alice", "mallory")).body.error.code, "not_friends");
  assert.equal((await invite("alice", "nobody")).body.error.code, "user_not_found");
  assert.equal((await invite("alice", "bob", `party_${"c".repeat(32)}`)).body.error.code, "party_not_found");
  const outsider = await invite("bob", "carol");
  assert.equal(outsider.status, 403);
  assert.equal(outsider.body.error.code, "not_member");

  const bobEvents = await eventSocket(tokens.bob);
  const sent = await invite("alice", "@Bob");
  assert.equal(sent.status, 201);
  assert.ok(sent.body.data.expiresAtMs > Date.now());
  await waitFor(bobEvents, ofType("party_invites_changed"));

  const refreshed = await invite("alice", "bob");
  assert.equal(refreshed.status, 201);
  assert.equal(refreshed.body.data.inviteId, sent.body.data.inviteId);
  const list = await pending("bob");
  assert.equal(list.length, 1);
  assert.deepEqual(
    { id: list[0].id, party_id: list[0].party_id, slug: list[0].slug, repo_fingerprint: list[0].repo_fingerprint, from_login: list[0].from_login },
    { id: sent.body.data.inviteId, party_id: PARTY, slug: "feature", repo_fingerprint: FP, from_login: "alice" },
  );

  const aliceEvents = await eventSocket(tokens.alice);
  assert.equal((await respond("carol", sent.body.data.inviteId, true)).status, 404, "only the invitee can answer");
  const accepted = await respond("bob", sent.body.data.inviteId, true);
  assert.deepEqual(accepted.body.data, { id: sent.body.data.inviteId, status: "accepted" });
  await waitFor(aliceEvents, ofType("party_invites_changed"));
  assert.equal((await pending("bob")).length, 0);
  assert.equal((await respond("bob", sent.body.data.inviteId, true)).status, 404);
  // Inviting a member again is how one rejoins after an app restart.
  const rejoin = await invite("alice", "bob");
  assert.equal(rejoin.status, 201);
  assert.equal((await respond("bob", rejoin.body.data.inviteId, true)).body.data.status, "accepted");

  // A member can invite too.
  const back = await invite("bob", "alice");
  assert.equal(back.status, 201);
  assert.equal((await respond("alice", back.body.data.inviteId, false)).body.data.status, "declined");
  bobEvents.ws.close();
  aliceEvents.ws.close();
});

test("a Party holds at most 6 members: invites and accepts both refuse the 7th", async () => {
  for (const login of ["carol", "dave", "erin"]) {
    const sent = await invite("alice", login);
    assert.equal(sent.status, 201);
    assert.equal((await respond(login, sent.body.data.inviteId, true)).status, 200);
  }
  // 5 members: gina and frank both hold an invite, but only one seat is left.
  const forGina = await invite("alice", "gina");
  const forFrank = await invite("alice", "frank");
  assert.equal((await respond("frank", forFrank.body.data.inviteId, true)).status, 200);
  const full = await respond("gina", forGina.body.data.inviteId, true);
  assert.equal(full.status, 409);
  assert.equal(full.body.error.code, "party_full");
  assert.equal((await invite("alice", "gina")).body.error.code, "party_full");
  // Declining stays possible.
  assert.equal((await respond("gina", forGina.body.data.inviteId, false)).body.data.status, "declined");

  // A full party still lets a member rejoin; leaving ends the membership and frees the seat.
  const rejoin = await invite("alice", "erin");
  assert.equal((await respond("erin", rejoin.body.data.inviteId, true)).status, 200);
  const left = await api("POST", `/v1/party/${PARTY}/leave`, { token: tokens.erin });
  assert.deepEqual(left.body.data, { left: PARTY });
  assert.equal((await partySocket(tokens.erin, { partyId: PARTY, pk: newPk() })).status, 403);
  const back = await invite("alice", "erin");
  assert.equal(back.status, 201, "the seat is free again");
  assert.equal((await respond("erin", back.body.data.inviteId, true)).status, 200);
});

test("the party socket refuses non-members, a wrong repo and a bad key, and accepts members", async () => {
  const refused = async (token, options) => (await partySocket(token, options)).status;
  assert.equal(await refused(tokens.gina, { partyId: PARTY, pk: newPk() }), 403, "not a member");
  assert.equal(await refused(tokens.alice, { partyId: PARTY, fp: "b".repeat(64) }), 403, "wrong repository");
  assert.equal(await refused(tokens.alice, { partyId: `party_${"d".repeat(32)}` }), 404, "unknown party");
  assert.equal(await refused(tokens.alice, { partyId: PARTY, pk: "not-a-key" }), 400);
  assert.equal(await refused(tokens.alice, { partyId: "nope" }), 400);
  assert.equal(await refused("not-a-token", { partyId: PARTY }), 401);
});

test("party_joined lists members and peers, and the newcomer is announced to the others", async () => {
  const alice = await partySocket(tokens.alice, { partyId: PARTY, pk: keys.alice });
  assert.ok(alice.ws, "alice joins");
  const first = alice.frames.find(ofType("party_joined"));
  assert.deepEqual({ partyId: first.partyId, latestSeq: first.latestSeq, members: first.members, peers: first.peers }, { partyId: PARTY, latestSeq: 0, members: ["alice"], peers: [] });

  const bob = await partySocket(tokens.bob, { partyId: PARTY, pk: keys.bob });
  const joined = bob.frames.find(ofType("party_joined"));
  assert.deepEqual(joined.members.slice().sort(), ["alice", "bob"]);
  assert.deepEqual(joined.peers, [{ login: "alice", pk: keys.alice, presence: "online", chatVisible: false }]);
  assert.deepEqual(
    await waitFor(alice, ofType("party_presence")),
    { type: "party_presence", login: "bob", status: "online", chatVisible: false },
  );

  const carol = await partySocket(tokens.carol, { partyId: PARTY });
  assert.deepEqual(
    carol.frames.find(ofType("party_joined")).peers.map((p) => [p.login, p.pk]).sort(),
    [["alice", keys.alice], ["bob", keys.bob]],
  );
  carol.ws.close();
  await carol.closed;
  await waitFor(alice, (f) => f.type === "party_member_left" && f.login === "carol");
  Object.assign(globalThis, { hubAlice: alice, hubBob: bob });
});

test("a key request carries the server-side key to the others, and a seal reaches only its recipient", async () => {
  const { hubAlice: alice, hubBob: bob } = globalThis;
  const carol = await partySocket(tokens.carol, { partyId: PARTY, pk: keys.carol });
  alice.frames.length = 0;
  bob.frames.length = 0;

  sendJson(carol, { type: "party_key_request", pk: newPk(), fromLogin: "alice" });
  const forAlice = await waitFor(alice, ofType("party_key_request"));
  assert.deepEqual(forAlice, { type: "party_key_request", fromLogin: "carol", pk: keys.carol });
  await waitFor(bob, ofType("party_key_request"));
  await settle();
  assert.equal(carol.frames.filter(ofType("party_key_request")).length, 0, "not echoed to the requester");

  const seal = {
    type: "party_key_seal",
    partyId: PARTY,
    toLogin: "CAROL",
    senderPublicB64: keys.alice,
    nonceB64: crypto.randomBytes(24).toString("base64"),
    ciphertextB64: crypto.randomBytes(48).toString("base64"),
    keyEpoch: 1,
  };
  sendJson(alice, { ...seal, fromLogin: "mallory" });
  const sealed = await waitFor(carol, ofType("party_key_seal"));
  assert.deepEqual(sealed, { ...seal, fromLogin: "alice" });
  await settle();
  assert.equal(bob.frames.filter(ofType("party_key_seal")).length, 0, "bob is not the recipient");
  assert.equal(alice.frames.filter(ofType("party_key_seal")).length, 0);

  sendJson(alice, { ...seal, senderPublicB64: "bad" });
  assert.equal((await waitFor(alice, ofType("party_error"))).code, "invalid_public_key");
  Object.assign(globalThis, { hubCarol: carol });
});

test("ciphers are relayed with a sequence number and the sender login, and rejected when they carry plaintext", async () => {
  const { hubAlice: alice, hubBob: bob, hubCarol: carol } = globalThis;
  alice.frames.length = 0;
  bob.frames.length = 0;
  carol.frames.length = 0;
  const cipher = (n) => ({
    type: "party_cipher",
    partyId: PARTY,
    nonceB64: crypto.randomBytes(24).toString("base64"),
    ciphertextB64: `c${n}`,
    keyEpoch: 1,
  });
  const one = cipher(1);
  sendJson(alice, { ...one, seq: 99, fromLogin: "mallory" });
  const got = await waitFor(bob, ofType("party_cipher"));
  assert.deepEqual(got, { ...one, seq: 1, fromLogin: "alice" });
  await waitFor(carol, ofType("party_cipher"));
  await settle();
  assert.equal(alice.frames.filter(ofType("party_cipher")).length, 0, "not echoed to the sender");

  sendJson(bob, { ...cipher(2), text: "leak" });
  assert.equal((await waitFor(bob, ofType("party_error"))).code, "plaintext_forbidden");
  sendJson(bob, { ...cipher(2), partyId: `party_${"e".repeat(32)}` });
  await waitFor(bob, (f) => f.code === "party_mismatch");
  sendJson(bob, { type: "party_nonsense" });
  await waitFor(bob, (f) => f.code === "unknown_type");
  sendJson(bob, { type: "ping" });
  await waitFor(bob, ofType("pong"));

  // Frames 2 and 3 are sent while carol is away.
  carol.ws.close();
  await carol.closed;
  sendJson(bob, cipher(2));
  sendJson(alice, cipher(3));
  await waitFor(alice, (f) => f.type === "party_cipher" && f.seq === 2);
  await waitFor(bob, (f) => f.type === "party_cipher" && f.seq === 3);
});

test("a reconnecting member replays the cipher frames it missed", async () => {
  const carol = await partySocket(tokens.carol, { partyId: PARTY, pk: keys.carol });
  assert.equal(carol.frames.find(ofType("party_joined")).latestSeq, 3);
  sendJson(carol, { type: "party_sync", sinceSeq: 1 });
  const replay = await waitFor(carol, ofType("party_sync_replay"));
  assert.deepEqual(replay.frames.map((f) => [f.seq, f.ciphertextB64, f.fromLogin, f.keyEpoch]), [
    [2, "c2", "bob", 1],
    [3, "c3", "alice", 1],
  ]);
  sendJson(carol, { type: "party_sync", sinceSeq: 3 });
  await waitFor(carol, (f) => f.type === "party_sync_replay" && f !== replay && f.frames.length === 0);
  carol.ws.close();
});

test("a second socket of the same user keeps both open and both receive cipher frames; member_left only after both close", async () => {
  const { hubAlice: alice, hubBob: bob } = globalThis;
  alice.frames.length = 0;
  const second = await partySocket(tokens.bob, { partyId: PARTY });
  assert.deepEqual(second.frames.find(ofType("party_joined")).members.slice().sort(), ["alice", "bob"]);
  assert.deepEqual(second.frames.find(ofType("party_joined")).peers.map((p) => [p.login, p.pk]), [["alice", keys.alice]]);

  const cipher = { type: "party_cipher", partyId: PARTY, nonceB64: "AAAAAAAAAAAAAAAA", ciphertextB64: "c4", keyEpoch: 1 };
  sendJson(alice, cipher);
  await waitFor(bob, (f) => f.type === "party_cipher" && f.seq === 4);
  await waitFor(second, (f) => f.type === "party_cipher" && f.seq === 4);
  sendJson(bob, { ...cipher, ciphertextB64: "c5" });
  await waitFor(alice, (f) => f.type === "party_cipher" && f.seq === 5);
  await waitFor(second, (f) => f.type === "party_cipher" && f.seq === 5);

  // A seal for bob reaches both of his sockets.
  sendJson(alice, { type: "party_key_seal", partyId: PARTY, toLogin: "bob", senderPublicB64: keys.alice, nonceB64: "AAAAAAAAAAAAAAAA", ciphertextB64: "s", keyEpoch: 1 });
  await waitFor(bob, ofType("party_key_seal"));
  await waitFor(second, ofType("party_key_seal"));

  const leftBob = (f) => f.type === "party_member_left" && f.login === "bob";
  bob.ws.close();
  assert.equal((await bob.closed).code, 1000);
  await settle();
  assert.equal(alice.frames.filter(leftBob).length, 0, "bob still has an open socket");
  second.ws.close();
  assert.equal((await second.closed).code, 1000);
  assert.deepEqual(await waitFor(alice, leftBob), { type: "party_member_left", login: "bob", status: "offline", hostLogin: "alice" });
  alice.ws.close();
});
