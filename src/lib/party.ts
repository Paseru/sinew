export type PartyHarness = "classic" | "rlm";
export type PartyMessageKind =
  | "chat"
  | "intent"
  | "claim"
  | "contract"
  | "question"
  | "conflict"
  | "sync";
export type PartyPublishMode = "manual" | "bounded_auto";
export type PartyMessageOrigin = "human" | "agent_draft_approved" | "agent_auto";

export interface PartyFriend {
  login: string;
  online: boolean;
  sameRepo: boolean;
  status: "pending_in" | "pending_out" | "accepted";
}

export interface PartyMemberView {
  login: string;
  branch: string;
  harness: PartyHarness;
  isHost: boolean;
}

export interface PartyMessageView {
  id: string;
  senderLogin: string;
  kind: PartyMessageKind;
  body: string;
  claimedFiles: string[];
  origin: PartyMessageOrigin;
  createdAtMs: number;
}

export interface PartyStateView {
  active: boolean;
  partyId: string | null;
  slug: string | null;
  baseBranch: string | null;
  integrationBranch?: string | null;
  repoFingerprint: string | null;
  publishMode: PartyPublishMode;
  maxAutoReplies: number;
  autoRepliesUsed: number;
  shareContextWithAgent: boolean;
  members: PartyMemberView[];
  messages: PartyMessageView[];
  worktreePath?: string | null;
}

export type ParsedPartyCommand =
  | { kind: "open" }
  | { kind: "create"; slug: string }
  | { kind: "invite"; login: string }
  | { kind: "send"; messageKind: PartyMessageKind; body: string }
  | { kind: "leave" }
  | { kind: "invalid"; reason: string };

export const MAX_PARTY_MEMBERS = 4;
export const MAX_PARTY_MESSAGE_CHARS = 600;
export const MAX_PARTY_CONFLICT_CHARS = 2_000;

const MESSAGE_KINDS: ReadonlySet<PartyMessageKind> = new Set([
  "chat",
  "intent",
  "claim",
  "contract",
  "question",
  "conflict",
  "sync",
]);

export function parsePartyCommand(raw: string): ParsedPartyCommand | null {
  const trimmed = raw.trim();
  if (trimmed === "/party") return { kind: "open" };
  if (!trimmed.startsWith("/party ") && !trimmed.startsWith("/party\t")) return null;

  const rest = trimmed.slice("/party".length).trim();
  if (!rest) return { kind: "open" };

  const spaceIdx = rest.search(/\s/);
  const sub = (spaceIdx === -1 ? rest : rest.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : rest.slice(spaceIdx).trim();

  if (sub === "create") {
    return { kind: "create", slug: arg || "session" };
  }
  if (sub === "leave") {
    return { kind: "leave" };
  }
  if (sub === "invite") {
    const login = arg.replace(/^@/, "").toLowerCase();
    if (!login || /\s/.test(login)) {
      return { kind: "invalid", reason: "Précise un pseudo GitHub (ex. /party invite @alice)." };
    }
    return { kind: "invite", login };
  }
  if (sub === "send") {
    if (!arg) {
      return { kind: "invalid", reason: "Précise un message à envoyer au chat commun." };
    }
    const argSpace = arg.search(/\s/);
    if (argSpace !== -1) {
      const maybeKind = arg.slice(0, argSpace).toLowerCase() as PartyMessageKind;
      const remainder = arg.slice(argSpace).trim();
      if (MESSAGE_KINDS.has(maybeKind) && remainder) {
        return { kind: "send", messageKind: maybeKind, body: remainder };
      }
    }
    return { kind: "send", messageKind: "chat", body: arg };
  }

  return { kind: "invalid", reason: `Sous-commande inconnue : ${sub}` };
}

export function canPublishToParty(
  state: PartyStateView,
  kind: PartyMessageKind,
  body: string,
): { ok: true } | { ok: false; reason: string } {
  if (!state.active || !state.partyId) {
    return { ok: false, reason: "Aucune Party active." };
  }
  const trimmed = body.trim();
  if (!trimmed) {
    return { ok: false, reason: "Message vide." };
  }
  const max = kind === "conflict" ? MAX_PARTY_CONFLICT_CHARS : MAX_PARTY_MESSAGE_CHARS;
  const len = Array.from(trimmed).length;
  if (len > max) {
    return { ok: false, reason: `Message trop long (${len}/${max} car.).` };
  }
  return { ok: true };
}

export function sortFriendsForLobby(friends: PartyFriend[]): PartyFriend[] {
  const rank = (f: PartyFriend): number => {
    if (f.status === "accepted" && f.online && f.sameRepo) return 0;
    if (f.status === "accepted" && f.online) return 1;
    if (f.status === "accepted") return 2;
    if (f.status === "pending_in") return 3;
    return 4;
  };
  return [...friends].sort((a, b) => rank(a) - rank(b) || a.login.localeCompare(b.login));
}

export function remainingPartySlots(state: PartyStateView): number {
  return Math.max(0, MAX_PARTY_MEMBERS - state.members.length);
}

export function formatPartyBannerSummary(
  state: PartyStateView,
  surface: PartyHarness,
): string | null {
  if (!state.active || !state.slug) return null;
  const surfaceLabel = surface === "rlm" ? "RLM" : "Classic";
  const count = state.members.length;
  const modeLabel = state.publishMode === "manual" ? "Manuel" : `Auto ${state.autoRepliesUsed}/${state.maxAutoReplies}`;
  return `Party · ${state.slug} · ${count}/${MAX_PARTY_MEMBERS} · ${surfaceLabel} · ${modeLabel}`;
}
