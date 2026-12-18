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

test("party ids and public keys follow the shared contract format", () => {
  assert.equal(party.isValidPartyId(`party_${"a1".repeat(16)}`), true);
  assert.equal(party.isValidPartyId("party_xyz"), false);
  assert.equal(party.isValidPartyId(`party_${"A".repeat(32)}`), false);
  const pk = `${"A".repeat(43)}=`;
  assert.equal(party.isValidPublicKey(pk), true);
  assert.equal(party.isValidPublicKey("A".repeat(44)), false);
  assert.equal(party.isValidPublicKey(`${"A".repeat(42)}=`), false);
});

test("key seal frames need a recipient, a sender public key and an opaque payload", () => {
  const seal = {
    type: "party_key_seal",
    partyId: "p1",
    toLogin: "bob",
    senderPublicB64: `${"A".repeat(43)}=`,
    nonceB64: "AAAAAAAAAAAAAAAA",
    ciphertextB64: "ZW5jcnlwdGVk",
    keyEpoch: 1,
  };
  assert.deepEqual(party.validateKeySealFrame(seal), { ok: true });
  assert.deepEqual(party.validateKeySealFrame({ ...seal, toLogin: "" }), { ok: false, code: "invalid_recipient" });
  assert.deepEqual(party.validateKeySealFrame({ ...seal, senderPublicB64: "nope" }), { ok: false, code: "invalid_public_key" });
  assert.deepEqual(party.validateKeySealFrame({ ...seal, keyEpoch: 0 }), { ok: false, code: "invalid_key_epoch" });
  assert.deepEqual(party.validateKeySealFrame({ ...seal, type: "party_cipher" }), { ok: false, code: "unknown_type" });
  assert.deepEqual(party.validateKeySealFrame({ ...seal, text: "leak" }), { ok: false, code: "plaintext_forbidden" });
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
  assert.deepEqual(
    party.validateEncryptedRelayFrame({ type: "party_cipher", partyId: "p1", nonceB64: "AA", ciphertextB64: "AA" }),
    { ok: false, code: "invalid_key_epoch" },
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
