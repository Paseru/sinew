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

test("room membership caps at 4 members, checks repo fingerprint, and transfers host on leave", () => {
  const room = {
    partyId: "p1",
    repoFingerprint: FP,
    members: [
      { userId: "u1", login: "alice", isHost: true, joinedAtMs: 1 },
      { userId: "u2", login: "bob", isHost: false, joinedAtMs: 2 },
      { userId: "u3", login: "carol", isHost: false, joinedAtMs: 3 },
    ],
  };

  // Repo mismatch rejected
  assert.deepEqual(party.canJoinRoom(room, "u4", "b".repeat(64)), { ok: false, code: "repo_mismatch" });
  // 4th member allowed
  assert.deepEqual(party.canJoinRoom(room, "u4", FP), { ok: true });

  const fullRoom = {
    ...room,
    members: [...room.members, { userId: "u4", login: "dave", isHost: false, joinedAtMs: 4 }],
  };
  assert.deepEqual(party.canJoinRoom(fullRoom, "u5", FP), { ok: false, code: "party_full" });

  // Host leaves -> bob becomes host
  const afterLeave = party.removeMemberAndElectHost(fullRoom, "u1");
  assert.equal(afterLeave.members.length, 3);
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
