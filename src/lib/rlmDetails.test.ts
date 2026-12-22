import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  },
  window: { addEventListener() {}, removeEventListener() {} },
});

const { isQuietPythonCell, readRlmDetails, setRlmDetails } = await import("./rlmDetails");

beforeEach(() => store.clear());

test("RLM details are hidden until the user switches them on", () => {
  assert.equal(readRlmDetails(), false);
  setRlmDetails(true);
  assert.equal(readRlmDetails(), true);
  setRlmDetails(false);
  assert.equal(readRlmDetails(), false);
});

test("the quiet view leaves out Python cells, except the ones the user must see", () => {
  assert.equal(isQuietPythonCell({ name: "ipython" }), true);
  assert.equal(isQuietPythonCell({ name: "ipython", isError: true }), false);
  assert.equal(isQuietPythonCell({ name: "ipython", approvalPending: true }), false);
  assert.equal(isQuietPythonCell({ name: "ipython", images: [{}] }), false);
  assert.equal(isQuietPythonCell({ name: "bash" }), false);
});
