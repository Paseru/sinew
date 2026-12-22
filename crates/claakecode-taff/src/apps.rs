//! Applications: everyday services reached through their official remote server.
//!
//! An application is connected once, then allowed everywhere or only in chosen spaces. The choice
//! lives in `<root>/.applications.json`. Claake Code does not read this file: only Taff spaces are
//! limited by it.
//!
//! ```text
//! { "apps": { "app-notion": { "everywhere": false, "spaces": ["free", "<project id>"] } } }
//! ```

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::spaces;

/// Id of the free conversations in an access list.
pub const FREE_SPACE: &str = "free";

const FILE: &str = ".applications.json";
const SERVER_PREFIX: &str = "app-";
const MAX_NAME_CHARS: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Category {
    Notes,
    Tasks,
    Calendar,
    Boards,
}

/// A service with an official remote server that signs in through the browser.
/// `source` is the vendor page where the address is documented.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub id: &'static str,
    pub name: &'static str,
    pub benefit_fr: &'static str,
    pub benefit_en: &'static str,
    pub category: Category,
    pub url: &'static str,
    #[serde(skip)]
    pub source: &'static str,
}

pub const CATALOGUE: &[App] = &[
    App {
        id: "notion",
        name: "Notion",
        benefit_fr: "Retrouve et complète tes pages et tes notes.",
        benefit_en: "Find and complete your pages and notes.",
        category: Category::Notes,
        url: "https://mcp.notion.com/mcp",
        source: "https://developers.notion.com/guides/mcp/get-started-with-mcp",
    },
    App {
        id: "airtable",
        name: "Airtable",
        benefit_fr: "Consulte et mets à jour tes tableaux et listes.",
        benefit_en: "Read and update your tables and lists.",
        category: Category::Notes,
        url: "https://mcp.airtable.com/mcp",
        source: "https://support.airtable.com/articles/9897799762-using-the-airtable-mcp-server",
    },
    App {
        id: "todoist",
        name: "Todoist",
        benefit_fr: "Ajoute et range tes tâches du jour.",
        benefit_en: "Add and sort your tasks for the day.",
        category: Category::Tasks,
        url: "https://ai.todoist.net/mcp",
        source: "https://github.com/todoist/todoist-mcp",
    },
    App {
        id: "monday",
        name: "monday.com",
        benefit_fr: "Suis l'avancement de tes projets d'équipe.",
        benefit_en: "Follow the progress of your team projects.",
        category: Category::Tasks,
        url: "https://mcp.monday.com/mcp",
        source: "https://github.com/mondaycom/mcp",
    },
    App {
        id: "calendly",
        name: "Calendly",
        benefit_fr: "Consulte tes rendez-vous et tes créneaux libres.",
        benefit_en: "Check your appointments and free slots.",
        category: Category::Calendar,
        url: "https://mcp.calendly.com",
        source: "https://developer.calendly.com/docs/mcp/calendly-mcp-server",
    },
    App {
        id: "miro",
        name: "Miro",
        benefit_fr: "Prépare et organise tes tableaux d'idées.",
        benefit_en: "Prepare and organise your idea boards.",
        category: Category::Boards,
        url: "https://mcp.miro.com/",
        source: "https://developers.miro.com/docs/connecting-to-miro-mcp",
    },
];

pub fn catalogue_app(id: &str) -> Option<&'static App> {
    CATALOGUE.iter().find(|app| app.id == id)
}

/// Id of the server that holds the sign-in of a catalogue application.
pub fn server_id(app: &App) -> String {
    format!("{SERVER_PREFIX}{}", app.id)
}

/// Id for an address added by hand.
pub fn custom_server_id() -> String {
    format!(
        "{SERVER_PREFIX}custom-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    )
}

/// Name and address typed by the user, checked and cleaned. Errors are codes the screen turns into sentences:
/// `name_invalid`, `address_invalid`.
pub fn check_custom(name: &str, url: &str) -> Result<(String, String)> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        bail!("name_invalid");
    }
    let url = url.trim();
    let host = url
        .strip_prefix("https://")
        .map(|rest| rest.split(['/', '?', '#']).next().unwrap_or(""))
        .unwrap_or("");
    if host.is_empty() || host.contains('@') || url.contains(char::is_whitespace) {
        bail!("address_invalid");
    }
    Ok((name.to_string(), url.to_string()))
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    #[serde(default)]
    pub everywhere: bool,
    /// Project ids, and `FREE_SPACE` for the free conversations.
    #[serde(default)]
    pub spaces: Vec<String>,
}

impl Access {
    fn allows(&self, space: &str) -> bool {
        self.everywhere || self.spaces.iter().any(|id| id == space)
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Registry {
    #[serde(default)]
    pub apps: BTreeMap<String, Access>,
}

pub fn load(root: &Path) -> Result<Registry> {
    match fs::read_to_string(root.join(FILE)) {
        Ok(text) => serde_json::from_str(&text).context("the applications file is damaged"),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(Registry::default()),
        Err(err) => Err(err).context("unable to read the applications file"),
    }
}

fn save(root: &Path, registry: &Registry) -> Result<()> {
    fs::create_dir_all(root).context("unable to create the Claake folder")?;
    let tmp = root.join(format!("{FILE}.tmp"));
    fs::write(&tmp, serde_json::to_vec_pretty(registry)?)
        .context("unable to save the applications")?;
    fs::rename(&tmp, root.join(FILE)).context("unable to save the applications")
}

/// Sets where an application is allowed. Unknown spaces are dropped; at least one must remain.
pub fn allow(root: &Path, server_id: &str, everywhere: bool, chosen: &[String]) -> Result<Access> {
    let known: HashSet<String> = spaces::list(root)?
        .into_iter()
        .map(|project| project.id)
        .chain([FREE_SPACE.to_string()])
        .collect();
    let mut spaces: Vec<String> = chosen
        .iter()
        .filter(|id| known.contains(*id))
        .cloned()
        .collect();
    spaces.sort();
    spaces.dedup();
    if !everywhere && spaces.is_empty() {
        bail!("no_space_chosen");
    }
    let access = Access {
        everywhere,
        spaces: if everywhere { Vec::new() } else { spaces },
    };
    let mut registry = load(root)?;
    registry.apps.insert(server_id.to_string(), access.clone());
    save(root, &registry)?;
    Ok(access)
}

pub fn forget(root: &Path, server_id: &str) -> Result<()> {
    let mut registry = load(root)?;
    if registry.apps.remove(server_id).is_some() {
        save(root, &registry)?;
    }
    Ok(())
}

/// Id of a Taff space, or `None` for a project that cannot be read.
fn space_id(root: &Path, workspace: &Path) -> Option<String> {
    let workspace = spaces::real_path(workspace);
    if spaces::is_free_space(root, &workspace) {
        return Some(FREE_SPACE.to_string());
    }
    spaces::list(root)
        .ok()?
        .into_iter()
        .find(|project| spaces::real_path(&project.path) == workspace)
        .map(|project| project.id)
}

/// Servers a conversation in `workspace` may use. `None` for Claake Code, which keeps all of them.
/// In a Taff space a server that is not in the registry, or not allowed there, is left out. A project
/// that cannot be identified gets none.
pub fn visible_servers(root: &Path, workspace: &Path) -> Option<HashSet<String>> {
    if !spaces::is_space(root, workspace) {
        return None;
    }
    let Some(space) = space_id(root, workspace) else {
        return Some(HashSet::new());
    };
    let registry = load(root).unwrap_or_default();
    Some(
        registry
            .apps
            .into_iter()
            .filter(|(_, access)| access.allows(&space))
            .map(|(id, _)| id)
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_ids_are_unique_and_urls_are_https() {
        let ids: HashSet<_> = CATALOGUE.iter().map(|app| app.id).collect();
        assert_eq!(ids.len(), CATALOGUE.len());
        for app in CATALOGUE {
            assert!(app.url.starts_with("https://"), "{}", app.id);
            assert!(app.source.starts_with("https://"), "{}", app.id);
            assert!(check_custom(app.name, app.url).is_ok(), "{}", app.id);
        }
    }

    #[test]
    fn custom_address_must_be_https() {
        assert!(check_custom("Mon outil", "https://example.com/mcp").is_ok());
        for bad in [
            "http://example.com",
            "example.com",
            "https://",
            "https://a b.com",
            "https://user@example.com",
        ] {
            assert!(check_custom("Mon outil", bad).is_err(), "{bad}");
        }
        assert!(check_custom("  ", "https://example.com").is_err());
    }

    #[test]
    fn access_follows_the_chosen_spaces() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let a = spaces::create(root, "Classe A", "", 1).unwrap();
        let b = spaces::create(root, "Classe B", "", 2).unwrap();
        let free = spaces::free_space(root).unwrap();

        allow(root, "app-notion", false, &[a.id.clone(), "unknown".into()]).unwrap();
        allow(root, "app-todoist", true, &[]).unwrap();
        allow(root, "app-airtable", false, &[FREE_SPACE.to_string()]).unwrap();

        let seen = |path: &Path| visible_servers(root, path).unwrap();
        assert_eq!(
            seen(&a.path),
            HashSet::from(["app-notion".to_string(), "app-todoist".to_string()])
        );
        assert_eq!(seen(&b.path), HashSet::from(["app-todoist".to_string()]));
        assert_eq!(
            seen(&free),
            HashSet::from(["app-todoist".to_string(), "app-airtable".to_string()])
        );

        // A project whose metadata is damaged gets nothing, not the access of the free conversations.
        std::fs::write(b.path.join(".claake.json"), "damaged").unwrap();
        assert_eq!(seen(&b.path), HashSet::new());

        assert!(allow(root, "app-miro", false, &["unknown".into()]).is_err());
        forget(root, "app-todoist").unwrap();
        assert!(!seen(&a.path).contains("app-todoist"));
    }

    #[test]
    fn a_server_missing_from_the_registry_gives_no_tool_in_taff_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let project = spaces::create(root, "Classe", "", 1).unwrap();
        // "notion" was added in Claake Code: it is not in the registry.
        assert!(!visible_servers(root, &project.path)
            .unwrap()
            .contains("notion"));
        let code_folder = tempfile::tempdir().unwrap();
        assert!(visible_servers(root, code_folder.path()).is_none());
    }
}
