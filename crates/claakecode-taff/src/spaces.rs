//! Spaces: the folder of each project, and the shared folder of free conversations.
//!
//! ```text
//! <root>/Conversations/            free conversations
//! <root>/Projets/<name>/.claake.json   id, title, date
//!                       AGENTS.md      memory, read by the agent on every message
//!                       Documents/     given by the user
//!                       Creations/     made by Claaky
//! <root>/Archives/                 archived projects, never deleted by the app
//! ```
//! Conversations stay in the app database, keyed by the folder path. This is why renaming a project
//! only changes its title: moving the folder would lose them.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::files;

pub const MEMORY_FILE: &str = "AGENTS.md";
pub const DOCUMENTS_DIR: &str = "Documents";
pub const CREATIONS_DIR: &str = "Creations";
pub const GOAL_HEADING: &str = "## Objectif";
pub const MEMORY_HEADING: &str = "## À retenir";

const FREE_DIR: &str = "Conversations";
const RESEARCH_DIR: &str = "Recherche";
const COMPANION_DIR: &str = "Claaky";
const PROJECTS_DIR: &str = "Projets";
const ARCHIVES_DIR: &str = "Archives";
/// Id, name and kind of a project. Commands cannot change it.
pub const META_FILE: &str = ".claake.json";
const MAX_NAME_CHARS: usize = 80;

/// What a space is for. It decides the instructions and the tools of its conversations.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    #[default]
    Everyday,
    Research,
    /// The conversation the user keeps with Claaky.
    Companion,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub kind: Kind,
    pub path: PathBuf,
    pub created_at_ms: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    id: String,
    name: String,
    #[serde(default)]
    kind: Kind,
    created_at_ms: u64,
}

/// Folder that holds everything Taff creates. Not `Claake`: that name can already be a code project.
pub fn root_in(home: &Path) -> PathBuf {
    home.join("Claake Taff")
}

/// True when `workspace` is a Taff space (free conversations or a project).
pub fn is_space(root: &Path, workspace: &Path) -> bool {
    let (root, workspace) = (real_path(root), real_path(workspace));
    is_free_space(&root, &workspace) || workspace.parent() == Some(&root.join(PROJECTS_DIR))
}

/// `path` without symlinks, or unchanged when it is gone: a project archived during a turn keeps its limits.
pub(crate) fn real_path(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

pub(crate) fn is_free_space(root: &Path, workspace: &Path) -> bool {
    let (root, workspace) = (real_path(root), real_path(workspace));
    [FREE_DIR, RESEARCH_DIR, COMPANION_DIR]
        .iter()
        .any(|dir| workspace == root.join(dir))
}

/// What `workspace` is for, or `None` when it belongs to Claake Code.
pub fn kind_of(root: &Path, workspace: &Path) -> Option<Kind> {
    if !is_space(root, workspace) {
        return None;
    }
    for (dir, kind) in [
        (RESEARCH_DIR, Kind::Research),
        (COMPANION_DIR, Kind::Companion),
    ] {
        if real_path(workspace) == real_path(root).join(dir) {
            return Some(kind);
        }
    }
    Some(load(workspace).map_or(Kind::Everyday, |project| project.kind))
}

/// Folder of the research conversations that belong to no topic, created on first use.
pub fn research_space(root: &Path) -> Result<PathBuf> {
    let path = root.join(RESEARCH_DIR);
    create_layout(&path)?;
    Ok(path)
}

/// Folder of the conversation with Claaky, created on first use with its memory.
pub fn companion_space(root: &Path) -> Result<PathBuf> {
    let path = root.join(COMPANION_DIR);
    create_layout(&path)?;
    let memory = path.join(MEMORY_FILE);
    if !memory.exists() {
        files::save(&memory, format!("# Claaky\n\n{MEMORY_HEADING}\n"))
            .context("unable to create the memory")?;
    }
    Ok(path)
}

/// Folder of the free conversations, created on first use.
pub fn free_space(root: &Path) -> Result<PathBuf> {
    let path = root.join(FREE_DIR);
    create_layout(&path)?;
    Ok(path)
}

/// Projects, newest first. A folder without readable metadata is not a project and is skipped.
pub fn list(root: &Path) -> Result<Vec<Project>> {
    let entries = match fs::read_dir(root.join(PROJECTS_DIR)) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err).context("unable to list the projects"),
    };
    let mut projects: Vec<Project> = entries
        .flatten()
        .filter_map(|entry| load(&entry.path()))
        .collect();
    projects.sort_by(|a, b| {
        b.created_at_ms
            .cmp(&a.created_at_ms)
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(projects)
}

pub fn find(root: &Path, id: &str) -> Result<Project> {
    list(root)?
        .into_iter()
        .find(|project| project.id == id)
        .context("project not found")
}

pub fn create(root: &Path, name: &str, goal: &str, now_ms: u64) -> Result<Project> {
    create_kind(root, Kind::Everyday, name, goal, now_ms)
}

pub fn create_kind(
    root: &Path,
    kind: Kind,
    name: &str,
    goal: &str,
    now_ms: u64,
) -> Result<Project> {
    let name = clean_name(name)?;
    let projects = root.join(PROJECTS_DIR);
    fs::create_dir_all(&projects).context("unable to create the projects folder")?;
    let path = claim_folder(&projects, &folder_name(&name))?;
    create_layout(&path)?;
    let goal = goal.trim();
    let goal = if goal.is_empty() {
        String::new()
    } else {
        format!("{GOAL_HEADING}\n\n{goal}\n\n")
    };
    files::save(
        &path.join(MEMORY_FILE),
        format!("# {name}\n\n{goal}{MEMORY_HEADING}\n"),
    )
    .context("unable to create the project memory")?;
    let meta = Meta {
        id: uuid::Uuid::new_v4().to_string(),
        name,
        kind,
        created_at_ms: now_ms,
    };
    save_meta(&path, &meta)?;
    Ok(project(path, meta))
}

pub fn rename(root: &Path, id: &str, name: &str) -> Result<Project> {
    let current = find(root, id)?;
    let meta = Meta {
        id: current.id,
        name: clean_name(name)?,
        kind: current.kind,
        created_at_ms: current.created_at_ms,
    };
    save_meta(&current.path, &meta)?;
    Ok(project(current.path, meta))
}

/// Takes a project out of the list. Its folder moves to `Archives/`; nothing is deleted.
pub fn archive(root: &Path, id: &str) -> Result<()> {
    let project = find(root, id)?;
    let archives = root.join(ARCHIVES_DIR);
    fs::create_dir_all(&archives).context("unable to create the archives folder")?;
    let folder = project
        .path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("Projet");
    let target = claim_folder(&archives, folder)?;
    // `rename` replaces an empty folder on Unix but not on Windows.
    fs::remove_dir(&target)?;
    fs::rename(&project.path, &target).context("unable to archive the project")
}

fn project(path: PathBuf, meta: Meta) -> Project {
    Project {
        id: meta.id,
        name: meta.name,
        kind: meta.kind,
        path,
        created_at_ms: meta.created_at_ms,
    }
}

fn load(path: &Path) -> Option<Project> {
    let meta = serde_json::from_str(&fs::read_to_string(path.join(META_FILE)).ok()?).ok()?;
    Some(project(path.to_path_buf(), meta))
}

fn save_meta(path: &Path, meta: &Meta) -> Result<()> {
    files::save(&path.join(META_FILE), serde_json::to_string_pretty(meta)?)
        .context("unable to save the project")
}

fn create_layout(path: &Path) -> Result<()> {
    for dir in [DOCUMENTS_DIR, CREATIONS_DIR] {
        fs::create_dir_all(path.join(dir)).context("unable to create the project folder")?;
    }
    Ok(())
}

fn clean_name(name: &str) -> Result<String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        bail!("the project needs a name");
    }
    Ok(name.chars().take(MAX_NAME_CHARS).collect())
}

/// Folder name accepted by macOS, Windows and Linux, still readable by a human.
fn folder_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_control() || r#"/\:*?"<>|"#.contains(c) {
                '-'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c == ' ');
    let stem = cleaned
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let numbered = stem.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.ends_with(|c: char| c.is_ascii_digit());
    if cleaned.is_empty() {
        "Projet".into()
    } else if numbered || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        format!("Projet {cleaned}")
    } else {
        cleaned.into()
    }
}

/// Creates `<parent>/<name>`, or `<name> 2`, `<name> 3`… when it is taken.
fn claim_folder(parent: &Path, name: &str) -> Result<PathBuf> {
    for n in 1.. {
        let path = parent.join(if n == 1 {
            name.to_string()
        } else {
            format!("{name} {n}")
        });
        match fs::create_dir(&path) {
            Ok(()) => return Ok(path),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err).context("unable to create the project folder"),
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_topic_stays_a_research_space() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let topic = create_kind(root, Kind::Research, "Agents", "", 1).unwrap();
        let class = create(root, "Classe", "", 2).unwrap();
        // Projects made before research existed have no kind on disk.
        let old = r#"{"id":"x","name":"Vieux","createdAtMs":3}"#;
        fs::write(class.path.join(META_FILE), old).unwrap();
        rename(root, &topic.id, "Agents de code").unwrap();
        let kind = |path: &Path| kind_of(root, path);
        assert_eq!(kind(&topic.path), Some(Kind::Research));
        assert_eq!(kind(&class.path), Some(Kind::Everyday));
        assert_eq!(kind(&research_space(root).unwrap()), Some(Kind::Research));
        assert_eq!(kind(&free_space(root).unwrap()), Some(Kind::Everyday));
        assert_eq!(kind(&companion_space(root).unwrap()), Some(Kind::Companion));
        assert_eq!(kind(root), None);
    }

    #[test]
    fn a_new_project_gets_its_folders_and_a_memory_the_agent_reads() {
        let root = tempfile::tempdir().unwrap();
        let project = create(root.path(), "  Classe de  CM2 ", "Préparer mes cours.", 5).unwrap();
        assert_eq!(project.name, "Classe de CM2");
        assert_eq!(project.path, root.path().join("Projets/Classe de CM2"));
        assert!(
            project.path.join(DOCUMENTS_DIR).is_dir() && project.path.join(CREATIONS_DIR).is_dir()
        );
        assert_eq!(
            fs::read_to_string(project.path.join(MEMORY_FILE)).unwrap(),
            "# Classe de CM2\n\n## Objectif\n\nPréparer mes cours.\n\n## À retenir\n"
        );
        assert_eq!(list(root.path()).unwrap(), [project]);
    }

    #[test]
    fn two_projects_can_share_a_name_without_sharing_a_folder() {
        let root = tempfile::tempdir().unwrap();
        let first = create(root.path(), "Budget", "", 1).unwrap();
        let second = create(root.path(), "Budget", "", 2).unwrap();
        assert_ne!(first.path, second.path);
        assert_eq!(list(root.path()).unwrap(), [second, first]);
    }

    #[test]
    fn a_name_never_escapes_the_projects_folder() {
        let root = tempfile::tempdir().unwrap();
        for name in ["../../etc", "/tmp/x", "..", "a/b\\c", "CON", "com1.txt"] {
            let project = create(root.path(), name, "", 1).unwrap();
            assert_eq!(
                project.path.parent(),
                Some(root.path().join(PROJECTS_DIR).as_path()),
                "{name}"
            );
        }
        assert_eq!(folder_name(".."), "Projet");
        assert_eq!(folder_name("com1.txt"), "Projet com1.txt");
        assert!(create(root.path(), " \n ", "", 1).is_err());
    }

    #[test]
    fn renaming_keeps_the_folder_so_conversations_are_not_lost() {
        let root = tempfile::tempdir().unwrap();
        let before = create(root.path(), "Coaching", "", 1).unwrap();
        let after = rename(root.path(), &before.id, "Coaching 2027").unwrap();
        assert_eq!(
            (after.name.as_str(), &after.path),
            ("Coaching 2027", &before.path)
        );
        assert_eq!(list(root.path()).unwrap(), [after]);
    }

    #[test]
    fn archiving_keeps_every_document() {
        let root = tempfile::tempdir().unwrap();
        for expected in ["Budget", "Budget 2"] {
            let project = create(root.path(), "Budget", "", 1).unwrap();
            fs::write(project.path.join("Documents/a.txt"), expected).unwrap();
            archive(root.path(), &project.id).unwrap();
            let kept = root
                .path()
                .join(ARCHIVES_DIR)
                .join(expected)
                .join("Documents/a.txt");
            assert_eq!(fs::read_to_string(kept).unwrap(), expected);
        }
        assert!(list(root.path()).unwrap().is_empty());
    }

    #[test]
    fn only_taff_folders_are_spaces() {
        let root = tempfile::tempdir().unwrap();
        let free = free_space(root.path()).unwrap();
        let project = create(root.path(), "Budget", "", 1).unwrap();
        assert!(is_space(root.path(), &free) && is_space(root.path(), &project.path));
        assert!(!is_space(root.path(), root.path()));
        assert!(!is_space(root.path(), &project.path.join(DOCUMENTS_DIR)));
        assert!(!is_space(root.path(), Path::new("/")));
    }
}
