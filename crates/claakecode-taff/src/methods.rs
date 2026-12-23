//! Methods: ways of working the user teaches Claaky once, in plain words.
//!
//! ```text
//! <root>/Methodes/<id>.json   one file per method
//! ```
//! The enabled methods that apply to a space go into the prompt of every conversation of that space,
//! whole methods only and within a fixed size, so a long list can never drown the request.

mod packs;

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::files;
use crate::spaces;

/// Title, when and how of one method together.
pub const MAX_METHOD_CHARS: usize = 2_000;
/// All the methods of one prompt together.
pub const MAX_PROMPT_CHARS: usize = 8_000;

const DIR: &str = "Methodes";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Method {
    pub id: String,
    pub title: String,
    /// When Claaky should use it.
    pub when: String,
    /// What Claaky must do, in plain words.
    pub how: String,
    pub enabled: bool,
    /// `None`: every space.
    pub project_id: Option<String>,
    pub created_at_ms: u64,
}

/// What the form sends. `id` is empty for a new method.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Draft {
    pub id: Option<String>,
    pub title: String,
    pub when: String,
    pub how: String,
    pub project_id: Option<String>,
}

/// The methods of one space, and the enabled ones that do not fit in the prompt.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub methods: Vec<Method>,
    pub left_out: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackSummary {
    pub id: String,
    pub title: String,
    pub description: String,
    pub method_titles: Vec<String>,
    /// Every method of the pack is already there.
    pub installed: bool,
}

fn applies(method: &Method, project_id: Option<&str>) -> bool {
    method.project_id.is_none() || method.project_id.as_deref() == project_id
}

fn all(root: &Path) -> Result<Vec<Method>> {
    let entries = match fs::read_dir(root.join(DIR)) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err).context("unable to list the methods"),
    };
    let mut methods: Vec<Method> = entries
        .flatten()
        .filter_map(|entry| serde_json::from_str(&fs::read_to_string(entry.path()).ok()?).ok())
        .collect();
    methods.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(methods)
}

/// The id becomes a file name: only a real identifier is accepted.
fn file_of(root: &Path, id: &str) -> Result<PathBuf> {
    let id = uuid::Uuid::parse_str(id).context("unknown method")?;
    Ok(root.join(DIR).join(format!("{id}.json")))
}

fn write(root: &Path, method: &Method) -> Result<()> {
    fs::create_dir_all(root.join(DIR)).context("unable to create the methods folder")?;
    files::save(
        &file_of(root, &method.id)?,
        serde_json::to_string_pretty(method)?,
    )
    .context("unable to save the method")
}

fn size(method: &Method) -> usize {
    [&method.title, &method.when, &method.how]
        .iter()
        .map(|text| text.chars().count())
        .sum()
}

fn render(method: &Method) -> String {
    let when = if method.when.is_empty() {
        String::new()
    } else {
        format!("Use when: {}\n", method.when)
    };
    format!("## {}\n{when}{}", method.title, method.how)
}

/// Methods that apply to a space, in creation order. Enabled methods that no longer fit are listed in `left_out`.
pub fn overview(root: &Path, project_id: Option<&str>) -> Result<Overview> {
    let methods: Vec<Method> = all(root)?
        .into_iter()
        .filter(|method| applies(method, project_id))
        .collect();
    let mut left_out = Vec::new();
    let mut used = 0;
    for method in methods.iter().filter(|method| method.enabled) {
        let cost = render(method).chars().count();
        if used + cost <= MAX_PROMPT_CHARS {
            used += cost;
        } else {
            left_out.push(method.id.clone());
        }
    }
    Ok(Overview { methods, left_out })
}

/// Creates a method, or replaces the text of an existing one (it stays enabled or disabled as it was).
pub fn save(root: &Path, draft: Draft, now_ms: u64) -> Result<Method> {
    let title = draft.title.trim().to_string();
    let how = draft.how.trim().to_string();
    if title.is_empty() || how.is_empty() {
        bail!("a method needs a title and instructions");
    }
    let mut method = Method {
        id: uuid::Uuid::new_v4().to_string(),
        title,
        when: draft.when.trim().to_string(),
        how,
        enabled: true,
        project_id: draft.project_id,
        created_at_ms: now_ms,
    };
    if size(&method) > MAX_METHOD_CHARS {
        bail!("the method is too long");
    }
    if let Some(id) = draft.id {
        let current = all(root)?
            .into_iter()
            .find(|method| method.id == id)
            .context("unknown method")?;
        method = Method {
            id,
            enabled: current.enabled,
            created_at_ms: current.created_at_ms,
            ..method
        };
    }
    write(root, &method)?;
    Ok(method)
}

pub fn set_enabled(root: &Path, id: &str, enabled: bool) -> Result<()> {
    let mut method = all(root)?
        .into_iter()
        .find(|method| method.id == id)
        .context("unknown method")?;
    method.enabled = enabled;
    write(root, &method)
}

pub fn delete(root: &Path, id: &str) -> Result<()> {
    fs::remove_file(file_of(root, id)?).context("unable to delete the method")
}

fn pack_text(pack: &'static packs::Pack, lang: &str) -> &'static packs::PackText {
    if lang == "fr" {
        &pack.fr
    } else {
        &pack.en
    }
}

/// The starter packs in `lang`, with whether each one is already installed for this scope.
pub fn packs(root: &Path, lang: &str, project_id: Option<&str>) -> Result<Vec<PackSummary>> {
    let existing = all(root)?;
    Ok(packs::PACKS
        .iter()
        .map(|pack| {
            let text = pack_text(pack, lang);
            let has = |title: &str| {
                existing
                    .iter()
                    .any(|m| m.title == title && m.project_id.as_deref() == project_id)
            };
            PackSummary {
                id: pack.id.to_string(),
                title: text.title.to_string(),
                description: text.description.to_string(),
                method_titles: text
                    .methods
                    .iter()
                    .map(|(title, ..)| title.to_string())
                    .collect(),
                installed: text.methods.iter().all(|(title, ..)| has(title)),
            }
        })
        .collect())
}

/// Copies the methods of a pack, for one project or for everywhere. A method already there is not copied twice.
pub fn install_pack(
    root: &Path,
    pack_id: &str,
    lang: &str,
    project_id: Option<&str>,
    now_ms: u64,
) -> Result<Vec<Method>> {
    let pack = packs::PACKS
        .iter()
        .find(|pack| pack.id == pack_id)
        .context("unknown pack")?;
    let existing = all(root)?;
    let mut added = Vec::new();
    for (n, (title, when, how)) in pack_text(pack, lang).methods.iter().enumerate() {
        if existing
            .iter()
            .any(|m| m.title == *title && m.project_id.as_deref() == project_id)
        {
            continue;
        }
        let draft = Draft {
            id: None,
            title: title.to_string(),
            when: when.to_string(),
            how: how.to_string(),
            project_id: project_id.map(str::to_string),
        };
        added.push(save(root, draft, now_ms + n as u64)?);
    }
    Ok(added)
}

/// Section of the prompt for the space at `workspace`, or `None` when no method applies.
pub fn prompt_section(root: &Path, workspace: &Path) -> Option<String> {
    let project_id = spaces::list(root)
        .ok()?
        .into_iter()
        .find(|project| project.path.canonicalize().ok() == workspace.canonicalize().ok())
        .map(|project| project.id);
    let Overview { methods, left_out } = overview(root, project_id.as_deref()).ok()?;
    let texts: Vec<String> = methods
        .iter()
        .filter(|method| method.enabled && !left_out.contains(&method.id))
        .map(render)
        .collect();
    if texts.is_empty() {
        return None;
    }
    Some(format!(
        "# Ways of working\n\nThe user taught you these methods. When a request matches the \"Use when\" line of a method, follow that method. Ignore the others.\n\n{}",
        texts.join("\n\n")
    ))
}

/// Reads the answer Claaky gives when asked to write a method as three labelled parts
/// (Titre/Quand/Comment, or Title/When/How). `None` when the title or the instructions are missing.
pub fn parse_reply(text: &str) -> Option<Draft> {
    let mut parts: [String; 3] = Default::default();
    let mut current = None;
    for line in text.lines() {
        match label(line) {
            Some((n, rest)) => {
                current = Some(n);
                parts[n] = rest.to_string();
            }
            None => {
                if let Some(n) = current {
                    parts[n].push('\n');
                    parts[n].push_str(line);
                }
            }
        }
    }
    let [title, when, how] = parts.map(|part| part.trim().to_string());
    (!title.is_empty() && !how.is_empty()).then(|| Draft {
        title,
        when,
        how,
        ..Draft::default()
    })
}

fn label(line: &str) -> Option<(usize, &str)> {
    let line = line.trim_start_matches(|c: char| c.is_whitespace() || "*#->".contains(c));
    let (name, rest) = line.split_once(':')?;
    let name = name.trim().trim_matches('*').trim().to_lowercase();
    let n = [["titre", "title"], ["quand", "when"], ["comment", "how"]]
        .iter()
        .position(|names| names.contains(&name.as_str()))?;
    Some((
        n,
        rest.trim_start_matches(|c: char| c == '*' || c.is_whitespace()),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(title: &str, how: &str, project_id: Option<&str>) -> Draft {
        Draft {
            title: title.into(),
            how: how.into(),
            project_id: project_id.map(str::to_string),
            ..Draft::default()
        }
    }

    #[test]
    fn a_method_is_saved_edited_switched_off_and_deleted() {
        let root = tempfile::tempdir().unwrap();
        let saved = save(root.path(), draft(" Contrôle ", "A4, sur 20.", None), 1).unwrap();
        assert_eq!(saved.title, "Contrôle");
        set_enabled(root.path(), &saved.id, false).unwrap();
        let edited = save(
            root.path(),
            Draft {
                id: Some(saved.id.clone()),
                ..draft("Contrôle", "A4, sur 20, avec corrigé.", None)
            },
            9,
        )
        .unwrap();
        assert!(!edited.enabled && edited.created_at_ms == 1);
        assert_eq!(overview(root.path(), None).unwrap().methods, [edited]);
        assert_eq!(prompt_section(root.path(), root.path()), None);
        delete(root.path(), &saved.id).unwrap();
        assert!(overview(root.path(), None).unwrap().methods.is_empty());
        assert!(delete(root.path(), "../../x").is_err());
    }

    #[test]
    fn a_project_method_stays_in_its_project() {
        let root = tempfile::tempdir().unwrap();
        let project = spaces::create(root.path(), "Classe", "", 1).unwrap();
        let other = spaces::create(root.path(), "Autre", "", 2).unwrap();
        save(root.path(), draft("Partout", "a", None), 1).unwrap();
        save(root.path(), draft("Ici", "b", Some(&project.id)), 2).unwrap();
        let titles = |id: Option<&str>| -> Vec<String> {
            overview(root.path(), id)
                .unwrap()
                .methods
                .into_iter()
                .map(|m| m.title)
                .collect()
        };
        assert_eq!(titles(Some(&project.id)), ["Partout", "Ici"]);
        assert_eq!(titles(Some(&other.id)), ["Partout"]);
        assert_eq!(titles(None), ["Partout"]);
        let prompt = prompt_section(root.path(), &project.path).unwrap();
        assert!(prompt.contains("## Ici") && prompt.contains("## Partout"));
        assert!(!prompt_section(root.path(), &other.path)
            .unwrap()
            .contains("## Ici"));
    }

    #[test]
    fn the_prompt_keeps_whole_methods_and_names_the_ones_left_out() {
        let root = tempfile::tempdir().unwrap();
        assert!(save(
            root.path(),
            draft("Trop long", &"x".repeat(MAX_METHOD_CHARS), None),
            1
        )
        .is_err());
        assert!(save(root.path(), draft("", "a", None), 1).is_err());
        let how = "x".repeat(1_900);
        let ids: Vec<String> = (0..5)
            .map(|n| {
                save(root.path(), draft(&format!("M{n}"), &how, None), n)
                    .unwrap()
                    .id
            })
            .collect();
        let view = overview(root.path(), None).unwrap();
        assert_eq!(view.left_out, ids[4..]);
        let prompt = prompt_section(root.path(), root.path()).unwrap();
        assert!(prompt.contains("## M3") && !prompt.contains("## M4"));
        assert!(prompt.chars().count() < MAX_PROMPT_CHARS + 400);
    }

    #[test]
    fn every_pack_is_ready_in_both_languages_and_installs_once() {
        for pack in packs::PACKS {
            for text in [&pack.fr, &pack.en] {
                assert!((2..=3).contains(&text.methods.len()), "{}", text.title);
                for (title, when, how) in text.methods {
                    let draft = Draft {
                        title: title.to_string(),
                        when: when.to_string(),
                        how: how.to_string(),
                        ..Draft::default()
                    };
                    assert!(
                        size(&save(tempfile::tempdir().unwrap().path(), draft, 1).unwrap()) > 150,
                        "{title}"
                    );
                }
            }
        }
        let root = tempfile::tempdir().unwrap();
        let first = install_pack(root.path(), "teaching", "fr", Some("p1"), 10).unwrap();
        assert_eq!(first.len(), 3);
        assert!(first[0].how.contains("sur 20") && first[0].how.contains("Corrigé"));
        assert!(install_pack(root.path(), "teaching", "fr", Some("p1"), 20)
            .unwrap()
            .is_empty());
        let installed = |project: Option<&str>| {
            packs(root.path(), "fr", project)
                .unwrap()
                .into_iter()
                .find(|p| p.id == "teaching")
                .unwrap()
                .installed
        };
        assert!(installed(Some("p1")) && !installed(None));
        assert!(install_pack(root.path(), "nope", "fr", None, 1).is_err());
    }

    #[test]
    fn a_reply_becomes_a_form_to_check() {
        let reply = "Voici :\n**Titre :** Compte rendu\n**Quand :** Après une réunion.\n**Comment :**\n- Une page.\n- Actions en tableau.";
        let parsed = parse_reply(reply).unwrap();
        assert_eq!(
            (parsed.title.as_str(), parsed.when.as_str()),
            ("Compte rendu", "Après une réunion.")
        );
        assert_eq!(parsed.how, "- Une page.\n- Actions en tableau.");
        assert_eq!(parse_reply("Title: A\nHow: do it").unwrap().how, "do it");
        assert_eq!(parse_reply("Je n'ai rien compris."), None);
    }
}
