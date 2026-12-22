import { test } from "node:test";
import assert from "node:assert/strict";
import { applyEvent, beginTurn, firstCodeLine, initialStateFromHistory } from "../components/chat/stream";
import type { AgentEvent, ChatMessage } from "../types";

const usageEvent = (input: number, cacheRead: number, total: number): AgentEvent => ({
  type: "token_usage",
  provider: "anthropic",
  model: "m",
  context_window: 0,
  preferred_window: 128_000,
  max_output_tokens: 0,
  usage: {
    input_tokens: input,
    output_tokens: 10,
    total_tokens: total,
    reasoning_tokens: 0,
    cache_read_tokens: cacheRead,
    cache_creation_tokens: 0,
  },
});

const reduce = (events: AgentEvent[]) =>
  events.reduce(applyEvent, initialStateFromHistory([]));

test("token_usage sums over the model calls of the turn", () => {
  const state = reduce([{ type: "turn_started" }, usageEvent(100, 400, 510), usageEvent(50, 600, 660)]);
  assert.equal(state.turnUsage?.calls, 2);
  assert.equal(state.turnUsage?.input, 150);
  assert.equal(state.turnUsage?.cacheRead, 1000);
});

test("a new turn restarts the usage counters", () => {
  const first = reduce([{ type: "turn_started" }, usageEvent(100, 0, 110), { type: "turn_finished" }]);
  assert.equal(first.turnUsage?.calls, 1);
  assert.equal(beginTurn(first).turnUsage, undefined);
});

test("rlm_agents replaces the list of sub-agents", () => {
  const agent = { id: "a", name: "worker", model: "anthropic/m", status: "running" as const, activity: null };
  const state = reduce([
    { type: "rlm_agents", agents: [agent] },
    { type: "rlm_agents", agents: [{ ...agent, status: "completed" }] },
  ]);
  assert.deepEqual(state.rlmAgents?.map((a) => a.status), ["completed"]);
  assert.deepEqual(reduce([{ type: "rlm_agents", agents: [] }]).rlmAgents, []);
});

test("an ipython cell keeps its code, output and restart flag", () => {
  const args = JSON.stringify({ code: "# note\nx = 1\nprint(x)" }, null, 2);
  const state = reduce([
    { type: "turn_started" },
    { type: "tool_started", id: "t1", name: "ipython" },
    { type: "tool_ready", id: "t1", summary: "x = 1", args_pretty: args },
    {
      type: "tool_finished",
      id: "t1",
      output: "1",
      is_error: false,
      file_changes: [],
      images: [],
      meta: { kernelRestarted: true },
    },
  ]);
  const tool = state.blocks.find((b) => b.kind === "tool");
  assert.ok(tool && tool.kind === "tool");
  assert.equal(tool.name, "ipython");
  assert.equal(tool.status, "done");
  assert.equal(tool.output, "1");
  assert.equal(tool.argsPretty, args);
  assert.equal(tool.meta?.kernelRestarted, true);
});

test("a stored ipython call comes back as a card after reload", () => {
  const history: ChatMessage[] = [
    { role: "user", parts: [{ type: "text", text: "go" }] },
    {
      role: "assistant",
      parts: [
        { type: "tool_call", id: "t1", name: "ipython", input: { code: "\n# c\nraise ValueError('x')" } },
      ],
    },
    { role: "user", parts: [{ type: "tool_result", tool_call_id: "t1", content: "ValueError: x", is_error: true }] },
  ] as ChatMessage[];
  const tool = initialStateFromHistory(history).blocks.find((b) => b.kind === "tool");
  assert.ok(tool && tool.kind === "tool");
  assert.equal(tool.status, "error");
  assert.equal(tool.summary, "raise ValueError('x')");
  assert.equal(tool.output, "ValueError: x");
});

test("firstCodeLine skips blanks and comments and cuts long lines", () => {
  assert.equal(firstCodeLine("\n  \n# c\n  import os\nx"), "import os");
  assert.equal(firstCodeLine("# only"), undefined);
  assert.equal(firstCodeLine("y".repeat(200))?.length, 120);
});

test("an Ask or Plan change warning saved with the chat is shown again after a reload", () => {
  const history: ChatMessage[] = [
    { role: "user", parts: [{ type: "text", text: "explain" }] },
    { role: "assistant", parts: [{ type: "text", text: "Here it is." }] },
    {
      role: "assistant",
      parts: [
        {
          type: "text",
          text: "The agent changed files in Ask mode: a.rs. Ask is an instruction, not a lock. Nothing was reverted.",
          meta: { mode_change_notice: true, ui_only: true },
        },
      ],
    },
  ];
  const kinds = initialStateFromHistory(history).blocks.map((block) => block.kind);
  assert.deepEqual(kinds, ["user-text", "assistant-text", "mode-notice"]);
});

test("repeated compaction failures leave one notice and do not stop the turn", () => {
  const state = reduce([
    { type: "turn_started" },
    { type: "compaction_failed", message: "first" },
    { type: "compaction_failed", message: "second" },
  ]);
  const notices = state.blocks.filter((block) => block.kind === "compaction-failed");
  assert.deepEqual(notices.map((block) => block.detail), ["second"]);
  assert.equal(state.status, "streaming");
});
