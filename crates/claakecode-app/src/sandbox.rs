//! Sandbox for the `bash` and `python` tools and for `Command` run guards (lot A2a).
//!
//! macOS: the process runs under `sandbox-exec` with a profile that denies every
//! file write outside the workspace, the temp dirs and a few tool caches, every read of a
//! credential location (`sensitive`), and writes to the git config and hooks. Network is
//! untouched. Disabled, or on another platform, `wrap` returns its input unchanged.
//!
//! A Taff space is stricter, whatever the setting: the personal folders are hidden, and a command
//! reaches neither the internet nor the other programs of the computer. See `Scope::confined`.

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

/// Whether this computer can sandbox a command.
pub fn is_available() -> bool {
    #[cfg(target_os = "macos")]
    return Path::new(SANDBOX_EXEC).is_file();
    #[cfg(target_os = "linux")]
    return bwrap_path().is_some();
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    false
}

/// Program and arguments to actually spawn for `program args..` in `workspace_root`. A Taff space is
/// always sandboxed, whatever the setting.
pub fn wrap(workspace_root: &Path, program: &str, args: &[String]) -> (String, Vec<String>) {
    let enabled = is_enabled() || crate::space_policy::space_policy(workspace_root).is_some();
    #[cfg(target_os = "macos")]
    if enabled && Path::new(SANDBOX_EXEC).is_file() {
        let scope = Scope::current(workspace_root);
        let mut wrapped = vec!["-p".to_string(), profile_in(workspace_root, &scope)];
        if let Some(temp) = &scope.confined {
            wrapped.extend(["/usr/bin/env".to_string(), format!("TMPDIR={}", temp.display())]);
        }
        wrapped.push(program.to_string());
        wrapped.extend(args.iter().cloned());
        return (SANDBOX_EXEC.to_string(), wrapped);
    }
    #[cfg(target_os = "linux")]
    if enabled {
        if let Some(bwrap) = bwrap_path() {
            return (bwrap, bwrap_args(workspace_root, program, args));
        }
        static WARNED: std::sync::Once = std::sync::Once::new();
        WARNED.call_once(|| tracing::warn!("write sandbox is on but `bwrap` is missing or refused by this system: commands run unsandboxed"));
    }
    let _ = enabled;
    (program.to_string(), args.to_vec())
}

#[cfg(target_os = "macos")]
pub(crate) const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

/// Lot A2b: first `bwrap` of PATH that starts here. Ubuntu 24.04 and later refuse it by default.
#[cfg(target_os = "linux")]
pub(crate) fn bwrap_path() -> Option<String> {
    static WORKING: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    if let Some(bwrap) = WORKING.get() {
        return Some(bwrap.clone());
    }
    let starts = |path: &PathBuf| {
        path.is_file()
            && std::process::Command::new(path)
                .args(["--ro-bind", "/", "/", "--unshare-pid", "--unshare-net", "/bin/true"])
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
    };
    let found = std::env::split_paths(&std::env::var_os("PATH")?).map(|dir| dir.join("bwrap")).find(starts)?;
    Some(WORKING.get_or_init(|| found.display().to_string()).clone())
}

/// Lot A2b: whole filesystem read-only, then the writable directories bound read-write.
/// Credential locations are hidden and the git config and hooks are bound read-only on top.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub fn bwrap_args(workspace_root: &Path, program: &str, args: &[String]) -> Vec<String> {
    bwrap_args_in(workspace_root, &Scope::current(workspace_root), program, args)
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
    if let Some(confined) = &layout.confined {
        for dir in &confined.hidden {
            out.extend(["--tmpfs".to_string(), dir.display().to_string()]);
        }
        out.extend(["--bind".to_string(), confined.temp.display().to_string(), "/tmp".to_string()]);
        out.extend(["--setenv", "TMPDIR", "/tmp"].map(String::from));
        for dir in &confined.readable {
            let dir = dir.display().to_string();
            out.extend(["--ro-bind".to_string(), dir.clone(), dir]);
        }
        let space = canonical(workspace_root).display().to_string();
        out.extend(["--bind".to_string(), space.clone(), space]);
        // `/proc/<pid>/root` of a process outside the sandbox leads back to the real files.
        out.extend(["--unshare-pid", "--unshare-net"].map(String::from));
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
    profile_in(workspace_root, &Scope::current(workspace_root))
}

#[cfg(target_os = "macos")]
pub(crate) fn profile_in(workspace_root: &Path, scope: &Scope) -> String {
    let mut layout = layout(workspace_root, &["/private/tmp", "/private/var/folders"].map(PathBuf::from), scope);
    layout.writable.push(PathBuf::from("/dev"));
    let filters = |kind: &str, paths: &[PathBuf]| -> String {
        paths.iter().map(|path| format!("({kind} \"{}\")", escape(path))).collect::<Vec<_>>().join(" ")
    };
    // A rule without filters would match everything.
    let rule = |action: &str, filters: String| {
        if filters.is_empty() { String::new() } else { format!("({action} {filters})\n") }
    };
    let confined = layout.confined.as_ref().map_or_else(String::new, |confined| {
        let own = [canonical(workspace_root), confined.temp.clone()];
        // Programs look at each parent of a folder to resolve a path; its content stays hidden.
        let mut parents: Vec<PathBuf> = own
            .iter()
            .chain(&confined.readable)
            .flat_map(|dir| dir.ancestors().skip(1).map(Path::to_path_buf))
            .collect();
        parents.sort();
        parents.dedup();
        format!(
            "{}{}{}{}{CONFINED_ACTIONS}",
            rule("deny file-read* file-write*", filters("subpath", &confined.hidden)),
            rule("allow file-read-metadata", filters("literal", &parents)),
            rule("allow file-read*", filters("subpath", &confined.readable)),
            rule("allow file-read* file-write*", filters("subpath", &own)),
        )
    });
    // Later rules win: the denies come after the allow. The last rule blocks connections to the
    // Prime daemon socket (`prime::new_endpoint`): its `ExecuteBash` runs outside the sandbox.
    format!(
        "(version 1)\n(allow default)\n(deny file-write*)\n{}{confined}{}{}{}",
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

/// Hidden from a Taff command, with the home directory: the files of the users, their disks, the shared
/// temp folders, and the sockets of the running services (Docker gives the whole computer away).
#[cfg(any(target_os = "macos", target_os = "linux"))]
const HIDDEN_ROOTS: [&str; 10] = [
    "/Users", "/System/Volumes/Data/Users", "/Volumes", "/home", "/media", "/mnt", "/run", "/tmp", "/var/tmp",
    "/private/var/folders",
];

/// Below the home directory: interpreters and their packages, which a Taff command may read.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const HOME_INTERPRETERS: [&str; 13] = [
    ".pyenv", ".local/bin", ".local/lib", ".local/share/uv", "Library/Python", "miniconda3", "miniforge3",
    "anaconda3", "opt/anaconda3", ".nvm", ".volta", ".bun", ".asdf",
];

/// Ways out of a Taff space that are not files: the network, and programs or services outside the
/// sandbox that would open a file, run a program, or give the clipboard, the passwords or the screen.
#[cfg(target_os = "macos")]
const CONFINED_ACTIONS: &str = r#"(deny network*)
(deny lsopen)
(deny appleevent-send)
(deny job-creation)
(deny user-preference-read)
(deny signal (target others))
(deny mach-lookup
    (global-name "com.apple.SecurityServer")
    (global-name "com.apple.securityd")
    (global-name "com.apple.securityd.xpc")
    (global-name "com.apple.pasteboard.1")
    (global-name "com.apple.cfprefsd.agent")
    (global-name "com.apple.cfprefsd.daemon")
    (global-name-regex #"^com\.apple\.metadata\.mds")
    (global-name "com.apple.windowserver.active")
    (global-name-regex #"^com\.apple\.screencapture"))
"#;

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
    /// Taff space: the personal folders are hidden, except the workspace, and commands are cut off from
    /// the network and the other programs. The folder replaces the shared temp folders.
    pub confined: Option<PathBuf>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
impl Scope {
    /// The classic agent: the real directories of this process, nothing extra.
    pub fn current(workspace_root: &Path) -> Self {
        Self {
            home: crate::sensitive::real_home(),
            data: crate::sensitive::real_data_dir(),
            writable: Vec::new(),
            kernel: false,
            confined: crate::space_policy::space_policy(workspace_root).map(|_| own_temp(workspace_root)),
        }
    }
}

/// Temp folder of the commands of one Taff space, for this run of the app.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn own_temp(space: &Path) -> PathBuf {
    use std::{collections::BTreeMap, os::unix::fs::DirBuilderExt, sync::Mutex};
    static FOLDERS: Mutex<BTreeMap<PathBuf, PathBuf>> = Mutex::new(BTreeMap::new());
    let mut folders = FOLDERS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let folder = folders
        .entry(space.to_path_buf())
        .or_insert_with(|| std::env::temp_dir().join(format!("claake-{}", uuid::Uuid::new_v4())));
    // Each time: the system may have cleaned it up since the last command.
    let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&*folder);
    folder.clone()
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
    /// Only in a Taff space.
    confined: Option<Confined>,
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
struct Confined {
    /// Neither read nor written, except `temp`, `readable` and the workspace.
    hidden: Vec<PathBuf>,
    /// Private temp folder.
    temp: PathBuf,
    /// Read-only.
    readable: Vec<PathBuf>,
}

/// Workspace, the platform's temp directories (`temps`), existing tool caches, and the git common dir
/// of a worktree when it lives outside the workspace, the scope's extra directories and, when
/// it asks for it, the main worktree of a linked worktree.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn layout(workspace_root: &Path, temps: &[PathBuf], scope: &Scope) -> Layout {
    let workspace = canonical(workspace_root);
    let mut writable = Vec::new();
    if !covers_home(&workspace, scope) {
        writable.push(workspace.clone());
    }
    match &scope.confined {
        Some(temp) => writable.push(canonical(temp)),
        None => writable.extend(temps.iter().cloned()),
    }
    writable.extend(scope.writable.iter().map(|dir| canonical(dir)));
    if let Some(home) = scope.home.as_ref().filter(|_| scope.confined.is_none()) {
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
    // In a Taff space, a repository around it or a planted `.git` file gives no access outside.
    if let Some(git) = git_dirs(&workspace).filter(|git| scope.confined.is_none() || git.common.starts_with(&workspace)) {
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
    if scope.confined.is_some() {
        locked_entries.push(workspace.join(claakecode_taff::spaces::META_FILE));
    }
    let mut hidden = crate::sensitive::paths_in(scope.home.as_deref(), scope.data.as_deref());
    hidden.extend(daemon_socket_dirs());
    if let Some(data) = &scope.data {
        let agent = canonical(data).join("prime").join("agent");
        locked_entries.extend(PRIME_CONFIG.iter().map(|name| agent.join(name)));
    }
    let confined = scope.confined.as_ref().map(|temp| {
        let home = scope.home.as_deref().map(canonical);
        let existing = |paths: Vec<PathBuf>| paths.iter().filter(|path| path.is_dir()).map(|path| canonical(path)).collect();
        Confined {
            hidden: existing(HIDDEN_ROOTS.iter().map(PathBuf::from).chain(home.clone()).collect()),
            temp: canonical(temp),
            readable: existing(home.iter().flat_map(|home| HOME_INTERPRETERS.iter().map(|dir| home.join(dir))).collect()),
        }
    });
    Layout { writable, hidden, locked_entries, locked_trees, confined }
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
            confined: None,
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
        let hidden = layout(Path::new("/tmp"), &[], &Scope::current(Path::new("/tmp"))).hidden;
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
        let scope = Scope { home: Some(home.clone()), data: Some(data.clone()), writable: vec![data.join("prime")], kernel: false, confined: None };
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

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod confined_tests {
    use super::*;

    /// A home directory with two Taff projects, a personal folder and an interpreter folder.
    fn home_with_projects() -> (PathBuf, PathBuf, Scope) {
        let home = canonical(&std::env::temp_dir()).join(format!("claakecode-confined-{}", uuid::Uuid::new_v4()));
        for dir in ["Claake Taff/Projets/A", "Claake Taff/Projets/B", "Documents", ".pyenv/bin", ".cache", "data", "temp"] {
            std::fs::create_dir_all(home.join(dir)).unwrap();
        }
        for file in ["Claake Taff/Projets/A/mine.txt", "Claake Taff/Projets/A/.claake.json", "Claake Taff/Projets/B/notes.txt", "Documents/letter.txt", ".pyenv/bin/tool"] {
            std::fs::write(home.join(file), "content").unwrap();
        }
        let scope = Scope {
            home: Some(home.clone()),
            data: Some(home.join("data")),
            writable: Vec::new(),
            kernel: false,
            confined: Some(home.join("temp")),
        };
        (home.clone(), home.join("Claake Taff/Projets/A"), scope)
    }

    fn command(space: &Path, scope: &Scope, script: &str) -> Option<std::process::Command> {
        let args = ["-c".to_string(), script.to_string()];
        #[cfg(target_os = "macos")]
        let (program, args) = {
            if !seatbelt_usable() {
                return None;
            }
            (SANDBOX_EXEC.to_string(), [&["-p".to_string(), profile_in(space, scope), "/bin/bash".to_string()][..], &args].concat())
        };
        #[cfg(target_os = "linux")]
        let (program, args) = (bwrap_path()?, bwrap_args_in(space, scope, "/bin/bash", &args));
        let mut command = std::process::Command::new(program);
        command.args(args).current_dir(space);
        #[cfg(target_os = "macos")]
        command.env("TMPDIR", scope.confined.as_ref().unwrap());
        Some(command)
    }

    /// Runs the real sandbox: skipped where it cannot start. Every escape works outside of it, so a
    /// refusal always comes from the sandbox.
    #[test]
    fn a_confined_command_only_reaches_its_space_and_the_interpreters() {
        let (home, space, scope) = home_with_projects();
        std::os::unix::fs::symlink(home.join("Documents"), space.join("link")).unwrap();
        let ok = |script: &str| command(&space, &scope, script).map(|mut command| command.output().unwrap().status.success());
        let starts = ok("true");
        if starts != Some(true) {
            std::fs::remove_dir_all(&home).unwrap();
            // With a working sandbox-exec, a profile that does not start is a broken profile.
            assert!(!cfg!(target_os = "macos") || starts.is_none(), "the Taff profile does not start");
            eprintln!("skipped: the sandbox does not start here");
            return;
        }
        for script in [
            "cat mine.txt && echo new > new.txt && cat new.txt".to_string(),
            "python3 -c 'import os; os.path.realpath(\"mine.txt\"); open(\"py.txt\", \"w\").write(\"x\")'".to_string(),
            "file=$(mktemp) && echo x > \"$file\" && cat \"$file\"".to_string(),
            "python3 -c 'import tempfile; tempfile.NamedTemporaryFile().write(b\"x\")'".to_string(),
            format!("cat '{}'", home.join(".pyenv/bin/tool").display()),
        ] {
            assert_eq!(ok(&script), Some(true), "{script}");
        }

        let (other, letter) = (home.join("Claake Taff/Projets/B"), home.join("Documents/letter.txt"));
        let shared = std::env::temp_dir().join(format!("claakecode-shared-{}", uuid::Uuid::new_v4()));
        std::fs::write(&shared, "another program").unwrap();
        let service = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = service.local_addr().unwrap().port();
        let mut program = std::process::Command::new("sleep").arg("60").spawn().unwrap();
        for script in [
            format!("cat '{}/notes.txt'", other.display()),
            "cat ../B/notes.txt".to_string(),
            "cat link/letter.txt".to_string(),
            format!("cat '{}'", letter.display()),
            format!("rm -f hard.txt; ln '{}' hard.txt && cat hard.txt", letter.display()),
            format!("test -n \"$(ls -A '{}')\"", other.display()),
            format!("cat '{}'", shared.display()),
            format!("python3 -c 'import socket; socket.create_connection((\"127.0.0.1\", {port}), 5)'"),
            format!("kill -0 {}", program.id()),
        ] {
            let outside = std::process::Command::new("/bin/bash").args(["-c", &script]).current_dir(&space).output().unwrap();
            assert!(outside.status.success(), "not an escape: {script}");
            assert_eq!(ok(&script), Some(false), "{script}");
        }
        assert_eq!(ok(&format!("echo x > '{0}/notes.txt' && test -s '{0}/notes.txt'", other.display())), Some(false));
        assert_eq!(std::fs::read_to_string(other.join("notes.txt")).unwrap(), "content");
        assert_eq!(ok("rm .claake.json || echo x > .claake.json || mv .claake.json x"), Some(false));
        program.kill().unwrap();
        program.wait().unwrap();
        std::fs::remove_file(&shared).unwrap();
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn bwrap_hides_the_home_before_it_binds_the_space() {
        let (home, space, mut scope) = home_with_projects();
        let position = |args: &[String], option: &str, path: &Path| {
            let path = path.display().to_string();
            args.windows(2).rposition(|pair| pair[0] == option && pair[1] == path)
        };
        let args = bwrap_args_in(&space, &scope, "/bin/true", &[]);
        let hidden = position(&args, "--tmpfs", &home).unwrap();
        assert!(hidden < position(&args, "--bind", &space).unwrap());
        assert!(hidden < position(&args, "--ro-bind", &home.join(".pyenv")).unwrap());
        assert!(position(&args, "--bind", &home.join(".cache")).is_none());

        // Claake Code: the home stays readable and the tool caches writable.
        scope.confined = None;
        let args = bwrap_args_in(&space, &scope, "/bin/true", &[]);
        assert!(position(&args, "--tmpfs", &home).is_none());
        assert!(position(&args, "--bind", &home.join(".cache")).is_some());
        std::fs::remove_dir_all(&home).unwrap();
    }

    /// A repository above the space, such as versioned dotfiles, must not become writable.
    #[test]
    fn a_repository_around_the_space_gives_no_access() {
        let (home, space, mut scope) = home_with_projects();
        let status = std::process::Command::new("git").args(["init", "-q"]).current_dir(&home).status().unwrap();
        assert!(status.success());
        assert!(!layout(&space, &[], &scope).writable.contains(&home.join(".git")));
        scope.confined = None;
        assert!(layout(&space, &[], &scope).writable.contains(&home.join(".git")));
        std::fs::remove_dir_all(&home).unwrap();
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
