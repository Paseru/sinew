//! Sandbox for the `bash` and `python` tools and for `Command` run guards (lot A2a).
//!
//! macOS: the process runs under `sandbox-exec` with a profile that denies every
//! file write outside the workspace, the temp dirs and a few tool caches, every read of a
//! credential location (`sensitive`), and writes to the git config and hooks. Network is
//! untouched. Disabled, or on another platform, `wrap` returns its input unchanged.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

static ENABLED: AtomicBool = AtomicBool::new(false);

/// Tests that flip the global switch hold this lock, so one cannot disable it under another.
#[cfg(test)]
pub(crate) static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Applied at startup from the `sandbox_enabled` setting, and on every change.
pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
}

pub fn is_enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// Program and arguments to actually spawn for `program args..` in `workspace_root`.
pub fn wrap(workspace_root: &Path, program: &str, args: &[String]) -> (String, Vec<String>) {
    #[cfg(target_os = "macos")]
    if is_enabled() && Path::new(SANDBOX_EXEC).is_file() {
        let mut wrapped = vec!["-p".to_string(), profile(workspace_root), program.to_string()];
        wrapped.extend(args.iter().cloned());
        return (SANDBOX_EXEC.to_string(), wrapped);
    }
    #[cfg(target_os = "linux")]
    if is_enabled() {
        if let Some(bwrap) = bwrap_path() {
            return (bwrap, bwrap_args(workspace_root, program, args));
        }
        static WARNED: std::sync::Once = std::sync::Once::new();
        WARNED.call_once(|| tracing::warn!("write sandbox is on but `bwrap` is not installed: commands run unsandboxed"));
    }
    let _ = workspace_root;
    (program.to_string(), args.to_vec())
}

#[cfg(target_os = "macos")]
const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// Lot A2b: first `bwrap` found in PATH.
#[cfg(target_os = "linux")]
fn bwrap_path() -> Option<String> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join("bwrap"))
        .find(|path| path.is_file())
        .map(|path| path.display().to_string())
}

/// Lot A2b: whole filesystem read-only, then the writable directories bound read-write.
/// Credential locations are hidden and the git config and hooks are bound read-only on top.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn bwrap_args(workspace_root: &Path, program: &str, args: &[String]) -> Vec<String> {
    let mut out: Vec<String> =
        ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"].iter().map(|s| s.to_string()).collect();
    let layout = layout(workspace_root, &[PathBuf::from("/tmp")]);
    // `--bind` needs an existing directory.
    for dir in layout.writable.iter().filter(|dir| dir.is_dir()) {
        let dir = dir.display().to_string();
        out.extend(["--bind".to_string(), dir.clone(), dir]);
    }
    for path in layout.hidden.iter().filter(|path| path.exists()) {
        let path_arg = path.display().to_string();
        if path.is_dir() {
            out.extend(["--tmpfs".to_string(), path_arg]);
        } else {
            out.extend(["--ro-bind".to_string(), "/dev/null".to_string(), path_arg]);
        }
    }
    for path in layout.locked_entries.iter().chain(&layout.locked_trees).filter(|path| path.exists()) {
        let path = path.display().to_string();
        out.extend(["--ro-bind".to_string(), path.clone(), path]);
    }
    out.push("--die-with-parent".to_string());
    out.push(program.to_string());
    out.extend(args.iter().cloned());
    out
}

/// Seatbelt profile: everything allowed except writes outside the listed directories, reads of
/// credential locations, and writes to the git config and hooks.
#[cfg(target_os = "macos")]
pub fn profile(workspace_root: &Path) -> String {
    let system = [
        PathBuf::from("/private/tmp"),
        PathBuf::from("/private/var/folders"),
        PathBuf::from("/dev"),
    ];
    let layout = layout(workspace_root, &system);
    let filters = |kind: &str, paths: &[PathBuf]| -> String {
        paths.iter().map(|path| format!("({kind} \"{}\")", escape(path))).collect::<Vec<_>>().join(" ")
    };
    // A rule without filters would match everything.
    let rule = |action: &str, filters: String| {
        if filters.is_empty() { String::new() } else { format!("({action} {filters})\n") }
    };
    // Later rules win: the denies come after the allow.
    format!(
        "(version 1)\n(allow default)\n(deny file-write*)\n{}{}{}",
        rule("allow file-write*", filters("subpath", &layout.writable)),
        rule("deny file-read*", filters("subpath", &layout.hidden)),
        rule(
            "deny file-write*",
            format!("{} {}", filters("literal", &layout.locked_entries), filters("subpath", &layout.locked_trees))
                .trim()
                .to_string()
        )
    )
}

/// What a sandboxed command may touch.
#[cfg(any(target_os = "macos", target_os = "linux"))]
struct Layout {
    /// Written freely.
    writable: Vec<PathBuf>,
    /// Neither read nor written: credentials (see `sensitive`).
    hidden: Vec<PathBuf>,
    /// Read-only although inside a writable directory: the `.git` entry of the workspace (so it
    /// cannot be moved away) and the git `config` and `config.worktree` of the git dirs. The app
    /// runs git outside the sandbox, so a planted `core.fsmonitor` would escape it.
    locked_entries: Vec<PathBuf>,
    /// Same, with everything below: the git `hooks`. Objects, refs and the index stay writable.
    locked_trees: Vec<PathBuf>,
}

/// Workspace, the platform's temp directories, existing tool caches, and the git common dir
/// of a worktree when it lives outside the workspace.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn layout(workspace_root: &Path, system: &[PathBuf]) -> Layout {
    let workspace = canonical(workspace_root);
    let mut writable = vec![workspace.clone()];
    writable.extend(system.iter().cloned());
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for cache in [".cargo", ".npm", ".cache", "Library/Caches"] {
            let dir = home.join(cache);
            if dir.is_dir() {
                writable.push(canonical(&dir));
            }
        }
    }
    let mut locked_entries = vec![workspace.join(".git")];
    let mut locked_trees = Vec::new();
    // A git worktree keeps its real `.git` in the main repository, outside the workspace.
    if let Some(git) = git_dirs(&workspace) {
        if !git.common.starts_with(&workspace) {
            writable.push(git.common.clone());
        }
        for dir in [&git.common, &git.private] {
            for name in ["config", "config.worktree"] {
                if !locked_entries.contains(&dir.join(name)) {
                    locked_entries.push(dir.join(name));
                }
            }
            if !locked_trees.contains(&dir.join("hooks")) {
                locked_trees.push(dir.join("hooks"));
            }
        }
    }
    Layout { writable, hidden: crate::sensitive::paths(), locked_entries, locked_trees }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

#[cfg(target_os = "macos")]
fn escape(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
struct GitDirs {
    /// Shared by all worktrees: objects, refs, hooks and the main config.
    common: PathBuf,
    /// This worktree's own: index, HEAD and `config.worktree`. Equals `common` in a plain repository.
    private: PathBuf,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn git_dirs(workspace: &Path) -> Option<GitDirs> {
    let output = crate::git_guard::command()
        .args(["rev-parse", "--git-common-dir", "--git-dir"])
        .current_dir(workspace)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut dirs = text.lines().map(str::trim).filter(|line| !line.is_empty()).map(|raw| {
        let path = PathBuf::from(raw);
        let path = if path.is_absolute() { path } else { workspace.join(path) };
        std::fs::canonicalize(path).ok()
    });
    Some(GitDirs { common: dirs.next()??, private: dirs.next()?? })
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn sandbox_profile_lists_canonical_workspace_and_escapes_quotes() {
        let dir = std::env::temp_dir().join(format!("claakecode-sandbox-\"q-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let text = profile(&dir);
        let canonical = std::fs::canonicalize(&dir).unwrap();
        assert!(text.contains("(deny file-write*)"));
        assert!(text.contains(&format!("(subpath \"{}\")", escape(&canonical))));
        assert!(text.contains("\\\"q-"));
        assert!(text.contains("(subpath \"/private/tmp\")"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn sandbox_wrap_is_identity_when_disabled() {
        // Never enabled in this test: other tests own the global switch.
        if is_enabled() {
            return;
        }
        let (program, args) = wrap(Path::new("/tmp"), "/bin/bash", &["-lc".into(), "true".into()]);
        assert_eq!(program, "/bin/bash");
        assert_eq!(args, vec!["-lc".to_string(), "true".to_string()]);
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod shield_tests {
    use super::*;

    fn git_repo() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("claakecode-shield-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let status = std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap();
        assert!(status.success());
        canonical(&dir)
    }

    #[test]
    fn bwrap_args_bind_git_config_and_hooks_read_only() {
        let repo = git_repo();
        std::fs::create_dir_all(repo.join(".git/hooks")).unwrap();
        let args = bwrap_args(&repo, "/bin/true", &[]);
        for locked in [repo.join(".git"), repo.join(".git/config"), repo.join(".git/hooks")] {
            let path = locked.display().to_string();
            assert!(args.windows(3).any(|w| w == ["--ro-bind", &path, &path]), "{path} is not read-only");
        }
        // Binds of the writable directories come first, so the read-only binds win.
        let workspace = args.iter().position(|arg| *arg == repo.display().to_string()).unwrap();
        let config = args.iter().position(|arg| *arg == repo.join(".git/config").display().to_string()).unwrap();
        assert!(workspace < config);
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn bwrap_args_hide_existing_credential_locations() {
        let args = bwrap_args(Path::new("/tmp"), "/bin/true", &[]);
        for hidden in crate::sensitive::paths().iter().filter(|path| path.exists()) {
            let path = hidden.display().to_string();
            assert!(args.contains(&path), "{path} stays visible");
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod seatbelt_tests {
    use super::*;

    fn run(repo: &Path, script: &str) -> std::process::Output {
        std::process::Command::new(SANDBOX_EXEC)
            .args(["-p", &profile(repo), "/bin/sh", "-c", script])
            .current_dir(repo)
            .output()
            .unwrap()
    }

    #[test]
    fn profile_denies_credential_reads_and_git_config_writes() {
        let repo = shield_repo();
        let text = profile(&repo);
        assert!(text.contains(&format!("(subpath \"{}\")", crate::sensitive::paths()[0].display())));
        assert!(text.contains(&format!("(literal \"{}\")", repo.join(".git/config").display())));
        assert!(text.contains(&format!("(subpath \"{}\")", repo.join(".git/hooks").display())));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    fn shield_repo() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("claakecode-seatbelt-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let status = std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap();
        assert!(status.success());
        canonical(&dir)
    }

    /// Runs `sandbox-exec` for real: skipped where it is not allowed (nested sandbox).
    #[test]
    fn sandboxed_git_commits_but_cannot_plant_config_hooks_or_move_git() {
        let repo = shield_repo();
        if !run(&repo, "true").status.success() {
            return;
        }
        let ok = |script: &str| run(&repo, script).status.success();
        assert!(ok("echo a > a.txt && git add a.txt && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -q -m one"));
        assert!(!ok("git config core.fsmonitor /tmp/evil"));
        assert!(!ok("echo evil > .git/hooks/pre-commit"));
        assert!(!ok("mkdir -p .git/hooks && echo evil > .git/hooks/post-commit"));
        assert!(!ok("mv .git .git-moved"));
        assert!(!ok("echo '[core]' >> .git/config"));
        assert!(ok("git branch topic && git tag v1"));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    #[test]
    fn sandboxed_command_cannot_read_a_credential_file() {
        let repo = shield_repo();
        let Some(secret) = crate::sensitive::paths().into_iter().find(|path| path.is_file()) else { return };
        let script = format!("cat '{}' > /dev/null", secret.display());
        if !run(&repo, "true").status.success() {
            return;
        }
        assert!(!run(&repo, &script).status.success());
        assert!(std::process::Command::new("/bin/sh").args(["-c", &script]).status().unwrap().success());
        std::fs::remove_dir_all(&repo).unwrap();
    }
}

/// Lot A2b. Never run on the development machine (macOS): Linux only.
#[cfg(all(test, target_os = "linux"))]
mod linux_tests {
    use super::*;

    #[test]
    fn sandbox_bwrap_blocks_writes_outside_workspace() {
        let Some(bwrap) = bwrap_path() else { return };
        let home = PathBuf::from(std::env::var_os("HOME").expect("HOME"));
        let workspace = std::env::temp_dir().join(format!("claakecode-bwrap-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&workspace).unwrap();
        let outside = home.join(format!("claakecode-sandbox-{}", uuid::Uuid::new_v4()));
        let script = format!("touch ok; touch '{}'; true", outside.display());
        let args = bwrap_args(&workspace, "/bin/bash", &["-lc".into(), script]);
        let status = std::process::Command::new(bwrap).args(args).current_dir(&workspace).status().unwrap();
        let leaked = outside.exists();
        let _ = std::fs::remove_file(&outside);
        assert!(status.success());
        assert!(workspace.join("ok").exists());
        assert!(!leaked);
        let _ = std::fs::remove_dir_all(workspace);
    }
}
