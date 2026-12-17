//! Pure Rust core for Claake Party (up to 4 developers, shared chat, anti-bloat gate, E2EE).

mod conflict;
mod crypto;
mod digest;
mod gate;
mod model;
mod repo;

pub use conflict::{build_conflict_packet, ConflictPacket};
pub use crypto::{EncryptedFrame, GroupCipher, IdentityKeyPair, SealedGroupKey};
pub use gate::redact_party_text;
pub use model::{
    FileClaim, HarnessKind, MessageKind, MessageOrigin, OutboundDraft, PartyError, PartyMember,
    PartyMessage, PartySession, PresenceStatus, PublishMode, ReadReceipt, WakeDecision,
};
pub use repo::{
    integration_branch_name, member_branch_name, normalize_repo_url, repo_fingerprint,
};

pub const MAX_PARTY_MEMBERS: usize = 6;
pub const MAX_MESSAGE_CHARS: usize = 600;
pub const MAX_CONFLICT_CHARS: usize = 2_000;
pub const MAX_CLAIMED_FILES: usize = 12;
pub const MAX_DIGEST_CHARS: usize = 1_600;
pub const MAX_AUTO_REPLIES: u32 = 3;
pub const MAX_PINNED_CONTRACTS: usize = 4;
pub const MAX_RECENT_DIGEST_MESSAGES: usize = 5;
pub const FILE_CLAIM_TTL_MS: i64 = 10 * 60 * 1_000;
pub const DEDUP_WINDOW_MS: i64 = 60 * 1_000;
pub const AFK_IDLE_MS: i64 = 5 * 60 * 1_000;
