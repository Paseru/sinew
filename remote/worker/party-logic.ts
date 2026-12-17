export const MAX_PARTY_MEMBERS = 6;
export const MAX_RELAY_FRAME_BYTES = 64 * 1024;

export type FriendshipStatus = "pending" | "accepted" | "blocked";

export interface FriendRecord {
  requesterId: string;
  addresseeId: string;
  status: FriendshipStatus;
}

export interface RoomMember {
  userId: string;
  login: string;
  isHost: boolean;
  joinedAtMs: number;
}

export interface PartyRoomState {
  partyId: string;
  repoFingerprint: string;
  members: RoomMember[];
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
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

export function canJoinRoom(
  room: PartyRoomState,
  userId: string,
  repoFingerprint: string,
): { ok: true } | { ok: false; code: string } {
  if (!isValidRepoFingerprint(repoFingerprint)) return { ok: false, code: "invalid_fingerprint" };
  if (room.repoFingerprint !== repoFingerprint) return { ok: false, code: "repo_mismatch" };
  if (room.members.some((m) => m.userId === userId)) return { ok: false, code: "already_member" };
  if (room.members.length >= MAX_PARTY_MEMBERS) return { ok: false, code: "party_full" };
  return { ok: true };
}

export function removeMemberAndElectHost(room: PartyRoomState, userId: string): PartyRoomState {
  const remaining = room.members
    .filter((m) => m.userId !== userId)
    .map((m) => ({ ...m }));
  if (remaining.length > 0 && !remaining.some((m) => m.isHost)) {
    remaining[0].isHost = true;
  }
  return { ...room, members: remaining };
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
  if (obj.ciphertextB64.length > MAX_RELAY_FRAME_BYTES) {
    return { ok: false, code: "frame_too_large" };
  }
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
