//! Locations that hold credentials. This is the single list: the `read`, `grep` and `glob` tools
//! refuse them and the bash/python sandbox hides them.

use anyhow::{bail, Result};
use std::path::{Path, PathBuf};

/// Under the user's home directory. The macOS keychain is not listed: its items are encrypted and
/// guarded by the OS, and hiding the files breaks `gh` and git's credential helper.
const HOME_ENTRIES: [&str; 8] = [
    ".ssh",
    ".aws",
    ".gnupg",
    ".config/gcloud",
    ".kube",
    ".docker/config.json",
    ".netrc",
    ".git-credentials",
];

/// Prime's private root, below the data directory, holds its own `agent/auth.json`.
const PRIME_AUTH: [&str; 3] = ["prime", "agent", "auth.json"];

/// The user's real home directory (not `$HOME`, which a sandboxed tool may have changed).
pub fn real_home() -> Option<PathBuf> {
    directories::BaseDirs::new().map(|base| base.home_dir().to_path_buf())
}

/// Claake's data directory (settings database, provider sign-ins, Prime's private root).
pub fn real_data_dir() -> Option<PathBuf> {
    directories::ProjectDirs::from("dev", "williampeynichou", "claakecode")
        .map(|dirs| dirs.data_local_dir().to_path_buf())
}

/// Every sensitive path that can exist on this machine, symlink targets included.
pub fn paths() -> Vec<PathBuf> {
    paths_in(real_home().as_deref(), real_data_dir().as_deref())
}

/// Same list for the given home and data directories.
pub fn paths_in(home: Option<&Path>, data: Option<&Path>) -> Vec<PathBuf> {
    let mut found = Vec::new();
    if let Some(home) = home {
        let home = canonical(home);
        found.extend(HOME_ENTRIES.iter().map(|entry| home.join(entry)));
    }
    if let Some(data) = data {
        let data = canonical(data);
        if let Ok(entries) = std::fs::read_dir(&data) {
            found.extend(
                entries
                    .flatten()
                    .filter(|entry| is_data_credential(&entry.file_name().to_string_lossy()))
                    .map(|entry| entry.path()),
            );
        }
        found.push(PRIME_AUTH.iter().fold(data, |path, part| path.join(part)));
    }
    let resolved: Vec<PathBuf> = found
        .iter()
        .map(|path| canonical(path))
        .filter(|path| !found.contains(path))
        .collect();
    found.extend(resolved);
    found
}

/// Provider and account sign-ins, database passwords, and the settings database (MCP tokens,
/// remote device keys), including its `-wal` and `-shm` files and its `.v<N>.bak` backups.
fn is_data_credential(name: &str) -> bool {
    name.ends_with("auth.json")
        || name.contains("secrets")
        || name.starts_with("desktop-state.sqlite3")
}

/// Fails when `path` (symlinks and `..` resolved) is a sensitive location or inside one.
pub fn ensure_readable(path: &Path) -> Result<()> {
    check(&paths(), path, false)
}

/// Like [`ensure_readable`], and also fails for a directory that has a sensitive location
/// inside it, because a recursive search of that directory would reach it.
pub fn ensure_tree_readable(path: &Path) -> Result<()> {
    check(&paths(), path, true)
}

fn check(sensitive: &[PathBuf], path: &Path, whole_tree: bool) -> Result<()> {
    let resolved = canonical(path);
    if sensitive.iter().any(|entry| contains(entry, &resolved)) {
        bail!(
            "access to {} is blocked: it can hold credentials",
            path.display()
        );
    }
    if whole_tree
        && sensitive
            .iter()
            .any(|entry| entry.exists() && contains(&resolved, entry))
    {
        bail!(
            "access to {} is blocked: it contains locations that hold credentials",
            path.display()
        );
    }
    Ok(())
}

fn canonical(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

/// `inner` is `outer` or below it. File systems of macOS and Windows ignore case.
fn contains(outer: &Path, inner: &Path) -> bool {
    if cfg!(any(target_os = "macos", windows)) {
        let fold = |path: &Path| PathBuf::from(path.to_string_lossy().to_lowercase());
        return fold(inner).starts_with(fold(outer));
    }
    inner.starts_with(outer)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A temp dir standing in for the home directory, with one sensitive folder in it.
    fn fake_home() -> (PathBuf, Vec<PathBuf>) {
        let home = canonical(&std::env::temp_dir())
            .join(format!("claakecode-sensitive-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(home.join(".ssh")).unwrap();
        std::fs::write(home.join(".ssh/id_ed25519"), "key").unwrap();
        std::fs::write(home.join("notes.txt"), "ok").unwrap();
        let sensitive = vec![home.join(".ssh")];
        (home, sensitive)
    }

    #[test]
    fn refuses_sensitive_paths_and_what_is_inside() {
        let (home, sensitive) = fake_home();
        assert!(check(&sensitive, &home.join(".ssh"), false).is_err());
        assert!(check(&sensitive, &home.join(".ssh/id_ed25519"), false).is_err());
        assert!(check(&sensitive, &home.join("notes.txt"), false).is_ok());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn resolves_dot_dot_before_checking() {
        let (home, sensitive) = fake_home();
        std::fs::create_dir_all(home.join("sub")).unwrap();
        assert!(check(&sensitive, &home.join("sub/../.ssh/id_ed25519"), false).is_err());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn resolves_symlinks_before_checking() {
        let (home, sensitive) = fake_home();
        std::os::unix::fs::symlink(home.join(".ssh/id_ed25519"), home.join("innocent")).unwrap();
        assert!(check(&sensitive, &home.join("innocent"), false).is_err());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn tree_check_also_refuses_ancestors_of_existing_sensitive_paths() {
        let (home, sensitive) = fake_home();
        assert!(check(&sensitive, &home, false).is_ok());
        assert!(check(&sensitive, &home, true).is_err());
        assert!(check(&sensitive, &home.join("notes.txt"), true).is_ok());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn paths_in_lists_the_given_home_and_data_dir_only() {
        let (home, _) = fake_home();
        let data = home.join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("desktop-state.sqlite3"), "").unwrap();
        std::fs::write(data.join("desktop-state.sqlite3.v13.bak"), "").unwrap();
        let listed = paths_in(Some(&home), Some(&data));
        assert!(listed.contains(&home.join(".ssh")));
        assert!(listed.contains(&data.join("desktop-state.sqlite3")));
        assert!(listed.contains(&data.join("desktop-state.sqlite3.v13.bak")));
        assert!(listed.contains(&data.join("prime/agent/auth.json")));
        assert!(listed.iter().all(|path| path.starts_with(&home)));
        assert!(paths_in(None, None).is_empty());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn the_real_list_covers_the_usual_credential_folders() {
        let listed = paths();
        for entry in [
            ".ssh",
            ".aws",
            ".gnupg",
            ".config/gcloud",
            ".kube",
            ".netrc",
        ] {
            assert!(
                listed.iter().any(|path| path.ends_with(entry)),
                "{entry} is missing"
            );
        }
    }
}
