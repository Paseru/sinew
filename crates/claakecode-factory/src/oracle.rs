use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{bail, Context};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::policy::{Ecosystem, Policy};

pub const POLICY_PATH: &str = ".claake/factory.toml";
const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", "__pycache__", ".venv", ".claake"];

/// Empreintes de l'oracle au gel. Seuls les fichiers existants figurent dans les tables :
/// un fichier créé ou supprimé ensuite change donc la table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrozenContract {
    pub commit: String,
    pub cases: usize,
    pub files: BTreeMap<String, String>,
    pub watched: BTreeMap<String, String>,
}

pub fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

fn walk(start: &Path, name_ok: &dyn Fn(&str) -> bool, out: &mut Vec<PathBuf>) {
    let Ok(meta) = std::fs::metadata(start) else { return };
    if meta.is_file() {
        out.push(start.to_path_buf());
        return;
    }
    let Ok(entries) = std::fs::read_dir(start) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) {
                walk(&path, name_ok, out);
            }
        } else if name_ok(&name) {
            out.push(path);
        }
    }
}

fn root_files(root: &Path, matches: impl Fn(&str) -> bool) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else { return vec![] };
    entries
        .flatten()
        .filter(|e| e.path().is_file() && matches(&e.file_name().to_string_lossy()))
        .map(|e| e.path())
        .collect()
}

fn hash_set(root: &Path, files: Vec<PathBuf>) -> anyhow::Result<BTreeMap<String, String>> {
    let mut map = BTreeMap::new();
    for f in files {
        if f.is_file() {
            let bytes = std::fs::read(&f).with_context(|| format!("lecture de {}", f.display()))?;
            map.insert(rel(root, &f), sha256(&bytes));
        }
    }
    Ok(map)
}

fn safe(path: &str) -> anyhow::Result<()> {
    let p = Path::new(path);
    if p.is_absolute() || p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        bail!("chemin hors du dépôt : {path}");
    }
    Ok(())
}

pub(crate) fn oracle_files(policy: &Policy, root: &Path) -> anyhow::Result<BTreeMap<String, String>> {
    let c = &policy.contract;
    let mut files = Vec::new();
    for p in c.acceptance_paths.iter().chain(&c.frozen) {
        safe(p)?;
        walk(&root.join(p), &|_| true, &mut files);
    }
    files.push(root.join(POLICY_PATH));
    match c.ecosystem {
        Ecosystem::Python => {
            files.extend(root_files(root, |n| n == "pytest.ini"));
            files.push(root.join("conftest.py"));
            for p in &c.acceptance_paths {
                let mut dir = root.join(p);
                while dir.starts_with(root) && dir != root {
                    files.push(dir.join("conftest.py"));
                    if !dir.pop() {
                        break;
                    }
                }
            }
        }
        Ecosystem::Node => files.extend(root_files(root, |n| {
            n.starts_with("vitest.config.") || n.starts_with("jest.config.")
        })),
        Ecosystem::Rust => {
            files.push(root.join(".cargo/config.toml"));
            files.push(root.join(".config/nextest.toml"));
        }
    }
    hash_set(root, files)
}

pub(crate) fn watched_files(policy: &Policy, root: &Path) -> anyhow::Result<BTreeMap<String, String>> {
    let c = &policy.contract;
    let mut files = Vec::new();
    for p in &c.watched {
        safe(p)?;
        walk(&root.join(p), &|_| true, &mut files);
    }
    match c.ecosystem {
        Ecosystem::Python => {
            files.extend(root_files(root, |n| matches!(n, "pyproject.toml" | "setup.cfg" | "tox.ini")))
        }
        Ecosystem::Node => files.extend(root_files(root, |n| {
            n == "package.json" || n.starts_with("vite.config.") || (n.starts_with("tsconfig") && n.ends_with(".json"))
        })),
        Ecosystem::Rust => walk(root, &|n| n == "Cargo.toml", &mut files),
    }
    hash_set(root, files)
}

pub fn freeze(policy: &Policy, root: &Path, commit: &str, cases: usize) -> anyhow::Result<FrozenContract> {
    Ok(FrozenContract {
        commit: commit.to_string(),
        cases,
        files: oracle_files(policy, root)?,
        watched: watched_files(policy, root)?,
    })
}

fn changed(old: &BTreeMap<String, String>, new: &BTreeMap<String, String>) -> Vec<String> {
    let mut out: Vec<String> = old.keys().chain(new.keys()).filter(|k| old.get(*k) != new.get(*k)).cloned().collect();
    out.sort();
    out.dedup();
    out
}

pub(crate) fn changed_oracle(policy: &Policy, root: &Path, frozen: &FrozenContract) -> anyhow::Result<Vec<String>> {
    Ok(changed(&frozen.files, &oracle_files(policy, root)?))
}

/// Diff des fichiers surveillés depuis le gel ; vide si rien n'a changé.
pub fn watched_diff(policy: &Policy, root: &Path, frozen: &FrozenContract) -> anyhow::Result<String> {
    let paths = changed(&frozen.watched, &watched_files(policy, root)?);
    if paths.is_empty() {
        return Ok(String::new());
    }
    let out = Command::new("git")
        .current_dir(root)
        .args(["diff", &frozen.commit, "--"])
        .args(&paths)
        .output()
        .context("git diff")?;
    let diff = String::from_utf8_lossy(&out.stdout).into_owned();
    if diff.trim().is_empty() {
        return Ok(paths.iter().map(|p| format!("modifié : {p}\n")).collect());
    }
    Ok(diff)
}

pub(crate) fn git_changed_names(root: &Path, commit: &str) -> anyhow::Result<Vec<String>> {
    let out = Command::new("git")
        .current_dir(root)
        .args(["diff", "--name-only", commit])
        .output()
        .context("git diff --name-only")?;
    if !out.status.success() {
        bail!("git diff --name-only {commit} : {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).lines().map(str::to_string).collect())
}
