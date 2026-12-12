use std::path::Path;
use std::time::Duration;

use anyhow::Context;

#[derive(Debug, Clone)]
pub struct CommandResult {
    pub exit_code: i32,
    pub output: String,
}

#[async_trait::async_trait]
pub trait CommandRunner: Send + Sync {
    async fn run(&self, cmd: &str, cwd: &Path, timeout: Duration) -> anyhow::Result<CommandResult>;
}

/// Exécute `bash -lc` tel quel, sans bac à sable (usage CI).
pub struct ShellRunner;

#[async_trait::async_trait]
impl CommandRunner for ShellRunner {
    async fn run(&self, cmd: &str, cwd: &Path, timeout: Duration) -> anyhow::Result<CommandResult> {
        let child = tokio::process::Command::new("bash")
            .args(["-lc", cmd])
            .current_dir(cwd)
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output();
        match tokio::time::timeout(timeout, child).await {
            Ok(out) => {
                let out = out.context("lancement de bash")?;
                let mut output = String::from_utf8_lossy(&out.stdout).into_owned();
                output.push_str(&String::from_utf8_lossy(&out.stderr));
                Ok(CommandResult { exit_code: out.status.code().unwrap_or(-1), output })
            }
            Err(_) => Ok(CommandResult {
                exit_code: 124,
                output: format!("délai dépassé ({} s)\n", timeout.as_secs()),
            }),
        }
    }
}
