import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PRIME_LICENSE_DEST, PRIME_LICENSE_SOURCE } from "./prepare-prime-sidecar.mjs";

test("committed prime-agent MIT notice keeps the upstream copyright lines", async () => {
  const text = await readFile(PRIME_LICENSE_SOURCE, "utf8");
  assert.match(text, /^The MIT License \(MIT\)/);
  assert.match(text, /Copyright \(c\) 2025-2026 Prime Intellect Ltd\./);
  assert.match(text, /Copyright \(c\) 2025 Mario Zechner/);
  assert.match(text, /The above copyright notice and this permission notice shall be included in all\s+copies or substantial portions of the Software\./);
});

test("the notice is installed inside the packaged prime/ resources", async () => {
  const conf = JSON.parse(await readFile(new URL("../src-tauri/tauri.prime.conf.json", import.meta.url), "utf8"));
  assert.equal(conf.bundle.resources["prime/"], "prime/");
  assert.match(PRIME_LICENSE_DEST, /src-tauri\/prime\/LICENSE$/);
});

test("third-party notices credit the engine and point to the notice file", async () => {
  const notices = await readFile(new URL("../src-tauri/bundled-skills/THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  assert.match(notices, /prime-agent-MIT\.txt/);
  assert.match(notices, /Prime Intellect Ltd\./);
});
