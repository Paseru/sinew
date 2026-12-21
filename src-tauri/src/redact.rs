//! Masks secrets in text that leaves the machine (bug report logs), keeps the last log lines, and
//! writes the redacted log file and crash reports to the app data directory. Nothing is sent anywhere.
use regex::Regex;
use std::{
    collections::VecDeque,
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

const MAX_LOG_LINES: usize = 400;
const LOG_FILE: &str = "claake.log";
const LOG_FILE_MAX_BYTES: u64 = 1024 * 1024;
const LOG_FILE_COUNT: usize = 3;
const KEPT_CRASH_REPORTS: usize = 5;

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
static LOG_FILE_SINK: Mutex<Option<LogFile>> = Mutex::new(None);

/// `claake.log` with a size limit: past it, `claake.log` becomes `claake.log.1`, which becomes
/// `claake.log.2`, and the oldest file is dropped.
struct LogFile {
    dir: PathBuf,
    size: u64,
    max_bytes: u64,
}

impl LogFile {
    fn open(dir: PathBuf, max_bytes: u64) -> Self {
        let size = std::fs::metadata(dir.join(LOG_FILE)).map_or(0, |meta| meta.len());
        Self {
            dir,
            size,
            max_bytes,
        }
    }

    fn append(&mut self, text: &str) -> std::io::Result<()> {
        if self.size > 0 && self.size + text.len() as u64 > self.max_bytes {
            for index in (1..LOG_FILE_COUNT).rev() {
                let from = if index == 1 {
                    self.dir.join(LOG_FILE)
                } else {
                    self.dir.join(format!("{LOG_FILE}.{}", index - 1))
                };
                let _ = std::fs::rename(from, self.dir.join(format!("{LOG_FILE}.{index}")));
            }
            self.size = 0;
        }
        open_private_append(&self.dir.join(LOG_FILE))?.write_all(text.as_bytes())?;
        self.size += text.len() as u64;
        Ok(())
    }
}

fn open_private_append(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// Starts writing redacted logs to `<data_dir>/logs/claake.log` and installs a panic hook that
/// keeps the default behaviour and also writes `<data_dir>/logs/crash-<unix ms>.txt`.
pub(crate) fn init_diagnostics(data_dir: &Path, version: &'static str) {
    let logs = data_dir.join("logs");
    if std::fs::create_dir_all(&logs).is_err() {
        return;
    }
    if let Ok(mut sink) = LOG_FILE_SINK.lock() {
        *sink = Some(LogFile::open(logs.clone(), LOG_FILE_MAX_BYTES));
    }
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        default_hook(info);
        let payload = info.payload();
        let message = payload
            .downcast_ref::<&str>()
            .map(|text| (*text).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-text panic payload".to_string());
        let location = info
            .location()
            .map_or_else(|| "unknown".to_string(), |at| at.to_string());
        let backtrace = std::backtrace::Backtrace::force_capture().to_string();
        let _ = write_crash_report(
            &logs,
            &crash_report(version, &message, &location, &backtrace),
        );
    }));
}

fn crash_report(version: &str, message: &str, location: &str, backtrace: &str) -> String {
    redact_secrets(&format!(
        "Claake Code {version} crashed\nmessage: {message}\nlocation: {location}\n\nbacktrace:\n{backtrace}\n"
    ))
}

fn write_crash_report(logs: &Path, report: &str) -> std::io::Result<()> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis());
    open_private_append(&logs.join(format!("crash-{now_ms}.txt")))?.write_all(report.as_bytes())?;
    let mut reports: Vec<PathBuf> = std::fs::read_dir(logs)?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("crash-") && name.ends_with(".txt"))
        })
        .collect();
    reports.sort();
    for stale in reports
        .iter()
        .take(reports.len().saturating_sub(KEPT_CRASH_REPORTS))
    {
        let _ = std::fs::remove_file(stale);
    }
    Ok(())
}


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
        if let Ok(mut sink) = LOG_FILE_SINK.lock() {
            if let Some(file) = sink.as_mut() {
                let _ = file.append(&redact_secrets(&text));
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

    fn temp_logs() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "claake-redact-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn crash_report_is_redacted() {
        let report = crash_report(
            "1.2.3",
            "failed with sk-ant-api03-FAKEFAKEFAKEFAKEFAKE1234",
            "src/lib.rs:1:1",
            "Authorization: Bearer abcdef1234567890.fake-token",
        );
        assert!(report.contains("Claake Code 1.2.3 crashed") && report.contains("src/lib.rs:1:1"));
        assert!(
            !report.contains("FAKE") && !report.contains("abcdef1234567890"),
            "{report}"
        );
    }

    #[test]
    fn keeps_the_last_five_crash_reports() {
        let dir = temp_logs();
        for index in 0..7 {
            std::fs::write(dir.join(format!("crash-{index:013}.txt")), "old").unwrap();
        }
        write_crash_report(&dir, "new").unwrap();
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEPT_CRASH_REPORTS);
        assert_eq!(names[0], "crash-0000000000003.txt", "{names:?}");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn log_file_rotates_by_size_and_keeps_three_files() {
        let dir = temp_logs();
        let mut file = LogFile::open(dir.clone(), 20);
        for index in 0..6 {
            file.append(&format!("line number {index}\n")).unwrap();
        }
        let read = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
        assert_eq!(read("claake.log"), "line number 5\n");
        assert_eq!(read("claake.log.1"), "line number 4\n");
        assert_eq!(read("claake.log.2"), "line number 3\n");
        assert!(!dir.join("claake.log.3").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn leaves_ordinary_text_alone() {
        let text = "WARN claakecode: failed to open file src/main.rs line 42: not found";
        assert_eq!(redact_secrets(text), text);
    }
}
