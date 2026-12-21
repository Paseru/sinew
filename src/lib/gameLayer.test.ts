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

const { readGameLayer, setGameLayer } = await import("./gameLayer");

beforeEach(() => store.clear());

test("the game layer is on until the user switches it off", () => {
  assert.equal(readGameLayer(), true);
  setGameLayer(false);
  assert.equal(readGameLayer(), false);
  setGameLayer(true);
  assert.equal(readGameLayer(), true);
});
