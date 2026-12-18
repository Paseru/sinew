use regex::Regex;
use std::sync::OnceLock;

use crate::{
    model::normalize_login, FileClaim, MessageKind, MessageOrigin, OutboundDraft, PartyError,
    PartyMessage, PartySession, PublishMode, WakeDecision, DEDUP_WINDOW_MS, FILE_CLAIM_TTL_MS,
    MAX_AUTO_REPLIES, MAX_CLAIMED_FILES, MAX_CONFLICT_CHARS, MAX_MESSAGE_CHARS,
};

fn redaction_rules() -> &'static [(Regex, &'static str)] {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    RULES.get_or_init(|| {
        let r = |pattern: &str, replacement| {
            (
                Regex::new(pattern).expect("valid party redaction regex"),
                replacement,
            )
        };
        vec![
            r(
                r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)",
                "[private key]",
            ),
            r(r"(?i)(authorization\s*[:=]\s*)[^\r\n]+", "${1}[redacted]"),
            r(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", "Bearer [redacted]"),
            r(r"\bsk-[A-Za-z0-9_-]{16,}", "[api key]"),
            r(r"\bgithub_pat_[A-Za-z0-9_]{20,}", "[github token]"),
            r(r"\bgh[pousr]_[A-Za-z0-9]{20,}", "[github token]"),
            r(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "[aws key]"),
            r(
                r#"(?i)\b(aws_secret_access_key|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|token)(["']?\s*[:=]\s*["']?)[^\s"',;&]{6,}"#,
                "${1}${2}[redacted]",
            ),
            r(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[email]"),
            r(r"/Users/[^/\s]+", "~"),
            r(r"/home/[^/\s]+", "~"),
            r(r"(?i)\b[A-Z]:\\Users\\[^\\\s]+", "~"),
        ]
    })
}

/// Masks secrets, tokens, emails and local home paths before any text leaves the machine.
pub fn redact_party_text(text: &str) -> String {
    let mut out = text.to_string();
    for (regex, replacement) in redaction_rules() {
        out = regex.replace_all(&out, *replacement).into_owned();
    }
    out
}

pub(crate) fn gate_and_post(
    session: &mut PartySession,
    draft: OutboundDraft,
    now_ms: i64,
) -> Result<(PartyMessage, WakeDecision), PartyError> {
    let sender = normalize_login(&draft.sender_login)?;
    if !session.members.iter().any(|m| m.login == sender) {
        return Err(PartyError::MemberNotFound(sender));
    }

    // 1. Approval & auto-reply policy check
    if draft.origin == MessageOrigin::AgentAuto {
        match session.publish_mode {
            PublishMode::Manual => return Err(PartyError::ExplicitApprovalRequired),
            PublishMode::BoundedAuto { max_replies } => {
                let effective_limit = max_replies.min(MAX_AUTO_REPLIES);
                if session.auto_replies_used >= effective_limit {
                    return Err(PartyError::AutoReplyBudgetExhausted {
                        used: session.auto_replies_used,
                        limit: effective_limit,
                    });
                }
            }
        }
    }

    // 2. Size & claims validation
    let trimmed = draft.body.trim();
    if trimmed.is_empty() {
        return Err(PartyError::EmptyMessage);
    }
    let max_len = match draft.kind {
        MessageKind::Conflict => MAX_CONFLICT_CHARS,
        _ => MAX_MESSAGE_CHARS,
    };
    let char_len = trimmed.chars().count();
    if char_len > max_len {
        return Err(PartyError::MessageTooLong {
            len: char_len,
            max: max_len,
        });
    }
    if draft.claimed_files.len() > MAX_CLAIMED_FILES {
        return Err(PartyError::TooManyClaims {
            count: draft.claimed_files.len(),
            max: MAX_CLAIMED_FILES,
        });
    }

    // 3. Redact secrets before storing or transmitting
    let redacted_body = redact_party_text(trimmed);
    let claimed_files: Vec<String> = draft
        .claimed_files
        .into_iter()
        .map(|p| redact_party_text(p.trim()))
        .filter(|p| !p.is_empty())
        .collect();

    // 4. Anti-spam deduplication within rolling window
    let is_dup = session.messages.iter().rev().any(|prev| {
        now_ms.saturating_sub(prev.created_at_ms) <= DEDUP_WINDOW_MS
            && prev.sender_login == sender
            && prev.kind == draft.kind
            && prev.body == redacted_body
    });
    if is_dup {
        return Err(PartyError::DuplicateMessage);
    }

    // 5. Update active file claims (refresh TTL on re-claim, prune expired)
    session.claims.retain(|c| c.expires_at_ms > now_ms);
    for path in &claimed_files {
        session
            .claims
            .retain(|c| !(c.owner_login == sender && c.path == *path));
        session.claims.push(FileClaim {
            owner_login: sender.clone(),
            path: path.clone(),
            expires_at_ms: now_ms.saturating_add(FILE_CLAIM_TTL_MS),
        });
    }

    // 6. Compute remote wake decision (anti-loop + read-only enforcement)
    let wake = match session.publish_mode {
        PublishMode::Manual => WakeDecision {
            wake_remote: false,
            read_only: true,
            remaining_budget: 0,
        },
        PublishMode::BoundedAuto { max_replies } => {
            let effective_limit = max_replies.min(MAX_AUTO_REPLIES);
            if draft.kind.can_trigger_wake() && session.auto_replies_used < effective_limit {
                session.auto_replies_used += 1;
                WakeDecision {
                    wake_remote: true,
                    read_only: true,
                    remaining_budget: effective_limit.saturating_sub(session.auto_replies_used),
                }
            } else {
                WakeDecision {
                    wake_remote: false,
                    read_only: true,
                    remaining_budget: effective_limit.saturating_sub(session.auto_replies_used),
                }
            }
        }
    };

    let seq = session.next_msg_seq;
    session.next_msg_seq += 1;
    let msg = PartyMessage {
        // Unique across members and restarts: the sender, the creation time and a per-session counter.
        id: format!("pm_{sender}_{now_ms}_{seq}"),
        sender_login: sender,
        kind: draft.kind,
        body: redacted_body,
        claimed_files,
        origin: draft.origin,
        created_at_ms: now_ms,
        seen_by: Vec::new(),
    };
    session.messages.push(msg.clone());
    Ok((msg, wake))
}
