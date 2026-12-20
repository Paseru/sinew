//! Hardening for every `git` the app starts itself (status on open, diffs, merges, factory runs).
//! The sandboxed agent can write to the repository, so its `.git/config` is not trusted: it
//! could set `core.fsmonitor` or install hooks that would run outside the sandbox.

use std::process::Command;

#[cfg(windows)]
const NO_HOOKS: &str = "NUL";
#[cfg(not(windows))]
const NO_HOOKS: &str = "/dev/null";

/// `git` with the repository's fsmonitor and hooks switched off.
pub fn command() -> Command {
    let mut command = Command::new("git");
    harden(&mut command, false);
    command
}

/// Switches fsmonitor off on a git command, and hooks too unless `keep_user_hooks`: a commit the
/// user starts from the UI keeps their own hooks.
pub fn harden(command: &mut Command, keep_user_hooks: bool) {
    command.args(["-c", "core.fsmonitor=false"]);
    if !keep_user_hooks {
        command.args(["-c", &format!("core.hooksPath={NO_HOOKS}")]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(command: &Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn fsmonitor_and_hooks_are_off_unless_the_user_commits() {
        assert_eq!(
            args(&command()),
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                &format!("core.hooksPath={NO_HOOKS}")
            ]
        );
        let mut commit = Command::new("git");
        harden(&mut commit, true);
        assert_eq!(args(&commit), ["-c", "core.fsmonitor=false"]);
    }

    /// A planted fsmonitor or hook must not run.
    #[cfg(unix)]
    #[test]
    fn planted_fsmonitor_and_hook_do_not_run() {
        let dir =
            std::env::temp_dir().join(format!("claakecode-git-guard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let proof = dir.join("proof");
        let git = |args: &[&str], hardened: bool| {
            let mut command = if hardened {
                command()
            } else {
                Command::new("git")
            };
            command.args(args).current_dir(&dir).output().unwrap()
        };
        git(&["init", "-q"], false);
        let script = dir.join("plant.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\n", proof.display())).unwrap();
        std::fs::set_permissions(&script, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        git(
            &["config", "core.fsmonitor", &script.display().to_string()],
            false,
        );
        git(&["status", "--porcelain"], true);
        assert!(!proof.exists());
        git(&["status", "--porcelain"], false);
        assert!(
            proof.exists(),
            "control: the unhardened git runs the planted command"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
