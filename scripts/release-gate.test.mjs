import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = name => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");

// Top-level job ids and their `needs` (inline or list form); enough for our flat workflow files.
function jobs(text) {
  const body = text.slice(text.search(/^jobs:\s*$/m) + 5);
  const result = {};
  for (const block of body.split(/^  (?=[A-Za-z0-9_-]+:\s*$)/m).slice(1)) {
    const id = block.match(/^([A-Za-z0-9_-]+):/)[1];
    const needs = block.match(/^    needs:\s*(.*(?:\n      - .*)*)$/m)?.[1] ?? "";
    result[id] = { block, needs: needs.match(/[A-Za-z0-9_-]+/g) ?? [] };
  }
  return result;
}

test("CI can be called from the release workflow", () => {
  assert.match(workflow("ci.yml"), /^on:\n  workflow_call:/m);
});

test("the release workflow runs CI on the released commit", () => {
  const verify = jobs(workflow("release.yml")).verify;
  assert.ok(verify, "release.yml needs a verify job");
  assert.match(verify.block, /^    uses: \.\/\.github\/workflows\/ci\.yml\s*$/m);
  assert.doesNotMatch(verify.block, /^    (if|continue-on-error):/m);
});

test("every release job waits for verify, directly or through another job", () => {
  const all = jobs(workflow("release.yml"));
  const reachesVerify = (id, seen = new Set()) => {
    if (id === "verify") return true;
    if (seen.has(id) || !all[id]) return false;
    seen.add(id);
    return all[id].needs.some(need => reachesVerify(need, seen));
  };
  for (const id of Object.keys(all)) assert.ok(reachesVerify(id), `${id} must depend on verify`);
});
