//! Runner of the automations: one background task starts what is due, one automation at a time.
//! The rules (schedule, catch-up, limits) are in `claakecode_taff::automations`.

use super::alone::{self, Alone};
use super::{companion, now_ms, root};
use crate::*;
use chrono::Local;
use claakecode_taff::automations::{self, Automation, Draft, Store};
use claakecode_taff::spaces;

const CHANGED_EVENT: &str = "taff-automations-changed";
const CHECK_EVERY: Duration = Duration::from_secs(30);
/// A run that is still going after this long is stopped. It is most likely waiting for an approval
/// that nobody gave: the answer stays "no".
const MAX_RUN: Duration = Duration::from_secs(30 * 60);

/// The runner is one task of this process, so two windows never start a run twice. The gate keeps one
/// run at a time, looks of Claaky included.
pub(super) static RUN_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn read_store() -> std::result::Result<Store, String> {
    Store::load(&root()?).map_err(error_to_string)
}

/// Changes the file and tells the windows.
fn edit_store<T>(
    app: &AppHandle,
    edit: impl FnOnce(&Path, &mut Store) -> Result<T>,
) -> std::result::Result<T, String> {
    let root = root()?;
    let value = automations::change(&root, |store| edit(&root, store)).map_err(error_to_string)?;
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
    let planned = automations::plan(&root()?, draft, now_ms(), &Local).map_err(error_to_string)?;
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(view(planned))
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
    edit_store(&app, |_, store| {
        store.remove(&id);
        Ok(())
    })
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
        store.finish(&automation.id, done, conversation, &Local)
    }) {
        tracing::warn!(error = %err, "automation result not saved");
    }
}

/// Runs the request in a new conversation of its space. Returns the conversation and whether Claaky answered.
/// An approval request is never answered here: the turn waits for the user, who finds it in the conversation.
async fn conduct(app: &AppHandle, automation: &Automation) -> (Option<String>, bool) {
    let with_claaky = companion::owns(&automation.space_path);
    // Claaky tells what was asked in its own conversation, and every reminder: the user can be anywhere.
    let told_by_claaky = with_claaky || automation.is_reminder();
    let title = format!("{} · {}", automation.title, Local::now().format("%d/%m/%Y"));
    let alone = Alone {
        space: &automation.space_path,
        title: &title,
        request: &automation.request,
        refuse_actions: false,
        told_by_claaky,
        at_most: MAX_RUN,
    };
    let (conversation, answer) = alone::ask(app, alone).await;
    let done = answer.is_some();
    if let Some(text) = to_tell(automation, answer).filter(|_| told_by_claaky) {
        let main = companion::tell(app, &automation.title, &text).await;
        // The answer is now in the conversation with Claaky: the one of this run is not needed.
        if let (Some(main), Some(own), true) = (main, &conversation, with_claaky && done) {
            companion::discard(app, own);
            return (Some(main), done);
        }
    }
    (conversation, done)
}

/// What Claaky says after a run. A reminder reaches the user even when the rest could not be done.
fn to_tell(automation: &Automation, answer: Option<String>) -> Option<String> {
    let text = answer.or_else(|| automation.is_reminder().then(|| companion::not_done(&automation.title)))?;
    let projects = root().ok().and_then(|root| spaces::list(&root).ok()).unwrap_or_default();
    // Away from its project, the user must know which one this is about.
    Some(match projects.iter().find(|project| project.path == automation.space_path) {
        Some(project) => format!("*{}*\n\n{text}", project.name),
        None => text,
    })
}

/// Checks every 30 seconds what is due. After a sleep or a closed app, an automation that is
/// late comes up once, at the next check.
pub(crate) fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tell_cut_short(&app).await;
        loop {
            while run_next_due(&app).await {}
            companion::write_waiting(&app).await;
            companion::look_if_due(&app).await;
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

/// The app closed during a run: a reminder whose time passed is still said.
async fn tell_cut_short(app: &AppHandle) {
    if !read_store().is_ok_and(|store| store.automations.iter().any(|automation| automation.running)) {
        return;
    }
    for reminder in edit_store(app, |_, store| Ok(store.cut_short(&Local))).unwrap_or_default() {
        if let Some(text) = to_tell(&reminder, None) {
            companion::tell(app, &reminder.title, &text).await;
        }
    }
}

/// Runs the automation that is due, if the gate is free. True when something was handled.
async fn run_next_due(app: &AppHandle) -> bool {
    let Ok(_gate) = RUN_GATE.try_lock() else {
        return false;
    };
    let Some(due) = read_store()
        .ok()
        .and_then(|store| store.due(now_ms(), &Local).cloned())
    else {
        return false;
    };
    match begin(app, &due.id, true) {
        Ok(Some(automation)) => finish(app, automation).await,
        // Today's limit is reached: a reminder is still said.
        Ok(None) if due.is_reminder() => {
            if let Some(text) = to_tell(&due, None) {
                companion::tell(app, &due.title, &text).await;
            }
        }
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(error = %err, "automation not started");
            return false;
        }
    }
    true
}
