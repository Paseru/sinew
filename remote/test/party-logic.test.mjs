import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["worker/party-logic.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
});
const party = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

const FP = "a".repeat(64);

test("repo fingerprint accepts only 64-char lowercase sha256 hex and rejects raw URLs", () => {
  assert.equal(party.isValidRepoFingerprint(FP), true);
  assert.equal(party.isValidRepoFingerprint("https://github.com/org/private-repo"), false);
  assert.equal(party.isValidRepoFingerprint("A".repeat(64)), false);
  assert.equal(party.isValidRepoFingerprint("abc123"), false);
});

test("canRequestFriend blocks self-invites, duplicates and blocked users", () => {
  assert.deepEqual(party.canRequestFriend("u1", "u1", null), { ok: false, code: "self_friend" });
  assert.deepEqual(party.canRequestFriend("u1", "u2", null), { ok: true });
  assert.deepEqual(
    party.canRequestFriend("u1", "u2", { requesterId: "u1", addresseeId: "u2", status: "accepted" }),
    { ok: false, code: "already_friends" },
  );
  assert.deepEqual(
    party.canRequestFriend("u1", "u2", { requesterId: "u2", addresseeId: "u1", status: "blocked" }),
    { ok: false, code: "blocked" },
  );
});

test("room membership caps at 6 members, checks repo fingerprint, and transfers host on leave", () => {
  const room = {
    partyId: "p1",
    repoFingerprint: FP,
    members: [
      { userId: "u1", login: "alice", isHost: true, joinedAtMs: 1 },
      { userId: "u2", login: "bob", isHost: false, joinedAtMs: 2 },
      { userId: "u3", login: "carol", isHost: false, joinedAtMs: 3 },
      { userId: "u4", login: "dave", isHost: false, joinedAtMs: 4 },
      { userId: "u5", login: "erin", isHost: false, joinedAtMs: 5 },
    ],
  };

  // Repo mismatch rejected
  assert.deepEqual(party.canJoinRoom(room, "u6", "b".repeat(64)), { ok: false, code: "repo_mismatch" });
  // 6th member allowed
  assert.deepEqual(party.canJoinRoom(room, "u6", FP), { ok: true });

  const fullRoom = {
    ...room,
    members: [...room.members, { userId: "u6", login: "frank", isHost: false, joinedAtMs: 6 }],
  };
  assert.deepEqual(party.canJoinRoom(fullRoom, "u7", FP), { ok: false, code: "party_full" });

  // Host leaves -> bob becomes host
  const afterLeave = party.removeMemberAndElectHost(fullRoom, "u1");
  assert.equal(afterLeave.members.length, 5);
  assert.equal(afterLeave.members[0].userId, "u2");
  assert.equal(afterLeave.members[0].isHost, true);
});

test("relay frame validator enforces opaque E2EE payload only and size cap", () => {
  assert.deepEqual(
    party.validateEncryptedRelayFrame({
      type: "party_cipher",
      partyId: "p1",
      keyEpoch: 1,
      nonceB64: "AAAAAAAAAAAAAAAA",
      ciphertextB64: "ZW5jcnlwdGVk",
    }),
    { ok: true },
  );
  // Plaintext keys are forbidden on the relay
  assert.deepEqual(
    party.validateEncryptedRelayFrame({
      type: "party_cipher",
      partyId: "p1",
      keyEpoch: 1,
      nonceB64: "AAAAAAAAAAAAAAAA",
      ciphertextB64: "ZW5jcnlwdGVk",
      body: "leak",
    }),
    { ok: false, code: "plaintext_forbidden" },
  );
  // Oversized ciphertext rejected
  assert.deepEqual(
    party.validateEncryptedRelayFrame({
      type: "party_cipher",
      partyId: "p1",
      keyEpoch: 1,
      nonceB64: "AAAAAAAAAAAAAAAA",
      ciphertextB64: "A".repeat(party.MAX_RELAY_FRAME_BYTES + 100),
    }),
    { ok: false, code: "frame_too_large" },
  );
});

test("presence and read-receipt frames enforce visible online reader and ring buffer replay", () => {
  assert.deepEqual(
    party.validatePresenceFrame({ type: "party_presence", status: "afk", chatVisible: false }),
    { ok: true },
  );
  assert.deepEqual(
    party.validatePresenceFrame({ type: "party_presence", status: "sleeping", chatVisible: false }),
    { ok: false, code: "invalid_status" },
  );

  // Seen receipt rejected if member is AFK or does not have chat visible on screen
  assert.deepEqual(
    party.validateSeenFrame({ type: "party_seen", messageId: "pm_1", chatVisible: false }, "online"),
    { ok: false, code: "chat_not_visible" },
  );
  assert.deepEqual(
    party.validateSeenFrame({ type: "party_seen", messageId: "pm_1", chatVisible: true }, "afk"),
    { ok: false, code: "member_afk" },
  );
  assert.deepEqual(
    party.validateSeenFrame({ type: "party_seen", messageId: "pm_1", chatVisible: true }, "online"),
    { ok: true },
  );

  // Ring buffer caps at maxEntries and replays frames after lastSeq (for wake-from-sleep / mobile reconnect)
  let buf = [];
  for (let i = 1; i <= 5; i++) {
    buf = party.appendCipherBuffer(buf, { seq: i, ciphertextB64: `c${i}` }, 3);
  }
  assert.deepEqual(buf.map((x) => x.seq), [3, 4, 5]);
  assert.deepEqual(party.replaySince(buf, 3).map((x) => x.seq), [4, 5]);
});
