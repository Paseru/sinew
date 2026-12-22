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

use crate::spaces::{self, Kind};

/// Id of the free conversations in an access list.
pub const FREE_SPACE: &str = "free";
/// Id of the conversation with Claaky in an access list.
pub const COMPANION_SPACE: &str = "claaky";

const FILE: &str = ".applications.json";
const SERVER_PREFIX: &str = "app-";
const MAX_NAME_CHARS: usize = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Category {
    Google,
    Notes,
    Tasks,
    Calendar,
    Create,
    Forms,
    Meetings,
    Business,
    Research,
    Everything,
}

const GOOGLE: &str = "accounts.google.com";

/// A service with an official remote server that signs in through the browser.
/// `source` is the vendor page about that server.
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
    /// Host that only signs in apps it already knows. `None` when the app introduces itself.
    #[serde(skip)]
    pub sign_in_host: Option<&'static str>,
    /// Rights asked at sign-in; empty lets the server choose.
    #[serde(skip)]
    pub scopes: &'static [&'static str],
}

const fn app(
    id: &'static str,
    name: &'static str,
    benefit_fr: &'static str,
    benefit_en: &'static str,
    category: Category,
    url: &'static str,
    source: &'static str,
) -> App {
    App {
        id,
        name,
        benefit_fr,
        benefit_en,
        category,
        url,
        source,
        sign_in_host: None,
        scopes: &[],
    }
}

/// Every address below accepted this app at sign-in on 2026-12-22, except the Google ones, which need a key.
pub const CATALOGUE: &[App] = &[
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/gmail.readonly",
            "https://www.googleapis.com/auth/gmail.compose",
            "https://www.googleapis.com/auth/gmail.modify",
        ],
        ..app("gmail", "Gmail", "Retrouve tes e-mails, prépare et envoie des réponses.", "Find your emails, prepare and send replies.", Category::Google, "https://gmailmcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server")
    },
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
            "https://www.googleapis.com/auth/calendar.events",
            "https://www.googleapis.com/auth/calendar.events.freebusy",
            "https://www.googleapis.com/auth/calendar.events.readonly",
        ],
        ..app("google-calendar", "Google Agenda", "Consulte ton agenda et ajoute des rendez-vous.", "Check your calendar and add events.", Category::Google, "https://calendarmcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server")
    },
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
        ],
        ..app("google-drive", "Google Drive", "Retrouve et lis tes fichiers.", "Find and read your files.", Category::Google, "https://drivemcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/drive/api/guides/configure-mcp-server")
    },
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/documents",
            "https://www.googleapis.com/auth/documents.readonly",
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
        ],
        ..app("google-docs", "Google Docs", "Lis et complète tes documents.", "Read and complete your documents.", Category::Google, "https://docsmcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/docs/api/guides/configure-mcp-server")
    },
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/spreadsheets",
            "https://www.googleapis.com/auth/spreadsheets.readonly",
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
        ],
        ..app("google-sheets", "Google Sheets", "Lis et remplis tes tableaux.", "Read and fill in your spreadsheets.", Category::Google, "https://sheetsmcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/sheets/api/guides/configure-mcp-server")
    },
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/presentations",
            "https://www.googleapis.com/auth/presentations.readonly",
            "https://www.googleapis.com/auth/drive.readonly",
            "https://www.googleapis.com/auth/drive.file",
        ],
        ..app("google-slides", "Google Slides", "Lis et prépare tes présentations.", "Read and prepare your presentations.", Category::Google, "https://slidesmcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/slides/api/guides/configure-mcp-server")
    },
    App {
        sign_in_host: Some(GOOGLE),
        scopes: &[
            "https://www.googleapis.com/auth/tasks",
            "https://www.googleapis.com/auth/tasks.readonly",
        ],
        ..app("google-tasks", "Google Tasks", "Ajoute et range tes tâches.", "Add and sort your tasks.", Category::Google, "https://tasksmcp.googleapis.com/mcp/v1", "https://developers.google.com/workspace/tasks/guides/configure-mcp-server")
    },
    app("notion", "Notion", "Retrouve et complète tes pages et tes notes.", "Find and complete your pages and notes.", Category::Notes, "https://mcp.notion.com/mcp", "https://developers.notion.com/guides/mcp/get-started-with-mcp"),
    app("evernote", "Evernote", "Retrouve et crée tes notes.", "Find and create your notes.", Category::Notes, "https://mcp.evernote.com/mcp", "https://dev.evernote.com/mcp"),
    app("airtable", "Airtable", "Consulte et mets à jour tes tableaux et listes.", "Read and update your tables and lists.", Category::Notes, "https://mcp.airtable.com/mcp", "https://support.airtable.com/articles/9897799762-using-the-airtable-mcp-server"),
    app("craft", "Craft", "Retrouve et écris tes documents.", "Find and write your documents.", Category::Notes, "https://mcp.craft.do/my/mcp", "https://support.craft.do/en/integrate/mcp/setup-guides"),
    app("todoist", "Todoist", "Ajoute et range tes tâches du jour.", "Add and sort your tasks for the day.", Category::Tasks, "https://ai.todoist.net/mcp", "https://github.com/todoist/todoist-mcp"),
    app("ticktick", "TickTick", "Ajoute tes tâches et suis tes habitudes.", "Add your tasks and follow your habits.", Category::Tasks, "https://mcp.ticktick.com", "https://help.ticktick.com/articles/7438129581631995904"),
    app("anydo", "Any.do", "Ajoute et organise tes tâches et tes listes.", "Add and organise your tasks and lists.", Category::Tasks, "https://mcp.any.do/mcp", "https://www.any.do/developers"),
    app("monday", "monday.com", "Suis l'avancement de tes projets d'équipe.", "Follow the progress of your team projects.", Category::Tasks, "https://mcp.monday.com/mcp", "https://github.com/mondaycom/mcp"),
    app("clickup", "ClickUp", "Suis les tâches et les documents de ton équipe.", "Follow your team's tasks and documents.", Category::Tasks, "https://mcp.clickup.com/mcp", "https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server"),
    app("atlassian", "Jira et Confluence", "Suis les demandes et les pages de ton équipe.", "Follow your team's requests and pages.", Category::Tasks, "https://mcp.atlassian.com/v2/mcp", "https://support.atlassian.com/atlassian-ai-gateway/docs/how-to-upgrade-from-atlassian-mcp-v1-to-atlassian-mcp-v2/"),
    app("linear", "Linear", "Suis les sujets en cours de ton équipe.", "Follow your team's current topics.", Category::Tasks, "https://mcp.linear.app/mcp", "https://linear.app/docs/mcp"),
    app("calendly", "Calendly", "Consulte tes rendez-vous et tes créneaux libres.", "Check your appointments and free slots.", Category::Calendar, "https://mcp.calendly.com", "https://developer.calendly.com/docs/mcp/calendly-mcp-server"),
    app("canva", "Canva", "Crée et retrouve tes visuels et présentations.", "Create and find your designs and presentations.", Category::Create, "https://mcp.canva.com/mcp", "https://www.canva.dev/docs/connect/canva-mcp-server-setup/"),
    app("genially", "Genially", "Crée des contenus interactifs pour tes cours.", "Create interactive content for your lessons.", Category::Create, "https://mcp.genially.com/mcp", "https://developers.genially.com/"),
    app("padlet", "Padlet", "Crée et remplis des murs collaboratifs.", "Create and fill collaborative boards.", Category::Create, "https://mcp.padlet.com/mcp", "https://padlet.help/l/en/article/pofbiabhv1-mcp-server"),
    app("miro", "Miro", "Prépare et organise tes tableaux d'idées.", "Prepare and organise your idea boards.", Category::Create, "https://mcp.miro.com/", "https://developers.miro.com/docs/connecting-to-miro-mcp"),
    app("lucid", "Lucid", "Crée et lis tes schémas.", "Create and read your diagrams.", Category::Create, "https://mcp.lucid.app/mcp", "https://help.lucid.co/hc/en-us/articles/42578801807508-Integrate-Lucid-with-AI-tools-using-the-Lucid-MCP-server"),
    app("wix", "Wix", "Gère et modifie ton site.", "Manage and edit your website.", Category::Create, "https://mcp.wix.com/mcp", "https://www.wix.com/studio/developers/mcp-server"),
    app("wordpress", "WordPress.com", "Rédige et gère les articles de ton site.", "Write and manage the posts of your site.", Category::Create, "https://public-api.wordpress.com/wpcom/v2/mcp/v1", "https://developer.wordpress.com/docs/mcp/"),
    app("vimeo", "Vimeo", "Retrouve et organise tes vidéos.", "Find and organise your videos.", Category::Create, "https://mcp.vimeo.com/mcp", "https://help.vimeo.com/hc/en-us/articles/49442010684689-How-to-connect-your-Vimeo-account-to-Claude-MCP-Server"),
    app("typeform", "Typeform", "Crée des formulaires et lis les réponses.", "Create forms and read the answers.", Category::Forms, "https://api.typeform.com/mcp", "https://www.typeform.com/developers/mcp/"),
    app("jotform", "Jotform", "Crée des formulaires et suis les réponses.", "Create forms and follow the answers.", Category::Forms, "https://mcp.jotform.com/mcp", "https://github.com/jotform/mcp-server"),
    app("tally", "Tally", "Crée des formulaires simples et lis les réponses.", "Create simple forms and read the answers.", Category::Forms, "https://api.tally.so/mcp", "https://developers.tally.so/api-reference/mcp"),
    app("granola", "Granola", "Retrouve tes notes de réunion.", "Find your meeting notes.", Category::Meetings, "https://mcp.granola.ai/mcp", "https://docs.granola.ai/help-center/sharing/integrations/mcp"),
    app("fireflies", "Fireflies", "Cherche dans les comptes rendus de tes réunions.", "Search the reports of your meetings.", Category::Meetings, "https://api.fireflies.ai/mcp", "https://docs.fireflies.ai/getting-started/mcp-configuration"),
    app("otter", "Otter.ai", "Retrouve ce qui s'est dit dans tes réunions.", "Find what was said in your meetings.", Category::Meetings, "https://mcp.otter.ai/mcp", "https://help.otter.ai/hc/en-us/articles/35287607569687-Otter-MCP-Server"),
    app("pennylane", "Pennylane", "Suis tes factures et ta comptabilité.", "Follow your invoices and accounts.", Category::Business, "https://mcp.pennylane.com/mcp", "https://help.pennylane.com/fr/articles/757740-demarrer-avec-le-serveur-mcp-pennylane"),
    app("qonto", "Qonto", "Consulte ton compte professionnel et tes factures.", "Check your business account and invoices.", Category::Business, "https://mcp.qonto.com/mcp", "https://docs.qonto.com/mcp/overview"),
    app("brevo", "Brevo", "Prépare tes campagnes et gère tes contacts.", "Prepare your campaigns and manage your contacts.", Category::Business, "https://mcp.brevo.com/v1/brevo/mcp", "https://www.brevo.com/ai/mcp-server/"),
    app("mailchimp", "Mailchimp", "Prépare et suis tes campagnes d'e-mails.", "Prepare and follow your email campaigns.", Category::Business, "https://mcp.mailchimp.com/mcp", "https://mailchimp.com/developer/mcp/guides/connect"),
    app("consensus", "Consensus", "Cherche des réponses dans les études scientifiques.", "Look for answers in scientific studies.", Category::Research, "https://mcp.consensus.app/mcp", "https://docs.consensus.app/consensus-mcp"),
    app("alphaxiv", "alphaXiv", "Cherche et lis les articles de recherche en IA.", "Search and read AI research papers.", Category::Research, "https://api.alphaxiv.org/mcp/v1", "https://www.alphaxiv.org/docs/mcp"),
    app("scite", "Scite", "Vérifie si les études suivantes confirment un résultat.", "Check whether later studies support a result.", Category::Research, "https://api.scite.ai/mcp", "https://docs.scite.ai/mcp/overview"),
    app("huggingface", "Hugging Face", "Explore les modèles, les données et les articles d'IA.", "Explore AI models, data and papers.", Category::Research, "https://huggingface.co/mcp", "https://huggingface.co/docs/hub/agents-mcp"),
    app("zapier", "Zapier", "Relie Gmail, Outlook, Teams et des milliers d'autres applications.", "Link Gmail, Outlook, Teams and thousands of other apps.", Category::Everything, "https://mcp.zapier.com/api/v1/connect", "https://zapier.com/mcp"),
    app("make", "Make", "Lance les scénarios qui relient tes applications.", "Run the scenarios that link your apps.", Category::Everything, "https://mcp.make.com/v2", "https://developers.make.com/mcp-server"),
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

/// The two codes Google shows once a key is created, checked and cleaned. Error code: `key_invalid`.
pub fn check_google_key(id: &str, secret: &str) -> Result<(String, String)> {
    let (id, secret) = (id.trim(), secret.trim());
    if !id.ends_with(".apps.googleusercontent.com")
        || secret.is_empty()
        || secret.contains(char::is_whitespace)
    {
        bail!("key_invalid");
    }
    Ok((id.to_string(), secret.to_string()))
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
        .chain([FREE_SPACE.to_string(), COMPANION_SPACE.to_string()])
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
    if spaces::kind_of(root, &workspace) == Some(Kind::Companion) {
        return Some(COMPANION_SPACE.to_string());
    }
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
    fn a_google_key_has_two_well_formed_codes() {
        let id = "123-abc.apps.googleusercontent.com";
        assert_eq!(
            check_google_key(&format!(" {id}\n"), "GOCSPX-x ").unwrap(),
            (id.to_string(), "GOCSPX-x".to_string())
        );
        for (id, secret) in [(id, ""), (id, "a b"), ("GOCSPX-x", id)] {
            assert!(check_google_key(id, secret).is_err(), "{id} / {secret}");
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
