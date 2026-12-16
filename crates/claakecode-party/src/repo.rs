use sha2::{Digest, Sha256};

use crate::PartyError;

/// Canonicalizes SSH (`git@host:org/repo.git`) and HTTPS (`https://host/org/repo.git`)
/// URLs into `host/org/repo` (lowercase) so peers on different transports match reliably.
pub fn normalize_repo_url(raw: &str) -> Result<String, PartyError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PartyError::InvalidRepoUrl);
    }

    let host_and_path = if let Some(rest) = trimmed.strip_prefix("ssh://") {
        let rest = rest.split('@').next_back().unwrap_or(rest);
        rest.to_string()
    } else if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
    {
        let rest = rest.split('@').next_back().unwrap_or(rest);
        rest.to_string()
    } else if let Some((left, right)) = trimmed.split_once(':') {
        let host = left.split('@').next_back().unwrap_or(left);
        format!("{host}/{right}")
    } else {
        return Err(PartyError::InvalidRepoUrl);
    };

    let cleaned = host_and_path
        .trim_end_matches('/')
        .strip_suffix(".git")
        .unwrap_or(host_and_path.trim_end_matches('/'))
        .trim_end_matches('/')
        .to_ascii_lowercase();

    let parts: Vec<&str> = cleaned.split('/').filter(|p| !p.is_empty()).collect();
    if parts.len() < 2 {
        return Err(PartyError::InvalidRepoUrl);
    }
    Ok(parts.join("/"))
}

/// 64-character lowercase hex SHA-256 of the normalized remote URL.
/// Shared with the lobby so private repository names never leave the machine.
pub fn repo_fingerprint(raw_url: &str) -> Result<String, PartyError> {
    let normalized = normalize_repo_url(raw_url)?;
    let mut hasher = Sha256::new();
    hasher.update(b"claake-party-repo-v1:");
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

pub(crate) fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for c in raw.trim().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "session".to_string()
    } else {
        trimmed.chars().take(32).collect()
    }
}

pub fn integration_branch_name(slug: &str) -> String {
    format!("party/{}", sanitize_slug(slug))
}

pub fn member_branch_name(slug: &str, login: &str) -> String {
    format!("party/{}/{}", sanitize_slug(slug), sanitize_slug(login))
}
