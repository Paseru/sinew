export const MAX_PARTY_MEMBERS = 6;
export const MAX_RELAY_FRAME_BYTES = 64 * 1024;
/** Upper bound for a whole inbound hub frame (a 64 KiB ciphertext plus its envelope). */
export const MAX_HUB_MESSAGE_CHARS = MAX_RELAY_FRAME_BYTES + 4096;
const MAX_NONCE_CHARS = 128;
const MAX_LOGIN_CHARS = 64;

export type FriendshipStatus = "pending" | "accepted" | "blocked";

export interface FriendRecord {
  requesterId: string;
  addresseeId: string;
  status: FriendshipStatus;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PARTY_ID_RE = /^party_[0-9a-f]{32}$/;
const PUBLIC_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  "body",
  "text",
  "content",
  "message",
  "diff",
  "code",
  "prompt",
]);

/** Only a 64-char lowercase SHA-256 hex digest is accepted so private repo names never reach the server. */
export function isValidRepoFingerprint(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

export function isValidPartyId(value: unknown): value is string {
  return typeof value === "string" && PARTY_ID_RE.test(value);
}

/** Standard padded base64 of a 32-byte X25519 public key. */
export function isValidPublicKey(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_KEY_RE.test(value);
}

export function canRequestFriend(
  requesterId: string,
  addresseeId: string,
  existing: FriendRecord | null,
): { ok: true } | { ok: false; code: string } {
  if (!requesterId || !addresseeId) return { ok: false, code: "invalid_user" };
  if (requesterId === addresseeId) return { ok: false, code: "self_friend" };
  if (!existing) return { ok: true };
  if (existing.status === "blocked") return { ok: false, code: "blocked" };
  if (existing.status === "accepted") return { ok: false, code: "already_friends" };
  return { ok: false, code: "already_pending" };
}

/** Ensures the PartyHub relay only forwards opaque E2EE frames within the 64 KiB cap. */
export function validateEncryptedRelayFrame(
  frame: unknown,
): { ok: true } | { ok: false; code: string } {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return { ok: false, code: "invalid_frame" };
  }
  const obj = frame as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key.toLowerCase())) {
      return { ok: false, code: "plaintext_forbidden" };
    }
  }
  if (obj.type !== "party_cipher" && obj.type !== "party_key_seal") {
    return { ok: false, code: "unknown_type" };
  }
  if (typeof obj.partyId !== "string" || !obj.partyId) {
    return { ok: false, code: "missing_party_id" };
  }
  if (typeof obj.nonceB64 !== "string" || typeof obj.ciphertextB64 !== "string") {
    return { ok: false, code: "missing_ciphertext" };
  }
  if (obj.ciphertextB64.length > MAX_RELAY_FRAME_BYTES || obj.nonceB64.length > MAX_NONCE_CHARS) {
    return { ok: false, code: "frame_too_large" };
  }
  if (!Number.isSafeInteger(obj.keyEpoch) || (obj.keyEpoch as number) < 1) {
    return { ok: false, code: "invalid_key_epoch" };
  }
  return { ok: true };
}

/** A sealed group key addressed to one member: the hub only checks the envelope, never the content. */
export function validateKeySealFrame(frame: unknown): { ok: true } | { ok: false; code: string } {
  const relay = validateEncryptedRelayFrame(frame);
  if (!relay.ok) return relay;
  const obj = frame as Record<string, unknown>;
  if (obj.type !== "party_key_seal") return { ok: false, code: "unknown_type" };
  if (typeof obj.toLogin !== "string" || !obj.toLogin || obj.toLogin.length > MAX_LOGIN_CHARS) {
    return { ok: false, code: "invalid_recipient" };
  }
  if (!isValidPublicKey(obj.senderPublicB64)) return { ok: false, code: "invalid_public_key" };
  return { ok: true };
}

export type PresenceStatus = "online" | "afk" | "offline";
const VALID_PRESENCE: ReadonlySet<string> = new Set(["online", "afk", "offline"]);

export function validatePresenceFrame(
  frame: unknown,
): { ok: true } | { ok: false; code: string } {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return { ok: false, code: "invalid_frame" };
  }
  const obj = frame as Record<string, unknown>;
  if (obj.type !== "party_presence") return { ok: false, code: "unknown_type" };
  if (typeof obj.status !== "string" || !VALID_PRESENCE.has(obj.status)) {
    return { ok: false, code: "invalid_status" };
  }
  if (typeof obj.chatVisible !== "boolean") {
    return { ok: false, code: "invalid_visibility" };
  }
  return { ok: true };
}

/** Strict read-receipt gate: only an actively online member with the chat visible may emit seen. */
export function validateSeenFrame(
  frame: unknown,
  senderPresence: PresenceStatus,
): { ok: true } | { ok: false; code: string } {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return { ok: false, code: "invalid_frame" };
  }
  const obj = frame as Record<string, unknown>;
  if (obj.type !== "party_seen") return { ok: false, code: "unknown_type" };
  if (typeof obj.messageId !== "string" || !obj.messageId.trim()) {
    return { ok: false, code: "missing_message_id" };
  }
  if (obj.chatVisible !== true) {
    return { ok: false, code: "chat_not_visible" };
  }
  if (senderPresence !== "online") {
    return { ok: false, code: "member_afk" };
  }
  return { ok: true };
}

export interface BufferedCipher {
  seq: number;
  ciphertextB64: string;
  nonceB64?: string;
  keyEpoch?: number;
  fromLogin?: string;
}

export function appendCipherBuffer(
  buffer: BufferedCipher[],
  entry: BufferedCipher,
  maxEntries = 100,
): BufferedCipher[] {
  const next = [...buffer, entry];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

export function replaySince(buffer: BufferedCipher[], sinceSeq: number): BufferedCipher[] {
  return buffer.filter((item) => item.seq > sinceSeq);
}
