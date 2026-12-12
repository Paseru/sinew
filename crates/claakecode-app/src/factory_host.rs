//! Host side of the factory: command execution through the write sandbox and Prime usage totals.
use anyhow::{anyhow, Result};
use claakecode_core::Usage;
use claakecode_factory::{CommandResult, CommandRunner};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;

const MAX_OUTPUT_BYTES: usize = 64 * 1024;

/// Runs policy commands with `/bin/bash -lc`, wrapped by `sandbox::wrap` when the sandbox is on.
pub struct SandboxRunner;

#[async_trait::async_trait]
impl CommandRunner for SandboxRunner {
    async fn run(&self, cmd: &str, cwd: &Path, timeout: Duration) -> Result<CommandResult> {
        #[cfg(windows)]
        {
            let _ = (cmd, cwd, timeout);
            Err(anyhow!("factory commands are not supported on Windows yet"))
        }
        #[cfg(not(windows))]
        {
            use std::process::Stdio;
            let (program, args) = crate::sandbox::wrap(cwd, "/bin/bash", &["-lc".into(), cmd.to_string()]);
            let mut command = tokio::process::Command::new(program);
            command
                .args(args)
                .current_dir(cwd)
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            let child = command.spawn().map_err(|error| anyhow!("spawn failed: {error}"))?;
            let output = tokio::time::timeout(timeout, child.wait_with_output())
                .await
                .map_err(|_| anyhow!("command timed out after {}s", timeout.as_secs()))??;
            let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
            text.push_str(&String::from_utf8_lossy(&output.stderr));
            Ok(CommandResult { exit_code: output.status.code().unwrap_or(-1), output: tail(text, MAX_OUTPUT_BYTES) })
        }
    }
}

fn tail(text: String, max: usize) -> String {
    if text.len() <= max {
        return text;
    }
    let mut start = text.len() - max;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

/// Sums the token usage events of one Prime session.
#[derive(Default)]
pub struct UsageTotals {
    usage: Usage,
    cost_usd: f64,
    billed: bool,
}

impl UsageTotals {
    pub fn add(&mut self, usage: &Usage) {
        self.usage.input_tokens = self.usage.input_tokens.saturating_add(usage.input_tokens);
        self.usage.output_tokens = self.usage.output_tokens.saturating_add(usage.output_tokens);
        self.usage.total_tokens = self.usage.total_tokens.saturating_add(usage.total_tokens);
        self.usage.reasoning_tokens = self.usage.reasoning_tokens.saturating_add(usage.reasoning_tokens);
        self.usage.cache_read_tokens = self.usage.cache_read_tokens.saturating_add(usage.cache_read_tokens);
        self.usage.cache_creation_tokens = self.usage.cache_creation_tokens.saturating_add(usage.cache_creation_tokens);
        if let Some(cost) = usage.cost_usd {
            self.cost_usd += cost;
            self.billed = true;
        }
    }

    pub fn to_json(&self, duration: Duration) -> Value {
        json!({
            "input_tokens": self.usage.input_tokens,
            "output_tokens": self.usage.output_tokens,
            "total_tokens": self.usage.total_tokens,
            "reasoning_tokens": self.usage.reasoning_tokens,
            "cache_read_tokens": self.usage.cache_read_tokens,
            "cache_creation_tokens": self.usage.cache_creation_tokens,
            "cost_usd": self.billed.then_some(self.cost_usd),
            "duration_ms": duration.as_millis() as u64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn totals_sum_and_report_cost_only_when_billed() {
        let mut totals = UsageTotals::default();
        totals.add(&Usage { input_tokens: 3, output_tokens: 2, total_tokens: 5, ..Usage::default() });
        assert!(totals.to_json(Duration::from_millis(7))["cost_usd"].is_null());
        totals.add(&Usage { input_tokens: 1, total_tokens: 1, cost_usd: Some(0.5), ..Usage::default() });
        let json = totals.to_json(Duration::from_millis(7));
        assert_eq!(json["input_tokens"], 4);
        assert_eq!(json["total_tokens"], 6);
        assert_eq!(json["cost_usd"], 0.5);
        assert_eq!(json["duration_ms"], 7);
    }

    #[test]
    fn tail_keeps_the_end_on_a_char_boundary() {
        assert_eq!(tail("abcdef".into(), 3), "def");
        assert_eq!(tail("éé".into(), 3), "é");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runner_returns_exit_code_and_output_and_times_out() {
        let dir = std::env::temp_dir();
        let result = SandboxRunner.run("echo hi; exit 3", &dir, Duration::from_secs(10)).await.unwrap();
        assert_eq!(result.exit_code, 3);
        assert!(result.output.contains("hi"));
        assert!(SandboxRunner.run("sleep 5", &dir, Duration::from_millis(100)).await.is_err());
    }
}
