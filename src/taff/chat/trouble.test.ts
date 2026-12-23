import assert from "node:assert/strict";
import { test } from "node:test";
import { troubleOf } from "./trouble";

test("the errors of the backend become everyday situations", () => {
  const cases: [string, string][] = [
    ["auth error: Anthropic login expired. Please reconnect Anthropic in Settings > Providers.", "account"],
    ["provider `anthropic` is not configured or missing credentials", "account"],
    ["rate limited: 429 usage limit reached", "limit"],
    ["context window exceeded: prompt is too long", "long"],
    ["tool loop limit reached (200)", "unfinished"],
    ["retryable stream error: Overloaded", "busy"],
    ["stream error: HTTP 503 upstream", "busy"],
    ["network error: error sending request for url (https://api.anthropic.com/v1/messages)", "connection"],
    ["model `x` is not supported", "other"],
  ];
  for (const [message, trouble] of cases) assert.equal(troubleOf(message), trouble, message);
});
