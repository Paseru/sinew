//! Runner of the automations: one background task starts what is due, one automation at a time.
//! The rules (schedule, catch-up, limits) are in `claakecode_taff::automations`.

use super::root;
use crate::*;
use chrono::Local;
use claakecode_taff::automations::{Automation, Draft, Store};
use claakecode_taff::spaces;
use std::time::Instant;

const CHANGED_EVENT: &str = "taff-automations-changed";
const CHECK_EVERY: Duration = Duration::from_secs(30);
const POLL_EVERY: Duration = Duration::from_secs(2);
/// A run that is still going after this long is stopped. It is most likely waiting for an approval
/// that nobody gave: the answer stays "no".
const MAX_RUN: Duration = Duration::from_secs(30 * 60);

/// The runner is one task of this process, so two windows never start a run twice. Files are
/// changed one command at a time; the gate keeps one run at a time.
static FILE_LOCK: StdMutex<()> = StdMutex::new(());
static RUN_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn read_store() -> std::result::Result<Store, String> {
    Store::load(&root()?).map_err(error_to_string)
}

/// Loads the file, applies `change`, saves it, and tells the windows.
fn edit_store<T>(
    app: &AppHandle,
    change: impl FnOnce(&Path, &mut Store) -> Result<T>,
) -> std::result::Result<T, String> {
    let root = root()?;
    let _guard = FILE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut store = Store::load(&root).map_err(error_to_string)?;
    let value = change(&root, &mut store).map_err(error_to_string)?;
    store.save(&root).map_err(error_to_string)?;
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(value)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AutomationView {
    #[serde(flatten)]
    automation: Automation,
    next_run_ms: Option<u64>,
}

fn view(automation: Automation) -> AutomationView {
    AutomationView {
        next_run_ms: automation.next_run(&Local),
        automation,
    }
}

#[tauri::command]
pub(crate) async fn taff_automations() -> std::result::Result<Vec<AutomationView>, String> {
    Ok(read_store()?.automations.into_iter().map(view).collect())
}

#[tauri::command]
pub(crate) async fn taff_create_automation(
    app: AppHandle,
    draft: Draft,
) -> std::result::Result<AutomationView, String> {
    edit_store(&app, |root, store| {
        store.add(root, draft, now_ms()).cloned()
    })
    .map(view)
}

#[tauri::command]
pub(crate) async fn taff_update_automation(
    app: AppHandle,
    id: String,
    draft: Draft,
) -> std::result::Result<(), String> {
    edit_store(&app, |root, store| store.edit(root, &id, draft, now_ms()))
}

#[tauri::command]
pub(crate) async fn taff_delete_automation(
    app: AppHandle,
    id: String,
) -> std::result::Result<(), String> {
    edit_store(&app, |_, store| Ok(store.remove(&id)))
}

#[tauri::command]
pub(crate) async fn taff_enable_automation(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> std::result::Result<(), String> {
    edit_store(&app, |_, store| store.set_enabled(&id, enabled, now_ms()))
}

#[derive(Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RunNow {
    Started,
    /// Another automation is running.
    Busy,
    /// Today's limit is reached.
    Limit,
}

/// "Test now": the run goes on in the background, the page follows it through the changed event.
#[tauri::command]
pub(crate) async fn taff_run_automation(
    app: AppHandle,
    id: String,
) -> std::result::Result<RunNow, String> {
    let Ok(gate) = RUN_GATE.try_lock() else {
        return Ok(RunNow::Busy);
    };
    let Some(automation) = begin(&app, &id, false)? else {
        return Ok(RunNow::Limit);
    };
    tauri::async_runtime::spawn(async move {
        let _gate = gate;
        finish(&app, automation).await;
    });
    Ok(RunNow::Started)
}

/// Counts the run, or skips it when today's limit is reached. `None`: the limit is reached.
fn begin(
    app: &AppHandle,
    id: &str,
    scheduled: bool,
) -> std::result::Result<Option<Automation>, String> {
    let now = now_ms();
    edit_store(app, |_, store| {
        if store.limit_reached(now, &Local) {
            if scheduled {
                store.skip(id, now)?;
            }
            return Ok(None);
        }
        store.start(id, now, &Local)?;
        Ok(store.find(id).cloned())
    })
}

async fn finish(app: &AppHandle, automation: Automation) {
    let (conversation, done) = conduct(app, &automation).await;
    if let Err(err) = edit_store(app, |_, store| {
        store.finish(&automation.id, done, conversation)
    }) {
        tracing::warn!(error = %err, "automation result not saved");
    }
}

/// Runs the request in a new conversation of its space and waits for the end of the turn.
/// Returns the conversation and whether Claaky answered.
async fn conduct(app: &AppHandle, automation: &Automation) -> (Option<String>, bool) {
    let state = app.state::<DesktopState>();
    let Ok(root) = root() else {
        return (None, false);
    };
    if !spaces::is_space(&root, &automation.space_path) {
        return (None, false);
    }
    let Ok(workspace_root) = normalize_workspace_root(&automation.space_path) else {
        return (None, false);
    };
    let workspace_id = workspace_root.display().to_string();
    let Ok(conversation) =
        state
            .store
            .create_conversation(&workspace_id, &state.default_model, &state.system_prompt)
    else {
        return (None, false);
    };
    let id = conversation.id;
    let title = format!("{} · {}", automation.title, Local::now().format("%d/%m/%Y"));
    let _ = state.store.rename_conversation(&workspace_id, &id, &title);
    let _ = app.emit(
        remote::CONVERSATIONS_CHANGED_EVENT_NAME,
        json!({ "workspaceId": workspace_id }),
    );

    // The same path as `send_message` for the user. An approval request is never answered here:
    // the turn waits for the user, who finds it in the conversation.
    let sent = turns::send_message(
        app.clone(),
        app.state::<DesktopState>(),
        SendMessageInput {
            workspace_path: workspace_id.clone(),
            conversation_id: id.clone(),
            text: automation.request.clone(),
            attachments: Vec::new(),
            model: None,
            thinking: None,
            use_1m_context: None,
            mode: None,
            service_tier: None,
            plan_control: None,
            message_visibility: None,
            verify_command: None,
            rewrite_from_history_index: None,
            revert_workspace_changes: false,
            voice: false,
        },
    )
    .await;
    if sent.is_err() {
        return (Some(id), false);
    }

    let started = Instant::now();
    while state.active_turns.lock().await.contains_key(&id) {
        if started.elapsed() > MAX_RUN {
            let input = ConversationInput {
                workspace_path: workspace_id,
                conversation_id: id.clone(),
            };
            let _ = turns::cancel_turn(app.state::<DesktopState>(), input).await;
            return (Some(id), false);
        }
        tokio::time::sleep(POLL_EVERY).await;
    }
    let answered = matches!(
        state.store.load_conversation(&workspace_id, &id),
        Ok(Some(saved)) if saved.history.last().is_some_and(|message| message.role == Role::Assistant)
    );
    (Some(id), answered)
}

/// Checks every 30 seconds what is due. After a sleep or a closed app, an automation that is
/// late comes up once, at the next check.
pub(crate) fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            while run_next_due(&app).await {}
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

/// Runs the automation that is due, if the gate is free. True when something was handled.
async fn run_next_due(app: &AppHandle) -> bool {
    let Ok(_gate) = RUN_GATE.try_lock() else {
        return false;
    };
    let Some(id) = read_store()
        .ok()
        .and_then(|store| store.due(now_ms(), &Local).map(|due| due.id.clone()))
    else {
        return false;
    };
    match begin(app, &id, true) {
        Ok(Some(automation)) => finish(app, automation).await,
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(error = %err, "automation not started");
            return false;
        }
    }
    true
}
