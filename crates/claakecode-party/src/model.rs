use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{
    digest::{build_action_prompt, build_digest},
    gate::gate_and_post,
    repo::{member_branch_name, sanitize_slug},
    AFK_IDLE_MS, FILE_CLAIM_TTL_MS, MAX_CLAIMED_FILES, MAX_CONFLICT_CHARS, MAX_MESSAGE_CHARS,
    MAX_PARTY_MEMBERS,
};

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PartyError {
    #[error("party is full (max {MAX_PARTY_MEMBERS} members)")]
    PartyFull,
    #[error("member `{0}` is already in the party")]
    AlreadyMember(String),
    #[error("member `{0}` not found")]
    MemberNotFound(String),
    #[error("invalid login `{0}`")]
    InvalidLogin(String),
    #[error("message is empty")]
    EmptyMessage,
    #[error("message too long ({len} > {max} chars)")]
    MessageTooLong { len: usize, max: usize },
    #[error("too many claimed files ({count} > {max})")]
    TooManyClaims { count: usize, max: usize },
    #[error("duplicate message suppressed")]
    DuplicateMessage,
    #[error("invalid message id")]
    InvalidMessageId,
    #[error("manual approval required before posting agent draft to party chat")]
    ExplicitApprovalRequired,
    #[error("auto-reply budget exhausted ({used}/{limit})")]
    AutoReplyBudgetExhausted { used: u32, limit: u32 },
    #[error("crypto error: {0}")]
    Crypto(String),
    #[error("invalid repo url")]
    InvalidRepoUrl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessKind {
    Classic,
    Rlm,
}

impl HarnessKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Classic => "classic",
            Self::Rlm => "rlm",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    Chat,
    Intent,
    Claim,
    Contract,
    Question,
    Conflict,
    Sync,
}

impl MessageKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Intent => "intent",
            Self::Claim => "claim",
            Self::Contract => "contract",
            Self::Question => "question",
            Self::Conflict => "conflict",
            Self::Sync => "sync",
        }
    }

    /// Only Question and Conflict can trigger a bounded autonomous remote wake.
    /// All other kinds are strictly FYI (0 remote tokens).
    pub fn can_trigger_wake(self) -> bool {
        matches!(self, Self::Question | Self::Conflict)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PublishMode {
    /// Default: nothing from an agent reaches the shared party chat without a human click.
    Manual,
    /// Opt-in: bounded autonomous replies for questions/conflicts only (read-only wake).
    BoundedAuto { max_replies: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageOrigin {
    Human,
    /// An agent draft that the user explicitly approved with a click in the Party panel.
    AgentDraftApproved,
    /// Posted by an agent tool call (`party_post` or the RLM loopback). Nobody approved this text.
    AgentPosted,
    AgentAuto,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresenceStatus {
    #[default]
    Online,
    Afk,
    Offline,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadReceipt {
    pub login: String,
    pub seen_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartyMember {
    pub login: String,
    pub branch: String,
    pub harness: HarnessKind,
    pub is_host: bool,
    pub joined_at_ms: i64,
    #[serde(default)]
    pub presence: PresenceStatus,
    #[serde(default)]
    pub last_activity_ms: i64,
    #[serde(default)]
    pub chat_visible: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileClaim {
    pub owner_login: String,
    pub path: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartyMessage {
    pub id: String,
    pub sender_login: String,
    pub kind: MessageKind,
    pub body: String,
    pub claimed_files: Vec<String>,
    pub origin: MessageOrigin,
    pub created_at_ms: i64,
    #[serde(default)]
    pub seen_by: Vec<ReadReceipt>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboundDraft {
    pub sender_login: String,
    pub kind: MessageKind,
    pub body: String,
    pub claimed_files: Vec<String>,
    pub origin: MessageOrigin,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WakeDecision {
    pub wake_remote: bool,
    pub read_only: bool,
    pub remaining_budget: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartySession {
    pub id: String,
    pub slug: String,
    pub base_branch: String,
    pub repo_fingerprint: String,
    pub publish_mode: PublishMode,
    pub share_context_with_agent: bool,
    pub members: Vec<PartyMember>,
    pub claims: Vec<FileClaim>,
    pub messages: Vec<PartyMessage>,
    pub auto_replies_used: u32,
    #[serde(default)]
    pub(crate) next_msg_seq: u64,
}

pub(crate) fn normalize_login(raw: &str) -> Result<String, PartyError> {
    let trimmed = raw.trim().trim_start_matches('@').to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.len() > 39
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(PartyError::InvalidLogin(raw.to_string()));
    }
    Ok(trimmed)
}

impl PartySession {
    pub fn create(
        id: &str,
        slug: &str,
        base_branch: &str,
        repo_fingerprint: &str,
        host_login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> Result<Self, PartyError> {
        let login = normalize_login(host_login)?;
        let clean_slug = sanitize_slug(slug);
        let branch = member_branch_name(&clean_slug, &login);
        Ok(Self {
            id: id.trim().to_string(),
            slug: clean_slug,
            base_branch: base_branch.trim().to_string(),
            repo_fingerprint: repo_fingerprint.trim().to_string(),
            publish_mode: PublishMode::Manual,
            share_context_with_agent: true,
            members: vec![PartyMember {
                login,
                branch,
                harness,
                is_host: true,
                joined_at_ms: now_ms,
                presence: PresenceStatus::Online,
                last_activity_ms: now_ms,
                chat_visible: true,
            }],
            claims: Vec::new(),
            messages: Vec::new(),
            auto_replies_used: 0,
            next_msg_seq: 1,
        })
    }

    pub fn join(
        &mut self,
        login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> Result<PartyMember, PartyError> {
        let clean = normalize_login(login)?;
        if self.members.iter().any(|m| m.login == clean) {
            return Err(PartyError::AlreadyMember(clean));
        }
        if self.members.len() >= MAX_PARTY_MEMBERS {
            return Err(PartyError::PartyFull);
        }
        let member = PartyMember {
            branch: member_branch_name(&self.slug, &clean),
            login: clean,
            harness,
            is_host: false,
            joined_at_ms: now_ms,
            presence: PresenceStatus::Online,
            last_activity_ms: now_ms,
            chat_visible: false,
        };
        self.members.push(member.clone());
        Ok(member)
    }

    /// Adds `login` to the roster when it is not there yet. Returns whether it was added.
    pub fn ensure_member(
        &mut self,
        login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> Result<bool, PartyError> {
        match self.join(login, harness, now_ms) {
            Ok(_) => Ok(true),
            Err(PartyError::AlreadyMember(_)) => Ok(false),
            Err(err) => Err(err),
        }
    }

    /// Merges a message authored by another member. The sender must already be on the roster.
    /// Returns `false` for a message that is already known. Size limits are checked again here
    /// because the sender's gate cannot be trusted. Unexpired claims are applied and the
    /// messages stay ordered by creation time.
    pub fn receive_remote(
        &mut self,
        mut msg: PartyMessage,
        now_ms: i64,
    ) -> Result<bool, PartyError> {
        let sender = normalize_login(&msg.sender_login)?;
        if !self.members.iter().any(|m| m.login == sender) {
            return Err(PartyError::MemberNotFound(sender));
        }
        if msg.id.is_empty() || msg.id.len() > 128 {
            return Err(PartyError::InvalidMessageId);
        }
        if self.messages.iter().any(|m| m.id == msg.id) {
            return Ok(false);
        }
        let body = msg.body.trim();
        if body.is_empty() {
            return Err(PartyError::EmptyMessage);
        }
        let max_len = match msg.kind {
            MessageKind::Conflict => MAX_CONFLICT_CHARS,
            _ => MAX_MESSAGE_CHARS,
        };
        let char_len = body.chars().count();
        if char_len > max_len {
            return Err(PartyError::MessageTooLong {
                len: char_len,
                max: max_len,
            });
        }
        if msg.claimed_files.len() > MAX_CLAIMED_FILES {
            return Err(PartyError::TooManyClaims {
                count: msg.claimed_files.len(),
                max: MAX_CLAIMED_FILES,
            });
        }
        msg.body = body.to_string();
        msg.sender_login = sender.clone();
        // Receipts are only ever recorded locally from `party_seen` frames.
        msg.seen_by.clear();

        self.claims.retain(|c| c.expires_at_ms > now_ms);
        // A claim never outlives the TTL counted from now, even when the sender's clock runs ahead.
        let expires_at_ms = msg
            .created_at_ms
            .min(now_ms)
            .saturating_add(FILE_CLAIM_TTL_MS);
        if expires_at_ms > now_ms {
            for path in msg.claimed_files.iter().filter(|p| !p.trim().is_empty()) {
                self.claims
                    .retain(|c| !(c.owner_login == sender && c.path == *path));
                self.claims.push(FileClaim {
                    owner_login: sender.clone(),
                    path: path.clone(),
                    expires_at_ms,
                });
            }
        }

        let at = self
            .messages
            .partition_point(|m| m.created_at_ms <= msg.created_at_ms);
        self.messages.insert(at, msg);
        Ok(true)
    }

    /// Records a read receipt received from another member. Presence rules were applied by the
    /// reader before sending it. Returns whether a new receipt was stored.
    pub fn record_remote_seen(
        &mut self,
        message_id: &str,
        login: &str,
        seen_at_ms: i64,
    ) -> Result<bool, PartyError> {
        let clean = normalize_login(login)?;
        if !self.members.iter().any(|m| m.login == clean) {
            return Err(PartyError::MemberNotFound(clean));
        }
        let Some(msg) = self.messages.iter_mut().find(|m| m.id == message_id) else {
            return Ok(false);
        };
        if msg.sender_login == clean || msg.seen_by.iter().any(|r| r.login == clean) {
            return Ok(false);
        }
        msg.seen_by.push(ReadReceipt {
            login: clean,
            seen_at_ms,
        });
        Ok(true)
    }

    pub fn leave(&mut self, login: &str) -> Result<(), PartyError> {
        let clean = normalize_login(login)?;
        let Some(pos) = self.members.iter().position(|m| m.login == clean) else {
            return Err(PartyError::MemberNotFound(clean));
        };
        let was_host = self.members.remove(pos).is_host;
        self.claims.retain(|c| c.owner_login != clean);
        if was_host {
            if let Some(next_host) = self.members.first_mut() {
                next_host.is_host = true;
            }
        }
        Ok(())
    }

    pub fn post(
        &mut self,
        draft: OutboundDraft,
        now_ms: i64,
    ) -> Result<(PartyMessage, WakeDecision), PartyError> {
        gate_and_post(self, draft, now_ms)
    }

    pub fn reset_auto_reply_budget(&mut self) {
        self.auto_replies_used = 0;
    }

    pub fn active_claims(&self, now_ms: i64) -> Vec<&FileClaim> {
        self.claims
            .iter()
            .filter(|c| c.expires_at_ms > now_ms)
            .collect()
    }

    pub fn build_context_digest(&self, viewer_login: &str, now_ms: i64) -> Option<String> {
        build_digest(self, viewer_login, now_ms)
    }

    /// Builds a bounded, untrusted-wrapped action prompt so the viewer's local agent
    /// can act on a specific Party chat message on its own local branch.
    pub fn build_agent_action_prompt(
        &self,
        viewer_login: &str,
        message_id: &str,
        now_ms: i64,
    ) -> Option<String> {
        build_action_prompt(self, viewer_login, message_id, now_ms)
    }

    /// Computes live presence, automatically downgrading Online -> Afk after AFK_IDLE_MS without activity.
    pub fn effective_presence(&self, login: &str, now_ms: i64) -> Option<PresenceStatus> {
        let clean = normalize_login(login).ok()?;
        let member = self.members.iter().find(|m| m.login == clean)?;
        match member.presence {
            PresenceStatus::Offline => Some(PresenceStatus::Offline),
            PresenceStatus::Afk => Some(PresenceStatus::Afk),
            PresenceStatus::Online => {
                if now_ms.saturating_sub(member.last_activity_ms) > AFK_IDLE_MS {
                    Some(PresenceStatus::Afk)
                } else {
                    Some(PresenceStatus::Online)
                }
            }
        }
    }

    pub fn update_presence(
        &mut self,
        login: &str,
        status: PresenceStatus,
        chat_visible: bool,
        now_ms: i64,
    ) -> Result<(), PartyError> {
        let clean = normalize_login(login)?;
        let Some(member) = self.members.iter_mut().find(|m| m.login == clean) else {
            return Err(PartyError::MemberNotFound(clean));
        };
        member.presence = status;
        member.chat_visible = chat_visible && status == PresenceStatus::Online;
        if status == PresenceStatus::Online {
            member.last_activity_ms = now_ms;
        }
        Ok(())
    }

    /// Records a read receipt ONLY when the reader is not the author, has the shared chat
    /// actively visible on screen, and is Online (never AFK or Offline).
    pub fn mark_seen(
        &mut self,
        reader_login: &str,
        message_id: &str,
        chat_visible: bool,
        now_ms: i64,
    ) -> Result<bool, PartyError> {
        let clean = normalize_login(reader_login)?;
        let Some(effective) = self.effective_presence(&clean, now_ms) else {
            return Err(PartyError::MemberNotFound(clean));
        };
        if !chat_visible || effective != PresenceStatus::Online {
            return Ok(false);
        }
        let Some(msg) = self.messages.iter_mut().find(|m| m.id == message_id) else {
            return Ok(false);
        };
        if msg.sender_login == clean || msg.seen_by.iter().any(|r| r.login == clean) {
            return Ok(false);
        }
        msg.seen_by.push(ReadReceipt {
            login: clean,
            seen_at_ms: now_ms,
        });
        Ok(true)
    }
}
