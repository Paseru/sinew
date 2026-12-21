import { test } from "node:test";
import assert from "node:assert/strict";
import { fencedPython, pythonCodeOf } from "./pythonCell";

test("code is read from the pretty JSON arguments", () => {
  assert.equal(pythonCodeOf(JSON.stringify({ code: "x = 1\nprint(x)" }, null, 2)), "x = 1\nprint(x)");
});

test("missing, invalid or non-string code gives null", () => {
  assert.equal(pythonCodeOf(undefined), null);
  assert.equal(pythonCodeOf("{"), null);
  assert.equal(pythonCodeOf('{"code": 3}'), null);
});

test("the fence is longer than any backtick run in the code", () => {
  assert.equal(fencedPython("print(1)"), "```python\nprint(1)\n```");
  assert.equal(fencedPython("s = \"```\""), "````python\ns = \"```\"\n````");
});
