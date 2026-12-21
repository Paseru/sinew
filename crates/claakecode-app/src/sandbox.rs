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

/// macOS refuses to apply a seatbelt profile inside one, e.g. when the tests run in a sandboxed
/// RLM kernel. Tests that start `sandbox-exec` skip there.
#[cfg(all(test, target_os = "macos"))]
pub(crate) fn seatbelt_usable() -> bool {
    let usable = std::process::Command::new(SANDBOX_EXEC)
        .args(["-p", "(version 1)(allow default)", "/usr/bin/true"])
        .status()
        .is_ok_and(|status| status.success());
    if !usable {
        eprintln!("skipped: sandbox-exec cannot nest here");
    }
    usable
}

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
pub(crate) const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// Lot A2b: first `bwrap` found in PATH.
#[cfg(target_os = "linux")]
pub(crate) fn bwrap_path() -> Option<String> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join("bwrap"))
        .find(|path| path.is_file())
        .map(|path| path.display().to_string())
}

/// Lot A2b: whole filesystem read-only, then the writable directories bound read-write.
/// Credential locations are hidden and the git config and hooks are bound read-only on top.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn bwrap_args(workspace_root: &Path, program: &str, args: &[String]) -> Vec<String> {
    bwrap_args_in(workspace_root, &Scope::current(), program, args)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn bwrap_args_in(workspace_root: &Path, scope: &Scope, program: &str, args: &[String]) -> Vec<String> {
    let mut out: Vec<String> =
        ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"].iter().map(|s| s.to_string()).collect();
    let layout = layout(workspace_root, &[PathBuf::from("/tmp")], scope);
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

/// Seatbelt profile: everything allowed except writes outside the listed directories, reads and
/// writes of credential locations, and writes to the git config and hooks.
#[cfg(target_os = "macos")]
pub fn profile(workspace_root: &Path) -> String {
    profile_in(workspace_root, &Scope::current())
}

#[cfg(target_os = "macos")]
pub(crate) fn profile_in(workspace_root: &Path, scope: &Scope) -> String {
    let system = [
        PathBuf::from("/private/tmp"),
        PathBuf::from("/private/var/folders"),
        PathBuf::from("/dev"),
    ];
    let layout = layout(workspace_root, &system, scope);
    let filters = |kind: &str, paths: &[PathBuf]| -> String {
        paths.iter().map(|path| format!("({kind} \"{}\")", escape(path))).collect::<Vec<_>>().join(" ")
    };
    // A rule without filters would match everything.
    let rule = |action: &str, filters: String| {
        if filters.is_empty() { String::new() } else { format!("({action} {filters})\n") }
    };
    // Later rules win: the denies come after the allow. The last rule blocks connections to the
    // Prime daemon socket (`prime::new_endpoint`): its `ExecuteBash` runs outside the sandbox.
    format!(
        "(version 1)\n(allow default)\n(deny file-write*)\n{}{}{}{}",
        rule("allow file-write*", filters("subpath", &layout.writable)),
        rule("deny file-read* file-write*", filters("subpath", &layout.hidden)),
        rule(
            "deny file-write*",
            format!("{} {}", filters("literal", &layout.locked_entries), filters("subpath", &layout.locked_trees))
                .trim()
                .to_string()
        ),
        // The regex must match the whole path, and the profile language has no `{12}` repeat.
        format!(
            "(deny network-outbound (remote unix-socket (path-regex #\"^/(private/)?tmp/ccp-{}/.*\")))\n",
            "[0-9a-f]".repeat(12)
        )
    )
}

/// Prime daemon socket directories (`/tmp/ccp-<12 hex>/d.sock`) that exist now (bwrap cannot match a pattern: they are hidden).
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn daemon_socket_dirs() -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir("/tmp") else { return Vec::new() };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.strip_prefix("ccp-").is_some_and(|id| id.len() == 12 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        })
        .map(|entry| canonical(&entry.path()))
        .collect()
}

/// Files of Prime's `agent` folder whose values the daemon runs as shell commands (`!cmd`).
#[cfg(any(target_os = "macos", target_os = "linux"))]
const PRIME_CONFIG: [&str; 2] = ["settings.json", "models.json"];

/// Where the user's files live, and what a sandboxed command may write beyond its workspace.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) struct Scope {
    /// The real home directory: credential folders and tool caches are looked up here.
    pub home: Option<PathBuf>,
    /// Claake's data directory: sign-ins and the settings database are hidden.
    pub data: Option<PathBuf>,
    /// Further directories written freely.
    pub writable: Vec<PathBuf>,
    /// RLM kernel: a linked git worktree may also write to the repository's main worktree, and a
    /// workspace that covers the home directory is not made writable.
    pub kernel: bool,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl Scope {
    /// The classic agent: the real directories of this process, nothing extra.
    pub fn current() -> Self {
        Self {
            home: crate::sensitive::real_home(),
            data: crate::sensitive::real_data_dir(),
            writable: Vec::new(),
            kernel: false,
        }
    }
}

/// An RLM kernel whose workspace is `/`, the home directory or a parent of it would be able to
/// write nearly everything the user owns: its workspace is then not writable.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn covers_home(workspace: &Path, scope: &Scope) -> bool {
    scope.kernel && scope.home.as_deref().is_some_and(|home| canonical(home).starts_with(canonical(workspace)))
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
/// of a worktree when it lives outside the workspace, the scope's extra directories and, when
/// it asks for it, the main worktree of a linked worktree.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn layout(workspace_root: &Path, system: &[PathBuf], scope: &Scope) -> Layout {
    let workspace = canonical(workspace_root);
    let mut writable = Vec::new();
    if !covers_home(&workspace, scope) {
        writable.push(workspace.clone());
    }
    writable.extend(system.iter().cloned());
    writable.extend(scope.writable.iter().map(|dir| canonical(dir)));
    if let Some(home) = &scope.home {
        let home = canonical(home);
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
        if scope.kernel && git.private != git.common {
            if let Some(main) = git.common.parent().filter(|_| git.common.file_name() == Some(".git".as_ref())) {
                writable.push(main.to_path_buf());
                // bwrap can only make a directory read-only as a whole, which would block commits.
                #[cfg(target_os = "macos")]
                locked_entries.push(git.common.clone());
            }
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
    let mut hidden = crate::sensitive::paths_in(scope.home.as_deref(), scope.data.as_deref());
    hidden.extend(daemon_socket_dirs());
    if let Some(data) = &scope.data {
        let agent = canonical(data).join("prime").join("agent");
        locked_entries.extend(PRIME_CONFIG.iter().map(|name| agent.join(name)));
    }
    Layout { writable, hidden, locked_entries, locked_trees }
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

    fn commit(repo: &Path) {
        let status = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"])
            .args(["commit", "-q", "--allow-empty", "-m", "one"])
            .current_dir(repo)
            .status()
            .unwrap();
        assert!(status.success());
    }

    fn scope(home: &Path, data: &Path, kernel: bool) -> Scope {
        Scope {
            home: Some(home.to_path_buf()),
            data: Some(data.to_path_buf()),
            writable: vec![data.join("prime")],
            kernel,
        }
    }

    #[test]
    fn layout_hides_the_given_home_and_data_credentials_and_adds_extra_writable_dirs() {
        let base = canonical(&std::env::temp_dir()).join(format!("claakecode-layout-{}", uuid::Uuid::new_v4()));
        let (home, data, workspace) = (base.join("home"), base.join("data"), base.join("work"));
        for dir in [home.join(".ssh"), home.join(".cache"), data.join("prime/agent"), workspace.clone()] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let layout = layout(&workspace, &[], &scope(&home, &data, true));
        assert!(layout.hidden.contains(&home.join(".ssh")));
        assert!(layout.hidden.contains(&data.join("prime/agent/auth.json")));
        let daemon_dirs = daemon_socket_dirs();
        assert!(layout.hidden.iter().all(|path| path.starts_with(&home) || path.starts_with(&data) || daemon_dirs.contains(path)));
        for writable in [&workspace, &data.join("prime"), &home.join(".cache")] {
            assert!(layout.writable.contains(writable), "{} is not writable", writable.display());
        }
        assert!(!layout.writable.contains(&home));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn the_kernel_can_read_the_party_bridge_file() {
        let base = canonical(&std::env::temp_dir()).join(format!("claakecode-bridge-{}", uuid::Uuid::new_v4()));
        let (home, data, workspace) = (base.join("home"), base.join("data"), base.join("work"));
        for dir in [home.clone(), data.join("prime/agent"), workspace.clone()] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let file = crate::prime::party_bridge_file(&data.join("prime"));
        std::fs::write(&file, "{}").unwrap();
        let layout = layout(&workspace, &[], &scope(&home, &data, true));
        assert!(!layout.hidden.iter().any(|hidden| file.starts_with(hidden)));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn kernel_workspace_covering_home_is_not_writable_and_prime_config_is_locked() {
        let base = canonical(&std::env::temp_dir()).join(format!("claakecode-cover-{}", uuid::Uuid::new_v4()));
        let (home, data) = (base.join("home"), base.join("data"));
        std::fs::create_dir_all(home.join("project")).unwrap();
        std::fs::create_dir_all(data.join("prime/agent/harness")).unwrap();
        let kernel = scope(&home, &data, true);
        for broad in [home.clone(), base.clone(), PathBuf::from("/")] {
            let layout = layout(&broad, &[], &kernel);
            assert!(!layout.writable.contains(&canonical(&broad)), "{} stays writable", broad.display());
            assert!(layout.writable.contains(&data.join("prime")));
        }
        assert!(layout(&home.join("project"), &[], &kernel).writable.contains(&home.join("project")));
        assert!(layout(&home, &[], &scope(&home, &data, false)).writable.contains(&home));
        let locked = layout(&home.join("project"), &[], &kernel).locked_entries;
        for name in ["settings.json", "models.json"] {
            assert!(locked.contains(&data.join("prime/agent").join(name)), "{name} is not locked");
        }
        assert!(!locked.iter().any(|path| path.starts_with(data.join("prime/agent/harness"))));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn existing_daemon_socket_dirs_are_hidden() {
        let dir = PathBuf::from("/tmp").join(format!("ccp-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
        std::fs::create_dir(&dir).unwrap();
        let canonical_dir = canonical(&dir);
        let hidden = layout(Path::new("/tmp"), &[], &Scope::current()).hidden;
        let args = bwrap_args(Path::new("/tmp"), "/bin/true", &[]);
        std::fs::remove_dir(&dir).unwrap();
        assert!(hidden.contains(&canonical_dir));
        let tmpfs = args.windows(2).any(|w| w[0] == "--tmpfs" && w[1] == canonical_dir.display().to_string());
        assert!(tmpfs, "daemon socket dir stays visible");
    }

    #[test]
    fn a_linked_worktree_writes_to_the_main_worktree_only_when_asked() {
        let main = git_repo();
        commit(&main);
        let linked = main.with_file_name(format!("{}-linked", main.file_name().unwrap().to_string_lossy()));
        let status = std::process::Command::new("git")
            .args(["worktree", "add", "-q", "-b", "side"])
            .arg(&linked)
            .current_dir(&main)
            .status()
            .unwrap();
        assert!(status.success());
        let (home, data) = (PathBuf::from("/nonexistent/home"), PathBuf::from("/nonexistent/data"));
        let asked = layout(&linked, &[], &scope(&home, &data, true));
        assert!(asked.writable.contains(&main));
        assert!(asked.writable.contains(&main.join(".git")));
        assert!(asked.locked_entries.contains(&main.join(".git/config")));
        assert!(asked.locked_trees.contains(&main.join(".git/hooks")));
        let classic = layout(&linked, &[], &scope(&home, &data, false));
        assert!(!classic.writable.contains(&main));
        // The main checkout itself is not a linked worktree: nothing is added around it.
        let alone = layout(&main, &[], &scope(&home, &data, true));
        assert_eq!(alone.writable.iter().filter(|dir| **dir == main).count(), 1);
        std::fs::remove_dir_all(&main).unwrap();
        std::fs::remove_dir_all(&linked).unwrap();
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
    fn profile_denies_credential_reads_and_writes_and_allows_extra_dirs() {
        let repo = shield_repo();
        let (home, data) = (repo.join("home"), repo.join("data"));
        let scope = Scope { home: Some(home.clone()), data: Some(data.clone()), writable: vec![data.join("prime")], kernel: false };
        let text = profile_in(&repo, &scope);
        assert!(text.contains(&format!("(allow file-write* (subpath \"{}\")", repo.display())));
        assert!(text.contains(&format!("(subpath \"{}\")", data.join("prime").display())));
        let denied = text.lines().find(|line| line.starts_with("(deny file-read* file-write* ")).unwrap();
        assert!(denied.contains(&format!("(subpath \"{}\")", home.join(".ssh").display())));
        assert!(denied.contains(&format!("(subpath \"{}\")", data.join("prime/agent/auth.json").display())));
        std::fs::remove_dir_all(&repo).unwrap();
    }

    /// Connects with `nc -U` from the sandbox. Skipped where `sandbox-exec` is not allowed.
    #[test]
    fn sandboxed_command_cannot_connect_to_a_prime_daemon_socket() {
        use std::os::unix::net::UnixListener;
        let repo = shield_repo();
        if !run(&repo, "true").status.success() {
            return;
        }
        // The profile is built before the socket directory exists: only the pattern can block it.
        let profile = profile(&repo);
        let connect = |path: &Path| {
            std::process::Command::new(SANDBOX_EXEC)
                .args(["-p", &profile, "/bin/sh", "-c", &format!("nc -U '{}' < /dev/null", path.display())])
                .output()
                .unwrap()
                .status
                .success()
        };
        let hex = &uuid::Uuid::new_v4().simple().to_string()[..12];
        let dir = PathBuf::from("/tmp").join(format!("ccp-{hex}"));
        std::fs::create_dir(&dir).unwrap();
        let guarded = UnixListener::bind(dir.join("d.sock")).unwrap();
        let free_dir = PathBuf::from("/tmp").join(format!("cf-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]));
        std::fs::create_dir(&free_dir).unwrap();
        let free = UnixListener::bind(free_dir.join("s.sock")).unwrap();
        let accept = |listener: UnixListener| std::thread::spawn(move || { let _ = listener.accept(); });
        let (guarded_thread, free_thread) = (accept(guarded), accept(free));
        let reachable = connect(&free_dir.join("s.sock"));
        let blocked_tmp = !connect(&dir.join("d.sock"));
        let blocked_private = !connect(&Path::new("/private/tmp").join(format!("ccp-{hex}/d.sock")));
        // Unblock the accepting threads, then clean up.
        let _ = std::os::unix::net::UnixStream::connect(dir.join("d.sock"));
        let _ = std::os::unix::net::UnixStream::connect(free_dir.join("s.sock"));
        let _ = (guarded_thread.join(), free_thread.join());
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::remove_dir_all(&free_dir).unwrap();
        std::fs::remove_dir_all(&repo).unwrap();
        assert!(reachable, "a socket elsewhere must stay reachable");
        assert!(blocked_tmp && blocked_private, "the daemon socket is reachable from the sandbox");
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
