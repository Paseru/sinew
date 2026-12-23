//! Memory: what Claaky remembers, shown to the user who can correct it.
//!
//! The memory of a space is its `AGENTS.md`, which the agent also writes. We only understand the goal
//! (under `## Objectif`) and the bullets under `## À retenir`; every other line is kept byte for byte.
//! The personal memory is `<root>/Moi.md`: bullets that hold in every project, written by the user only.

use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeMap;
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{bail, Context, Result};
use serde::Serialize;

use crate::files;
use crate::spaces::{self, GOAL_HEADING, MEMORY_FILE, MEMORY_HEADING};

const PERSONAL_FILE: &str = "Moi.md";
const PERSONAL_PROMPT_HEADER: &str =
    "What the user wants you to know about them, in every project:";
/// The personal memory never grows the prompt beyond this many characters.
pub const PERSONAL_PROMPT_MAX_CHARS: usize = 4000;

/// A section written by the agent that the user can read but not edit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Group {
    pub title: String,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMemory {
    pub goal: String,
    pub items: Vec<String>,
    pub groups: Vec<Group>,
    /// Identifies the file content this was read from. A save with another version is refused.
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOutcome {
    /// False when the file changed since it was read: nothing was written and `memory` is the fresh content.
    pub saved: bool,
    pub memory: ProjectMemory,
}

/// Memory of a space: a project, the free conversations, or the conversation with Claaky.
pub fn read_space(root: &Path, space: &Path) -> Result<ProjectMemory> {
    Ok(parse(&read_text(&memory_path(root, space)?)?))
}

pub fn save_space(
    root: &Path,
    space: &Path,
    goal: &str,
    items: &[String],
    version: &str,
) -> Result<SaveOutcome> {
    let path = memory_path(root, space)?;
    let text = read_text(&path)?;
    let current = parse(&text);
    if current.version != version {
        return Ok(SaveOutcome {
            saved: false,
            memory: current,
        });
    }
    let mut lines = split_lines(&text);
    rewrite_goal(&mut lines, &clean_goal(goal));
    let items = clean_items(items);
    match find_heading(&lines, MEMORY_HEADING) {
        Some(heading) => {
            let end = section_end(&lines, heading);
            rewrite_bullets(&mut lines, heading + 1, end, heading + 1, &items);
        }
        None if items.is_empty() => {}
        None => {
            end_with_newline(&mut lines);
            if lines.last().is_some_and(|line| !line.trim().is_empty()) {
                lines.push("\n".to_string());
            }
            lines.push(format!("{MEMORY_HEADING}\n"));
            lines.extend(items.iter().map(|item| format!("- {item}\n")));
        }
    }
    let text = lines.concat();
    files::save(&path, &text).context("unable to save the memory")?;
    Ok(SaveOutcome {
        saved: true,
        memory: parse(&text),
    })
}

pub fn read_personal(root: &Path) -> Result<Vec<String>> {
    Ok(
        bullets(&split_lines(&read_text(&root.join(PERSONAL_FILE))?))
            .into_iter()
            .map(|(_, text)| text)
            .collect(),
    )
}

pub fn save_personal(root: &Path, items: &[String]) -> Result<Vec<String>> {
    let path = root.join(PERSONAL_FILE);
    let mut lines = split_lines(&read_text(&path)?);
    let end = lines.len();
    rewrite_bullets(&mut lines, 0, end, end, &clean_items(items));
    fs::create_dir_all(root).context("unable to create the folder")?;
    files::save(&path, lines.concat()).context("unable to save the memory")?;
    read_personal(root)
}

/// Section of the prompt with the personal memory, or `None` when it is empty.
pub fn personal_prompt(root: &Path) -> Option<String> {
    let items = read_personal(root).ok()?;
    if items.is_empty() {
        return None;
    }
    let list: Vec<String> = items.iter().map(|item| format!("- {item}")).collect();
    let text = format!("{PERSONAL_PROMPT_HEADER}\n{}", list.join("\n"));
    Some(text.chars().take(PERSONAL_PROMPT_MAX_CHARS).collect())
}

/// The folder comes from the project list, never from the caller.
fn memory_path(root: &Path, space: &Path) -> Result<std::path::PathBuf> {
    if !spaces::is_space(root, space) {
        bail!("this is not a project folder");
    }
    Ok(space.join(MEMORY_FILE))
}

fn read_text(path: &Path) -> Result<String> {
    // A command of a project could plant a link here to show a personal file as a memory.
    if path.is_symlink() {
        bail!("the memory is a link to another file");
    }
    match fs::read_to_string(path) {
        Ok(text) => Ok(text),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(String::new()),
        Err(err) => Err(err).context("unable to read the memory"),
    }
}

fn parse(text: &str) -> ProjectMemory {
    let lines = split_lines(text);
    let goal = find_heading(&lines, GOAL_HEADING)
        .map(|heading| {
            lines[heading + 1..section_end(&lines, heading)]
                .concat()
                .trim()
                .to_string()
        })
        .unwrap_or_default();
    let items = find_heading(&lines, MEMORY_HEADING)
        .map(|heading| {
            bullets(&lines[heading + 1..section_end(&lines, heading)])
                .into_iter()
                .map(|(_, text)| text)
                .collect()
        })
        .unwrap_or_default();
    let mut groups = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let title = line.trim_end();
        if heading_level(title) != 2 || title == GOAL_HEADING || title == MEMORY_HEADING {
            continue;
        }
        let body = &lines[index + 1..section_end(&lines, index)];
        let body_lines: Vec<String> = body
            .iter()
            .map(|line| line.trim())
            .filter(|line| !line.is_empty())
            .map(|line| {
                line.strip_prefix("- ")
                    .or_else(|| line.strip_prefix("* "))
                    .unwrap_or(line)
                    .to_string()
            })
            .collect();
        groups.push(Group {
            title: title.trim_start_matches('#').trim().to_string(),
            lines: body_lines,
        });
    }
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    ProjectMemory {
        goal,
        items,
        groups,
        version: format!("{:x}", hasher.finish()),
    }
}

/// Lines with their line ending, so that unchanged lines are written back identically.
fn split_lines(text: &str) -> Vec<String> {
    text.split_inclusive('\n').map(String::from).collect()
}

fn end_with_newline(lines: &mut [String]) {
    if let Some(last) = lines.last_mut().filter(|line| !line.ends_with('\n')) {
        last.push('\n');
    }
}

/// Number of leading `#` of a heading line, 0 for any other line.
fn heading_level(line: &str) -> usize {
    let level = line.len() - line.trim_start_matches('#').len();
    if level > 0 && line[level..].starts_with(' ') {
        level
    } else {
        0
    }
}

fn find_heading(lines: &[String], heading: &str) -> Option<usize> {
    lines.iter().position(|line| line.trim_end() == heading)
}

/// Index of the next heading after `heading`, or the end of the file.
fn section_end(lines: &[String], heading: usize) -> usize {
    (heading + 1..lines.len())
        .find(|&i| heading_level(&lines[i]) > 0)
        .unwrap_or(lines.len())
}

fn bullet(line: &str) -> Option<&str> {
    let text = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))?
        .trim();
    (!text.is_empty()).then_some(text)
}

fn bullets(lines: &[String]) -> Vec<(usize, String)> {
    lines
        .iter()
        .enumerate()
        .filter_map(|(i, line)| bullet(line).map(|text| (i, text.to_string())))
        .collect()
}

fn clean_items(items: &[String]) -> Vec<String> {
    items
        .iter()
        .map(|item| item.split_whitespace().collect::<Vec<_>>().join(" "))
        .map(|item| item.trim_start_matches(['#', ' ']).to_string())
        .filter(|item| !item.is_empty())
        .collect()
}

/// A line starting with `#` would become a heading and cut the file in two.
fn clean_goal(goal: &str) -> String {
    let lines: Vec<&str> = goal
        .lines()
        .map(|line| line.trim_end().trim_start_matches('#').trim_start())
        .collect();
    lines.join("\n").trim().to_string()
}

/// Replaces the bullets of `lines[from..to]` by `items`. A bullet that is still in the list keeps its line;
/// the others are inserted where they belong, or at `empty_at` when the range has no bullet.
fn rewrite_bullets(
    lines: &mut Vec<String>,
    from: usize,
    to: usize,
    empty_at: usize,
    items: &[String],
) {
    let old: Vec<(usize, String)> = bullets(&lines[from..to])
        .into_iter()
        .map(|(i, text)| (i + from, text))
        .collect();
    let mut dropped = vec![true; old.len()];
    let mut inserts: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    let mut next = 0;
    for item in items {
        let line = format!("- {item}\n");
        match old[next..].iter().position(|(_, text)| text == item) {
            Some(offset) => {
                dropped[next + offset] = false;
                next += offset + 1;
            }
            None => {
                let at = old
                    .get(next)
                    .map_or_else(|| old.last().map_or(empty_at, |(i, _)| i + 1), |(i, _)| *i);
                inserts.entry(at).or_default().push(line);
            }
        }
    }
    let removed: Vec<usize> = old
        .iter()
        .zip(&dropped)
        .filter(|(_, &gone)| gone)
        .map(|((i, _), _)| *i)
        .collect();
    let tail = inserts.remove(&lines.len());
    let mut out = Vec::with_capacity(lines.len() + items.len());
    for (i, line) in lines.drain(..).enumerate() {
        out.extend(inserts.remove(&i).into_iter().flatten());
        if !removed.contains(&i) {
            out.push(line);
        }
    }
    if let Some(tail) = tail {
        end_with_newline(&mut out);
        out.extend(tail);
    }
    *lines = out;
}

fn rewrite_goal(lines: &mut Vec<String>, goal: &str) {
    let block: Vec<String> = if goal.is_empty() {
        Vec::new()
    } else {
        goal.lines().map(|line| format!("{line}\n")).collect()
    };
    match find_heading(lines, GOAL_HEADING) {
        Some(heading) => {
            let end = section_end(lines, heading);
            if lines[heading + 1..end].concat().trim() == goal {
                return;
            }
            let mut body = Vec::new();
            if !block.is_empty() || end < lines.len() {
                body.push("\n".to_string());
            }
            if !block.is_empty() {
                body.extend(block);
                if end < lines.len() {
                    body.push("\n".to_string());
                }
            }
            lines.splice(heading + 1..end, body);
        }
        None if goal.is_empty() => {}
        None => {
            let at = find_heading(lines, MEMORY_HEADING).unwrap_or(lines.len());
            let mut section = vec![format!("{GOAL_HEADING}\n"), "\n".to_string()];
            section.extend(block);
            section.push("\n".to_string());
            if at == lines.len() {
                end_with_newline(lines);
                if !lines.is_empty() {
                    section.insert(0, "\n".to_string());
                }
            }
            lines.splice(at..at, section);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &str = "# Budget\n\n## Objectif\n\nSuivre les dépenses.\n\n## À retenir\n- Parle-moi en euros\n-   Pas de jargon  \nnote libre\n* Chaque lundi\n\n## Contacts\n- Marie : comptable\n";

    fn project(content: &str) -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let project = spaces::create(root.path(), "Budget", "", 1).unwrap();
        let file = project.path.join(MEMORY_FILE);
        fs::write(&file, content).unwrap();
        (root, project.path, file)
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| item.to_string()).collect()
    }

    #[test]
    fn the_goal_the_bullets_and_the_other_sections_are_read() {
        let (root, space, _) = project(FILE);
        let memory = read_space(root.path(), &space).unwrap();
        assert_eq!(memory.goal, "Suivre les dépenses.");
        assert_eq!(
            memory.items,
            ["Parle-moi en euros", "Pas de jargon", "Chaque lundi"]
        );
        assert_eq!(
            memory.groups,
            [Group {
                title: "Contacts".into(),
                lines: strings(&["Marie : comptable"])
            }]
        );
    }

    #[test]
    fn saving_changes_only_the_goal_and_the_bullets() {
        let (root, space, file) = project(FILE);
        let version = read_space(root.path(), &space).unwrap().version;
        let items = strings(&[
            "Parle-moi en euros",
            "Réponses courtes",
            "Chaque lundi",
            "Tutoie-moi",
        ]);
        let outcome =
            save_space(root.path(), &space, "Suivre le budget.", &items, &version).unwrap();
        assert!(outcome.saved);
        assert_eq!(outcome.memory.items, items);
        assert_eq!(
            fs::read_to_string(file).unwrap(),
            "# Budget\n\n## Objectif\n\nSuivre le budget.\n\n## À retenir\n- Parle-moi en euros\n- Réponses courtes\nnote libre\n* Chaque lundi\n- Tutoie-moi\n\n## Contacts\n- Marie : comptable\n"
        );
    }

    #[test]
    fn an_unchanged_save_leaves_the_file_identical() {
        let (root, space, file) = project(FILE);
        let memory = read_space(root.path(), &space).unwrap();
        assert!(
            save_space(
                root.path(),
                &space,
                &memory.goal,
                &memory.items,
                &memory.version
            )
            .unwrap()
            .saved
        );
        assert_eq!(fs::read_to_string(file).unwrap(), FILE);
    }

    #[test]
    fn a_missing_goal_or_list_is_created() {
        let (root, space, file) = project("# Budget\n");
        let version = read_space(root.path(), &space).unwrap().version;
        save_space(
            root.path(),
            &space,
            "Mon but",
            &strings(&["Un fait"]),
            &version,
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(file).unwrap(),
            "# Budget\n\n## Objectif\n\nMon but\n\n## À retenir\n- Un fait\n"
        );
    }

    #[test]
    fn a_save_is_refused_when_the_agent_wrote_meanwhile() {
        let (root, space, file) = project(FILE);
        let version = read_space(root.path(), &space).unwrap().version;
        fs::write(&file, format!("{FILE}## Autre\n- nouveau\n")).unwrap();
        let outcome = save_space(root.path(), &space, "Autre but", &[], &version).unwrap();
        assert!(!outcome.saved);
        assert_eq!(outcome.memory.groups.len(), 2);
        assert_eq!(
            fs::read_to_string(file).unwrap(),
            format!("{FILE}## Autre\n- nouveau\n")
        );
    }

    #[test]
    fn a_text_cannot_turn_into_a_heading() {
        let (root, space, _) = project(FILE);
        let version = read_space(root.path(), &space).unwrap().version;
        let outcome = save_space(
            root.path(),
            &space,
            "Un but\n## Piège",
            &strings(&["## Piège"]),
            &version,
        )
        .unwrap();
        assert_eq!(outcome.memory.groups.len(), 1);
        assert_eq!(outcome.memory.items, ["Piège"]);
    }

    #[test]
    fn the_personal_memory_is_kept_short_in_the_prompt() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(personal_prompt(root.path()), None);
        save_personal(root.path(), &strings(&["Je suis prof", "Réponses courtes"])).unwrap();
        let prompt = personal_prompt(root.path()).unwrap();
        assert!(prompt.ends_with("- Je suis prof\n- Réponses courtes"));
        save_personal(root.path(), &[format!("{}", "é".repeat(5000))]).unwrap();
        assert_eq!(
            personal_prompt(root.path()).unwrap().chars().count(),
            PERSONAL_PROMPT_MAX_CHARS
        );
    }

    #[test]
    fn deleting_a_personal_bullet_keeps_what_the_user_wrote_around_it() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join(PERSONAL_FILE), "# Moi\n\n- A\n- B\n").unwrap();
        assert_eq!(
            save_personal(root.path(), &strings(&["B", "C"])).unwrap(),
            ["B", "C"]
        );
        assert_eq!(
            fs::read_to_string(root.path().join(PERSONAL_FILE)).unwrap(),
            "# Moi\n\n- B\n- C\n"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_in_place_of_the_memory_shows_nothing() {
        let root = tempfile::tempdir().unwrap();
        let project = spaces::create(root.path(), "A", "", 1).unwrap();
        let outside = root.path().join("letter.txt");
        fs::write(&outside, "## À retenir\n- secret\n").unwrap();
        fs::remove_file(project.path.join(MEMORY_FILE)).unwrap();
        std::os::unix::fs::symlink(&outside, project.path.join(MEMORY_FILE)).unwrap();
        assert!(read_space(root.path(), &project.path).is_err());
        assert!(save_space(root.path(), &project.path, "", &[], "").is_err());
    }

    #[test]
    fn what_is_kept_outside_of_a_project_can_be_seen_and_corrected() {
        let root = tempfile::tempdir().unwrap();
        for space in [
            spaces::free_space(root.path()).unwrap(),
            spaces::companion_space(root.path()).unwrap(),
        ] {
            let memory = read_space(root.path(), &space).unwrap();
            let items = strings(&["Paul est mon collègue"]);
            assert!(
                save_space(root.path(), &space, "", &items, &memory.version)
                    .unwrap()
                    .saved
            );
            assert_eq!(read_space(root.path(), &space).unwrap().items, items);
        }
        assert!(read_space(root.path(), root.path()).is_err());
    }
}
