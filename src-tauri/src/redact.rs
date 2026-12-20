//! Masks secrets in text that leaves the machine (bug report logs) and keeps the last log lines.
use regex::Regex;
use std::{
    collections::VecDeque,
    io::Write,
    path::PathBuf,
    sync::{Mutex, OnceLock},
};

const MAX_LOG_LINES: usize = 400;

/// Patterns run in order: header and token shapes first, generic `key=value` pairs after them,
/// emails and home paths last.
fn rules() -> &'static [(Regex, &'static str)] {
    static RULES: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    RULES.get_or_init(|| {
        let rule = |pattern: &str, replacement| (Regex::new(pattern).expect("valid redaction regex"), replacement);
        vec![
            rule(
                r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)",
                "[private key]",
            ),
            rule(r"(?i)(authorization\s*[:=]\s*)[^\r\n]+", "${1}[redacted]"),
            rule(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}", "Bearer [redacted]"),
            rule(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*", "[jwt]"),
            rule(r"\bsk-[A-Za-z0-9_-]{16,}", "[api key]"),
            rule(r"\bxai-[A-Za-z0-9]{20,}", "[api key]"),
            rule(r"\bAIza[A-Za-z0-9_-]{30,}", "[api key]"),
            rule(r"\bgithub_pat_[A-Za-z0-9_]{20,}", "[github token]"),
            rule(r"\bgh[pousr]_[A-Za-z0-9]{20,}", "[github token]"),
            rule(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "[aws key]"),
            rule(
                r#"(?i)([A-Za-z0-9_.-]*(?:aws_secret_access_key|api[_-]?key|(?:access|auth|refresh|id)[_-]?token|client[_-]?secret|secret|password|passwd|token)(?:[_-]?key)?)(["']?\s*[:=]\s*["']?)[^\s"',;&]{6,}"#,
                "${1}${2}[redacted]",
            ),
            rule(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", "[email]"),
            rule(r"/Users/[^/\s]+", "~"),
            rule(r"/home/[^/\s]+", "~"),
            rule(r"(?i)\b[A-Z]:\\Users\\[^\\\s]+", "~"),
        ]
    })
}

pub(crate) fn redact_secrets(text: &str) -> String {
    let mut out = text.to_string();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from).and_then(|p| p.to_str().map(str::to_string)) {
        if home.len() > 1 {
            out = out.replace(&home, "~");
        }
    }
    for (regex, replacement) in rules() {
        out = regex.replace_all(&out, *replacement).into_owned();
    }
    out
}

static LOG_LINES: Mutex<VecDeque<String>> = Mutex::new(VecDeque::new());

/// The last log lines, already redacted, oldest first.
pub(crate) fn recent_logs() -> String {
    let lines = LOG_LINES.lock().map(|lines| lines.iter().cloned().collect::<Vec<_>>()).unwrap_or_default();
    redact_secrets(&lines.join("\n"))
}

/// Writes tracing output to stderr as before and keeps the last lines in memory.
#[derive(Clone, Copy)]
pub(crate) struct LogTee;

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogTee {
    type Writer = LogTee;
    fn make_writer(&'a self) -> Self::Writer {
        LogTee
    }
}

impl Write for LogTee {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let _ = std::io::stderr().write_all(buf);
        static ANSI: OnceLock<Regex> = OnceLock::new();
        let ansi = ANSI.get_or_init(|| Regex::new("\u{1b}\\[[0-9;]*m").expect("valid ansi regex"));
        let text = ansi.replace_all(&String::from_utf8_lossy(buf), "").into_owned();
        if let Ok(mut lines) = LOG_LINES.lock() {
            for line in text.lines().filter(|line| !line.trim().is_empty()) {
                if lines.len() == MAX_LOG_LINES {
                    lines.pop_front();
                }
                lines.push_back(line.to_string());
            }
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_api_keys_and_tokens() {
        let text = "key sk-ant-api03-FAKEFAKEFAKEFAKEFAKE1234 and ghp_FAKEFAKEFAKEFAKEFAKEFAKE1234 and github_pat_FAKEFAKEFAKEFAKEFAKE_1234";
        let out = redact_secrets(text);
        assert!(!out.contains("FAKE"), "{out}");
        assert!(out.contains("[api key]") && out.contains("[github token]"));
    }

    #[test]
    fn masks_authorization_headers_and_bearer_tokens() {
        let out = redact_secrets("Authorization: Basic ZmFrZTpmYWtl\nsent Bearer abcdef1234567890.fake-token to server");
        assert!(!out.contains("ZmFrZTpm") && !out.contains("abcdef1234567890"), "{out}");
        assert!(out.contains("Authorization: [redacted]"));
    }

    #[test]
    fn masks_aws_keys() {
        let out = redact_secrets("AKIAFAKEFAKEFAKEFAKE aws_secret_access_key=fakeSecret/Value+1234567890");
        assert!(!out.contains("AKIAFAKE") && !out.contains("fakeSecret"), "{out}");
    }

    #[test]
    fn masks_key_value_pairs_but_keeps_the_key_name() {
        let out = redact_secrets(r#"{"password": "hunter2hunter2", "token":"abc123456"} api_key=XYZ987654321"#);
        assert!(!out.contains("hunter2") && !out.contains("abc123456") && !out.contains("XYZ98765"), "{out}");
        assert!(out.contains("password") && out.contains("api_key"));
    }

    #[test]
    fn masks_secret_shapes_and_keeps_look_alikes() {
        let cases = [
            ("OPENAI_API_KEY=abcdef123456", "abcdef123456"),
            ("export STRIPE_SECRET_KEY=whsec12345678", "whsec12345678"),
            ("MY_SERVICE_TOKEN=abcdef123456", "abcdef123456"),
            ("refresh_token=abcdefghijklmnop123", "abcdefghijklmnop123"),
            (r#"{"refresh_token":"rt-abcdefghij","access_token":"at-abcdefghij"}"#, "abcdefghij"),
            ("id_token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJl", "eyJhbGci"),
            ("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.c2lnbmF0dXJl end", "eyJzdWIi"),
            ("Authorization: Bearer abcdef1234567890", "abcdef1234567890"),
            ("sent Bearer abcdef1234567890.fake-token x", "abcdef1234567890"),
            ("key sk-proj-FAKEFAKEFAKEFAKE1234", "FAKEFAKE"),
            ("key sk-ant-api03-FAKEFAKEFAKEFAKE1234", "FAKEFAKE"),
            ("key xai-FAKEFAKEFAKEFAKEFAKEFAKE12", "FAKEFAKE"),
            ("key AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345", "FAKEFAKE"),
            ("gho_FAKEFAKEFAKEFAKEFAKEFAKE1234", "FAKEFAKE"),
            ("ghp_FAKEFAKEFAKEFAKEFAKEFAKE1234", "FAKEFAKE"),
            ("github_pat_FAKEFAKEFAKEFAKEFAKE_1234", "FAKEFAKE"),
        ];
        for (input, secret) in cases {
            let out = redact_secrets(input);
            assert!(!out.contains(secret), "{input} -> {out}");
        }

        let look_alikes = [
            "token_count=1234567 max_tokens=4096",
            "the task-force-alpha-delta-long-name risk-assessment-framework-2024",
            "xai-short AIzaShort ghp_short sk-short",
            "eyJhbGciOiJIUzI1NiJ9 is a header without dots",
            "secretary: Jane Smith, password_hint: none",
            "Bearer of bad news",
        ];
        for text in look_alikes {
            assert_eq!(redact_secrets(text), text);
        }
    }

    #[test]
    fn masks_emails_and_home_paths() {
        let out = redact_secrets("mail jane.doe@example.com at /Users/jane/project, /home/bob/x and C:\\Users\\Alice\\app");
        assert!(!out.contains("jane") && !out.contains("bob") && !out.contains("Alice"), "{out}");
        assert!(out.contains("[email]") && out.contains("~/project"));
    }

    #[test]
    fn masks_private_key_blocks() {
        let out = redact_secrets("a\n-----BEGIN RSA PRIVATE KEY-----\nMIIFAKE\nXYZ\n-----END RSA PRIVATE KEY-----\nb");
        assert!(!out.contains("MIIFAKE"), "{out}");
        assert!(out.contains('a') && out.contains('b'));
    }

    #[test]
    fn leaves_ordinary_text_alone() {
        let text = "WARN claakecode: failed to open file src/main.rs line 42: not found";
        assert_eq!(redact_secrets(text), text);
    }
}
