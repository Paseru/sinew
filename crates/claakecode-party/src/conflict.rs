use serde::{Deserialize, Serialize};

use crate::{redact_party_text, MAX_CONFLICT_CHARS};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConflictPacket {
    pub file_path: String,
    pub ours_branch: String,
    pub theirs_branch: String,
    pub body: String,
    pub truncated: bool,
}

fn clip(s: &str, max_chars: usize) -> (String, bool) {
    if s.chars().count() <= max_chars {
        (s.to_string(), false)
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        (out, true)
    }
}

/// Builds a bounded, secret-redacted conflict packet (<= MAX_CONFLICT_CHARS)
/// suitable for posting into the shared Party Chat so each dev's agent can propose a resolution.
pub fn build_conflict_packet(
    file_path: &str,
    ours_branch: &str,
    theirs_branch: &str,
    base: &str,
    ours: &str,
    theirs: &str,
) -> ConflictPacket {
    let clean_path = redact_party_text(file_path.trim());
    let clean_base = redact_party_text(base);
    let clean_ours = redact_party_text(ours);
    let clean_theirs = redact_party_text(theirs);

    let header = format!(
        "CONFLICT `{clean_path}` ({ours_branch} vs {theirs_branch})\n"
    );
    let budget = MAX_CONFLICT_CHARS.saturating_sub(header.chars().count() + 60);
    let base_budget = budget / 5;
    let side_budget = (budget.saturating_sub(base_budget)) / 2;

    let (b_txt, b_cut) = clip(&clean_base, base_budget);
    let (o_txt, o_cut) = clip(&clean_ours, side_budget);
    let (t_txt, t_cut) = clip(&clean_theirs, side_budget);

    let assembled = format!(
        "{header}--- base ---\n{b_txt}\n--- ours ({ours_branch}) ---\n{o_txt}\n--- theirs ({theirs_branch}) ---\n{t_txt}"
    );
    let (final_body, final_cut) = clip(&assembled, MAX_CONFLICT_CHARS);

    ConflictPacket {
        file_path: clean_path,
        ours_branch: ours_branch.to_string(),
        theirs_branch: theirs_branch.to_string(),
        body: final_body,
        truncated: b_cut || o_cut || t_cut || final_cut,
    }
}
