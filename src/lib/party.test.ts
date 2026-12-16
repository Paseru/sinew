import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_PARTY_CONFLICT_CHARS,
  MAX_PARTY_MEMBERS,
  MAX_PARTY_MESSAGE_CHARS,
  canPublishToParty,
  formatPartyBannerSummary,
  parsePartyCommand,
  remainingPartySlots,
  sortFriendsForLobby,
  type PartyFriend,
  type PartyStateView,
} from "./party";

const activeParty = (membersCount = 2): PartyStateView => ({
  active: true,
  partyId: "p_1",
  slug: "auth",
  baseBranch: "main",
  repoFingerprint: "a".repeat(64),
  publishMode: "manual",
  maxAutoReplies: 3,
  autoRepliesUsed: 0,
  shareContextWithAgent: true,
  members: Array.from({ length: membersCount }, (_, i) => ({
    login: `dev${i + 1}`,
    branch: `party/auth/dev${i + 1}`,
    harness: i % 2 === 0 ? "classic" : "rlm",
    isHost: i === 0,
  })),
  messages: [],
});

test("parsePartyCommand handles open, create, invite, send, leave and ignores plain text", () => {
  assert.equal(parsePartyCommand("bonjour"), null);
  assert.equal(parsePartyCommand("/partyx"), null);
  assert.deepEqual(parsePartyCommand("/party"), { kind: "open" });
  assert.deepEqual(parsePartyCommand("/party create auth-flow"), { kind: "create", slug: "auth-flow" });
  assert.deepEqual(parsePartyCommand("/party invite @Bob_42"), { kind: "invite", login: "bob_42" });
  assert.deepEqual(parsePartyCommand("/party send j'ai fini le schema"), {
    kind: "send",
    messageKind: "chat",
    body: "j'ai fini le schema",
  });
  assert.deepEqual(parsePartyCommand("/party send intent Refactoring auth.rs"), {
    kind: "send",
    messageKind: "intent",
    body: "Refactoring auth.rs",
  });
  assert.deepEqual(parsePartyCommand("/party leave"), { kind: "leave" });
  assert.equal(parsePartyCommand("/party invite")?.kind, "invalid");
  assert.equal(parsePartyCommand("/party send   ")?.kind, "invalid");
});

test("canPublishToParty enforces active party, non-empty text, and per-kind char caps", () => {
  const inactive: PartyStateView = { ...activeParty(0), active: false, partyId: null };
  assert.equal(canPublishToParty(inactive, "chat", "hi").ok, false);

  const party = activeParty(2);
  assert.equal(canPublishToParty(party, "chat", "   ").ok, false);
  assert.deepEqual(canPublishToParty(party, "chat", "Prêt pour le merge"), { ok: true });
  assert.equal(
    canPublishToParty(party, "chat", "x".repeat(MAX_PARTY_MESSAGE_CHARS + 1)).ok,
    false,
  );
  assert.deepEqual(
    canPublishToParty(party, "conflict", "x".repeat(MAX_PARTY_CONFLICT_CHARS)),
    { ok: true },
  );
  assert.equal(
    canPublishToParty(party, "conflict", "x".repeat(MAX_PARTY_CONFLICT_CHARS + 1)).ok,
    false,
  );
});

test("sortFriendsForLobby prioritizes accepted friends online on the same repo", () => {
  const list: PartyFriend[] = [
    { login: "zoe", online: false, sameRepo: false, status: "accepted" },
    { login: "bob", online: true, sameRepo: false, status: "accepted" },
    { login: "alice", online: true, sameRepo: true, status: "accepted" },
    { login: "carol", online: true, sameRepo: true, status: "pending_in" },
  ];
  const sorted = sortFriendsForLobby(list);
  assert.deepEqual(
    sorted.map((f) => f.login),
    ["alice", "bob", "zoe", "carol"],
  );
});

test("remainingPartySlots enforces 4-member cap and banner supports both classic and rlm", () => {
  assert.equal(MAX_PARTY_MEMBERS, 4);
  assert.equal(remainingPartySlots(activeParty(1)), 3);
  assert.equal(remainingPartySlots(activeParty(4)), 0);
  assert.equal(remainingPartySlots(activeParty(5)), 0);

  const classic = formatPartyBannerSummary(activeParty(3), "classic");
  const rlm = formatPartyBannerSummary(activeParty(3), "rlm");
  assert.ok(classic && classic.includes("3/4") && classic.includes("Classic"));
  assert.ok(rlm && rlm.includes("3/4") && rlm.includes("RLM"));
  assert.equal(formatPartyBannerSummary({ ...activeParty(0), active: false }, "classic"), null);
});
