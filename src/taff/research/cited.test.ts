import assert from "node:assert/strict";
import { test } from "node:test";
import { citedUnread } from "./cited";

const read = (id: string, url: string) => ({ id, url, title: "", readMs: 0 });

test("a citation that was never opened is found, whatever the way it is written", () => {
  const sources = [read("arXiv:2310.08560", "https://arxiv.org/abs/2310.08560"), read("https://www.rust-lang.org/learn", "https://www.rust-lang.org/learn")];
  const answer = `Mesuré par [1] et [2].
1. MemGPT, https://arxiv.org/pdf/2310.08560v2
2. Rust, [doc](https://rust-lang.org/learn/).
3. Autre article, arXiv:2401.00001. Et https://doi.org/10.1145/3600006.3613165.`;
  assert.deepEqual(citedUnread(answer, sources), ["arXiv:2401.00001", "10.1145/3600006.3613165"]);
  assert.deepEqual(citedUnread("Rien à citer.", sources), []);
});
