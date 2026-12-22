//! Runner of Claaky, the assistant that follows the user. The rules (when to look, what to ask, when to stay silent)
//! are in `claakecode_taff::companion`.

use super::alone::{self, Alone};
use super::automations::RUN_GATE;
use super::{news, now_ms, root};
use crate::*;
use chrono::Local;
use claakecode_core::{ChatMessage, Part, Role};
use claakecode_taff::companion::{Companion, Look, Said, Settings};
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
    if unread() {
        change(&app, |companion| {
            companion.unread = false;
            Ok(())
        })?;
    }
    news::update(&app, false);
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
        told_by_claaky: true,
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

/// Claaky says something by itself in the long conversation. Returns the conversation.
pub(super) async fn tell(app: &AppHandle, label: &str, text: &str) -> Option<String> {
    let (workspace_id, id) = conversation(app).ok()?;
    let said = Said { label: label.to_string(), text: text.to_string() };
    change(app, |companion| {
        companion.to_write.push(said);
        Ok(())
    })
    .ok()?;
    if !write_waiting(app).await {
        alert(app, &workspace_id, &id);
    }
    Some(id)
}

fn alert(app: &AppHandle, workspace_id: &str, conversation: &str) {
    news::update(app, true);
    remote::notify_phones(app, workspace_id, conversation, "Claaky", "J'ai quelque chose à te dire.");
}

/// Writes what Claaky said in its conversation. Not during a turn, which saves the whole conversation when it ends:
/// the runner of the automations tries again. True when something was written.
pub(super) async fn write_waiting(app: &AppHandle) -> bool {
    let waits = |companion: Companion| !companion.to_write.is_empty();
    if !root().ok().and_then(|root| Companion::load(&root).ok()).is_some_and(waits) {
        return false;
    }
    let Ok((workspace_id, id)) = conversation(app) else {
        return false;
    };
    let state = app.state::<DesktopState>();
    // Held while writing, so that no turn starts in the meantime.
    let turns = state.active_turns.lock().await;
    if turns.contains_key(&id) {
        return false;
    }
    let written = change(app, |companion| {
        companion.write(|said| {
            let messages: Vec<ChatMessage> = said.iter().flat_map(messages_of).collect();
            state.store.append_conversation_messages(&workspace_id, &id, &messages)
        })
    });
    drop(turns);
    if let Err(err) = written {
        tracing::warn!("Claaky could not write in its conversation: {err}");
        return false;
    }
    alone::announce(app, &workspace_id);
    alert(app, &workspace_id, &id);
    true
}

/// Models expect a question before an answer; the screen hides this one.
fn messages_of(said: &Said) -> [ChatMessage; 2] {
    let question = ChatMessage {
        role: Role::User,
        parts: vec![Part::Text {
            text: format!("[{}, {}]", said.label, Local::now().format("%Y-%m-%d %H:%M")),
            meta: Some(json!({ "system_reminder": true })),
        }],
    };
    [question, ChatMessage::assistant_text(&said.text)]
}

/// Deletes the conversation of a look.
pub(super) fn discard(app: &AppHandle, id: &str) {
    let Ok(space) = space() else { return };
    let workspace_id = space.display().to_string();
    let _ = app.state::<DesktopState>().store.delete_conversation(&workspace_id, id);
    alone::announce(app, &workspace_id);
}

/// True while something Claaky said waits to be read.
pub(super) fn unread() -> bool {
    let waits = |companion: Companion| companion.unread || !companion.to_write.is_empty();
    root().ok().and_then(|root| Companion::load(&root).ok()).is_some_and(waits)
}

/// What Claaky says when a reminder could not be done.
pub(super) fn not_done(title: &str) -> String {
    let companion = root().ok().and_then(|root| Companion::load(&root).ok()).unwrap_or_default();
    companion.not_done(title)
}
