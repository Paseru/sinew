use super::root;
use crate::*;
use claakecode_app::{
    delete_mcp_oauth, has_mcp_oauth_client, mcp_oauth_connected, save_mcp_oauth_client,
    McpOAuthClient,
};
use claakecode_taff::apps::{self, Access};
use claakecode_taff::spaces;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectedApp {
    id: String,
    name: String,
    access: Access,
    signed_in: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogueApp {
    #[serde(flatten)]
    app: &'static apps::App,
    server_id: String,
    connected: bool,
    /// Its sign-in only accepts known apps, and no key was given yet.
    needs_key: bool,
}

#[derive(Serialize)]
pub(crate) struct SpaceChoice {
    /// `free` for the free conversations.
    id: String,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppsView {
    connected: Vec<ConnectedApp>,
    catalogue: Vec<CatalogueApp>,
    spaces: Vec<SpaceChoice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConnectInput {
    /// Id of a catalogue application, or `None` for an address typed by the user.
    app_id: Option<String>,
    name: Option<String>,
    url: Option<String>,
}

#[tauri::command]
pub(crate) async fn taff_apps_list(
    state: State<'_, DesktopState>,
) -> std::result::Result<AppsView, String> {
    let root = root()?;
    let settings = state.store.load_mcp_settings().map_err(error_to_string)?;
    let registry = apps::load(&root).map_err(error_to_string)?;
    let connected: Vec<ConnectedApp> = registry
        .apps
        .iter()
        .filter_map(|(id, access)| {
            let server = settings.servers.iter().find(|server| &server.id == id)?;
            Some(ConnectedApp {
                id: id.clone(),
                name: server.name.clone(),
                access: access.clone(),
                signed_in: mcp_oauth_connected(&settings, id).unwrap_or(false),
            })
        })
        .collect();
    let catalogue = apps::CATALOGUE
        .iter()
        .map(|app| {
            let server_id = apps::server_id(app);
            let known = match app.sign_in_host {
                Some(host) => has_mcp_oauth_client(host).map_err(error_to_string)?,
                None => true,
            };
            Ok(CatalogueApp {
                app,
                connected: connected.iter().any(|item| item.id == server_id),
                server_id,
                needs_key: !known,
            })
        })
        .collect::<std::result::Result<_, String>>()?;
    let spaces = [apps::COMPANION_SPACE, apps::FREE_SPACE]
        .into_iter()
        .map(|id| SpaceChoice {
            id: id.into(),
            name: String::new(),
        })
    .chain(
        spaces::list(&root)
            .map_err(error_to_string)?
            .into_iter()
            .map(|project| SpaceChoice {
                id: project.id,
                name: project.name,
            }),
    )
    .collect();
    Ok(AppsView {
        connected,
        catalogue,
        spaces,
    })
}

/// Adds the server that the sign-in needs and returns its id. Nothing is allowed anywhere yet.
#[tauri::command]
pub(crate) async fn taff_apps_prepare(
    state: State<'_, DesktopState>,
    input: ConnectInput,
) -> std::result::Result<String, String> {
    let (id, name, url, scopes) = match input.app_id {
        Some(app_id) => {
            let app = apps::catalogue_app(&app_id).ok_or("unknown application")?;
            (
                apps::server_id(app),
                app.name.to_string(),
                app.url.to_string(),
                app.scopes,
            )
        }
        None => {
            let (name, url) = apps::check_custom(
                &input.name.unwrap_or_default(),
                &input.url.unwrap_or_default(),
            )
            .map_err(error_to_string)?;
            (apps::custom_server_id(), name, url, &[][..])
        }
    };
    let mut settings = state.store.load_mcp_settings().map_err(error_to_string)?;
    // Everything else (no command, no key) takes its default: the sign-in happens in the browser.
    let server = serde_json::from_value(json!({
        "id": id, "name": name, "url": url, "auth": { "scopes": scopes }
    }))
    .map_err(error_to_string)?;
    match settings
        .servers
        .iter_mut()
        .find(|existing| existing.id == id)
    {
        Some(existing) => *existing = server,
        None => settings.servers.push(server),
    }
    state
        .store
        .save_mcp_settings(&settings)
        .map_err(error_to_string)?;
    Ok(id)
}

/// Saves the key created on the Google site. All Google applications share it.
#[tauri::command]
pub(crate) async fn taff_apps_save_google_key(
    id: String,
    secret: String,
) -> std::result::Result<(), String> {
    let (client_id, secret) = apps::check_google_key(&id, &secret).map_err(error_to_string)?;
    let client = McpOAuthClient {
        client_id,
        client_secret: Some(secret),
    };
    save_mcp_oauth_client(claakecode_app::mcp::GOOGLE_SIGN_IN_HOST, client).map_err(error_to_string)
}

/// Sets where a signed-in application may be used.
#[tauri::command]
pub(crate) async fn taff_apps_allow(
    state: State<'_, DesktopState>,
    id: String,
    everywhere: bool,
    spaces: Vec<String>,
) -> std::result::Result<Access, String> {
    let settings = state.store.load_mcp_settings().map_err(error_to_string)?;
    if !settings
        .servers
        .iter()
        .any(|server| server.id == id && server.id.starts_with("app-"))
    {
        return Err("unknown application".into());
    }
    apps::allow(&root()?, &id, everywhere, &spaces).map_err(error_to_string)
}

/// Disconnects an application: sign-in, server and access are all removed.
#[tauri::command]
pub(crate) async fn taff_apps_remove(
    state: State<'_, DesktopState>,
    id: String,
) -> std::result::Result<(), String> {
    let mut settings = state.store.load_mcp_settings().map_err(error_to_string)?;
    if !id.starts_with("app-") {
        return Err("unknown application".into());
    }
    if let Some(attempt) = state
        .mcp_login
        .lock()
        .await
        .take_if(|attempt| attempt.server_id == id)
    {
        attempt.cancel.notify_one();
    }
    if settings.servers.iter().any(|server| server.id == id) {
        delete_mcp_oauth(&settings, &id).map_err(error_to_string)?;
        settings.servers.retain(|server| server.id != id);
        state
            .store
            .save_mcp_settings(&settings)
            .map_err(error_to_string)?;
    }
    apps::forget(&root()?, &id).map_err(error_to_string)
}

/// MCP settings for a conversation in `workspace`. In a Taff space only the applications
/// allowed there stay; Claake Code keeps every server.
pub(crate) fn mcp_settings_for(state: &DesktopState, workspace: &Path) -> Result<McpSettings> {
    let mut settings = state.store.load_mcp_settings()?;
    if let Some(visible) = root()
        .ok()
        .and_then(|root| apps::visible_servers(&root, workspace))
    {
        settings
            .servers
            .retain(|server| visible.contains(&server.id));
    }
    Ok(settings)
}
