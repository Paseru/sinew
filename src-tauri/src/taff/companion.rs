//! Runner of Claaky, the assistant that follows the user. The rules (when to look, what to ask, when to stay silent)
//! are in `claakecode_taff::companion`.

use super::alone::{self, Alone};
use super::automations::RUN_GATE;
use super::{now_ms, root};
use crate::*;
use chrono::Local;
use claakecode_core::{ChatMessage, Part, Role};
use claakecode_taff::companion::{Companion, Look, Settings};
use claakecode_taff::spaces::{self, Kind};

const CHANGED_EVENT: &str = "taff-companion-changed";
const MAX_LOOK: Duration = Duration::from_secs(5 * 60);

static CHANGES: StdMutex<()> = StdMutex::new(());

fn space() -> std::result::Result<PathBuf, String> {
    let space = spaces::companion_space(&root()?).map_err(error_to_string)?;
    normalize_workspace_root(&space).map_err(error_to_string)
}

/// True for the folder of the conversation with Claaky.
pub(super) fn owns(workspace: &Path) -> bool {
    root().is_ok_and(|root| spaces::kind_of(&root, workspace) == Some(Kind::Companion))
}

fn change<T>(app: &AppHandle, edit: impl FnOnce(&mut Companion) -> Result<T>) -> std::result::Result<T, String> {
    let root = root()?;
    let value = {
        let _guard = CHANGES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut companion = Companion::load(&root).map_err(error_to_string)?;
        let value = edit(&mut companion).map_err(error_to_string)?;
        companion.save(&root).map_err(error_to_string)?;
        value
    };
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(value)
}

/// The conversation that never ends. A new one is made the first time, or when it was deleted.
fn conversation(app: &AppHandle) -> std::result::Result<(String, String), String> {
    let state = app.state::<DesktopState>();
    let workspace_id = space()?.display().to_string();
    let known = Companion::load(&root()?).map_err(error_to_string)?.conversation;
    let known = known.filter(|id| matches!(state.store.load_conversation(&workspace_id, id), Ok(Some(_))));
    if let Some(id) = known {
        return Ok((workspace_id, id));
    }
    let made = state
        .store
        .create_conversation(&workspace_id, &state.default_model, &state.system_prompt)
        .map_err(error_to_string)?;
    let _ = state.store.rename_conversation(&workspace_id, &made.id, "Claaky");
    change(app, |companion| {
        companion.conversation = Some(made.id.clone());
        Ok(())
    })?;
    Ok((workspace_id, made.id))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CompanionView {
    space_path: String,
    conversation: String,
    settings: Settings,
    unread: bool,
    last_look_ms: Option<u64>,
}

#[tauri::command]
pub(crate) async fn taff_companion(app: AppHandle) -> std::result::Result<CompanionView, String> {
    let (space_path, conversation) = conversation(&app)?;
    let companion = Companion::load(&root()?).map_err(error_to_string)?;
    Ok(CompanionView {
        space_path,
        conversation,
        settings: companion.settings,
        unread: companion.unread,
        last_look_ms: companion.last_look_ms,
    })
}

#[tauri::command]
pub(crate) async fn taff_companion_set(app: AppHandle, settings: Settings) -> std::result::Result<(), String> {
    change(&app, |companion| companion.set(settings, now_ms()))
}

/// The user opened the conversation.
#[tauri::command]
pub(crate) async fn taff_companion_seen(app: AppHandle) -> std::result::Result<(), String> {
    show_badge(&app, false);
    if Companion::load(&root()?).map_err(error_to_string)?.unread {
        change(&app, |companion| {
            companion.unread = false;
            Ok(())
        })?;
    }
    Ok(())
}

/// "Take stock now". False when Claaky is already busy.
#[tauri::command]
pub(crate) async fn taff_companion_look(app: AppHandle) -> std::result::Result<bool, String> {
    let Ok(gate) = RUN_GATE.try_lock() else {
        return Ok(false);
    };
    tauri::async_runtime::spawn(async move {
        let _gate = gate;
        look(&app, Look::Morning).await;
    });
    Ok(true)
}

/// Called every 30 seconds by the runner of the automations.
pub(super) async fn look_if_due(app: &AppHandle) {
    let Ok(_gate) = RUN_GATE.try_lock() else {
        return;
    };
    let due = root()
        .ok()
        .and_then(|root| Companion::load(&root).ok())
        .and_then(|companion| companion.due(now_ms(), &Local));
    if let Some(due) = due {
        look(app, due).await;
    }
}

async fn look(app: &AppHandle, kind: Look) {
    let request = root()
        .and_then(|root| Companion::load(&root).map_err(error_to_string))
        .map(|companion| companion.request(kind, now_ms(), &Local));
    let (Ok(space), Ok(request)) = (space(), request) else {
        return;
    };
    let alone = Alone {
        space: &space,
        title: "Claaky",
        request: &request,
        refuse_actions: true,
        at_most: MAX_LOOK,
    };
    let (own, answer) = alone::ask(app, alone).await;
    let news = change(app, |companion| Ok(companion.looked(kind, now_ms(), &Local, answer.as_deref())));
    if let Ok(Some(text)) = news {
        let label = if kind == Look::Morning { "Point du matin" } else { "Vérification" };
        tell(app, label, &text).await;
    }
    if let Some(own) = own {
        discard(app, &own);
    }
}

/// Adds something Claaky says by itself to the long conversation. Returns the conversation.
pub(super) async fn tell(app: &AppHandle, label: &str, text: &str) -> Option<String> {
    let state = app.state::<DesktopState>();
    let (workspace_id, id) = conversation(app).ok()?;
    // A turn that is running will save its own messages: wait for its end.
    while state.active_turns.lock().await.contains_key(&id) {
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    // Models expect a question before an answer; the screen hides this one.
    let question = ChatMessage {
        role: Role::User,
        parts: vec![Part::Text {
            text: format!("[{label}, {}]", Local::now().format("%Y-%m-%d %H:%M")),
            meta: Some(json!({ "system_reminder": true })),
        }],
    };
    let messages = [question, ChatMessage::assistant_text(text)];
    if let Err(err) = state.store.append_conversation_messages(&workspace_id, &id, &messages) {
        tracing::warn!("Claaky could not write in its conversation: {err:#}");
        return None;
    }
    let _ = change(app, |companion| {
        companion.unread = true;
        Ok(())
    });
    alone::announce(app, &workspace_id);
    show_badge(app, true);
    remote::notify_phones(app, &workspace_id, &id, "Claaky", "J'ai quelque chose à te dire.");
    Some(id)
}

/// Deletes the conversation of a look.
pub(super) fn discard(app: &AppHandle, id: &str) {
    let Ok(space) = space() else { return };
    let workspace_id = space.display().to_string();
    let _ = app.state::<DesktopState>().store.delete_conversation(&workspace_id, id);
    alone::announce(app, &workspace_id);
}

/// A dot on the icon of the app, and one bounce, unless the user is looking at the window.
fn show_badge(app: &AppHandle, news: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if news && window.is_focused().unwrap_or(false) {
        return;
    }
    let _ = window.set_badge_count(news.then_some(1));
    if news {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}
