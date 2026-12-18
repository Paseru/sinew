// Dev helper for the desktop Rust live test (not a test file): relay + fake GitHub + two signed-in desktop users.
// Usage: node test/party-e2e-env.mjs <out.json>   Ports: GitHub 8835, relay 8836, inspector 9276.
// Writes {"base","alice":{"token","login"},"bob":{...}} to <out.json>, prints "ready", runs until SIGTERM/SIGINT.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import { startRelay } from "./wrangler.mjs";

const out = process.argv[2];
if (!out) throw new Error("usage: node test/party-e2e-env.mjs <out.json>");

const GITHUB_PORT = 8835;
const users = {
  "code-alice": { id: 501, login: "alice", name: "Alice" },
  "code-bob": { id: 502, login: "bob", name: "Bob" },
};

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

const relay = await startRelay(8836, 9276, {
  GITHUB_CLIENT_ID: "test-client",
  GITHUB_CLIENT_SECRET: "test-secret",
  ALLOWED_GITHUB_LOGINS: "alice,bob",
  GITHUB_OAUTH_URL: `http://127.0.0.1:${GITHUB_PORT}`,
  GITHUB_API_URL: `http://127.0.0.1:${GITHUB_PORT}`,
});

function shutdown() {
  relay.stop();
  github.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

async function signIn(login) {
  const nonce = crypto.randomBytes(16).toString("hex");
  const start = await fetch(`${relay.base}/v1/auth/github/start?client=desktop&port=54321&nonce=${nonce}`, { redirect: "manual" });
  const stateCookie = start.headers.getSetCookie().find((c) => c.startsWith("claake_oauth_state=")).split(";")[0];
  const authorize = new URL(start.headers.get("location"));
  authorize.searchParams.set("login_hint", `code-${login}`);
  const fromGithub = await fetch(authorize, { redirect: "manual" });
  const callback = await fetch(fromGithub.headers.get("location"), { redirect: "manual", headers: { cookie: stateCookie } });
  const code = new URL(callback.headers.get("location")).searchParams.get("code");
  const res = await fetch(`${relay.base}/v1/auth/desktop/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, nonce }),
  });
  if (!res.ok) throw new Error(`sign-in failed for ${login}: ${res.status}`);
  return { token: (await res.json()).data.token, login };
}

const env = { base: relay.base, alice: await signIn("alice"), bob: await signIn("bob") };
fs.writeFileSync(out, JSON.stringify(env));
console.log("ready");
