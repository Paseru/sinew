//! Agent shell commands must not start Google Chrome headless on the user's real profile
//! (see `browser_guard.sh`). Both shells source the same script: the chat `bash` tool, and
//! Prime's REPL `bash()` through `PRIME_AGENT_BASH_COMMAND_PREFIX`.

use std::path::Path;
use std::sync::OnceLock;

const SCRIPT: &str = include_str!("browser_guard.sh");

/// Shell line that sources the guard. The script is written once per run into Claake's data
/// directory, which only the user can write (a shared temp dir would let others replace it).
pub fn source_line() -> Option<&'static str> {
    static LINE: OnceLock<Option<String>> = OnceLock::new();
    LINE.get_or_init(|| {
        let dirs = directories::ProjectDirs::from("dev", "williampeynichou", "claakecode")?;
        install(dirs.data_local_dir()).ok()
    })
    .as_deref()
}

fn install(dir: &Path) -> std::io::Result<String> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join("browser-guard.sh");
    std::fs::write(&path, SCRIPT)?;
    Ok(format!(
        ". '{}'",
        path.display().to_string().replace('\'', r"'\''")
    ))
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    #[test]
    fn blocks_headless_chrome_without_a_profile_dir() {
        let dir = std::env::temp_dir().join(format!("claake-browser-guard-{}", std::process::id()));
        let line = super::install(&dir).unwrap();
        // `true` stands in for the browser: the guard reads the command text, nothing starts.
        let run = |command: &str| {
            Command::new("/bin/bash")
                .args(["-c", &format!("{line}\n{command}")])
                .output()
                .unwrap()
        };
        let blocked = run(
            r#"true "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless --screenshot about:blank"#,
        );
        assert_eq!(blocked.status.code(), Some(126));
        assert!(String::from_utf8_lossy(&blocked.stderr).contains("--user-data-dir"));
        assert!(
            run(r#"true google-chrome --headless --user-data-dir="$(mktemp -d)" about:blank"#)
                .status
                .success()
        );
        assert!(run("echo --headless").status.success());
        let _ = std::fs::remove_dir_all(dir);
    }
}
