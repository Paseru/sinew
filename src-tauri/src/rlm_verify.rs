//! The project's verify command after an RLM turn that changed files in its worktree. The result is
//! shown in the chat and a passing turn is graded; nothing goes back to the model, the user decides.
//! The check runs in a task of its own that holds neither the daemon nor `state.rlm`; a stop or a
//! new message aborts it, which kills the command.
use crate::*;
use claakecode_app::model_turns::ModelTurn;
use claakecode_app::turn_grade::{
    changed_lines_since, command_to_verify, fill_cost, run_verify, worktree_tree, CostParts, VerifyState,
};

/// conversation id -> its running verification.
pub(super) type Verifications = Arc<std::sync::Mutex<HashMap<String, tokio::task::JoinHandle<()>>>>;

/// The worktree as it was when a turn started, and the command to check it with.
pub(super) struct TurnBaseline {
    worktree: PathBuf,
    tree: String,
    command: String,
}

/// `None` when the project has no verify command: nothing is measured or run.
pub(super) async fn baseline_for_turn(state: DesktopState, workspace_id: String, conversation_id: String) -> Option<TurnBaseline> {
    let command = state.store.verify_command_for(&workspace_id)?;
    let worktree = PathBuf::from(state.store.rlm_binding(&conversation_id).ok()??.worktree_path);
    let root = worktree.clone();
    let tree = tokio::task::spawn_blocking(move || worktree_tree(&root)).await.ok()??;
    Some(TurnBaseline { worktree, tree, command })
}

fn verification_event(state: VerifyState, command: &str, output: String) -> AgentEvent {
    AgentEvent::TurnVerification { state, command: command.to_string(), output }
}

/// Aborts the verification of a conversation; tells the chat when one was still running.
pub(super) fn cancel(app: &AppHandle, verifications: &Verifications, workspace_id: &str, conversation_id: &str) {
    let handle = verifications.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(conversation_id);
    if let Some(handle) = handle.filter(|handle| !handle.is_finished()) {
        handle.abort();
        let _ = emit_agent_event(app, workspace_id, conversation_id, &verification_event(VerifyState::Cancelled, "", String::new()));
    }
}

/// Starts the check of a turn that ended normally: `id` and `record` are the turn as stored.
pub(super) fn start(
    app: &AppHandle, state: &DesktopState, verifications: &Verifications, workspace_id: &str, conversation_id: &str,
    baseline: tokio::task::JoinHandle<Option<TurnBaseline>>, id: i64, record: ModelTurn,
) {
    let (app, state) = (app.clone(), state.clone());
    let (workspace, conversation) = (workspace_id.to_string(), conversation_id.to_string());
    let finished = verifications.clone();
    let key = conversation.clone();
    let task = tokio::spawn(async move {
        verify_turn(&app, &state, &workspace, &conversation, baseline, id, record).await;
        finished.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&conversation);
    });
    verifications.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(key, task);
}

async fn verify_turn(
    app: &AppHandle, state: &DesktopState, workspace_id: &str, conversation_id: &str,
    baseline: tokio::task::JoinHandle<Option<TurnBaseline>>, id: i64, mut record: ModelTurn,
) {
    let Some(baseline) = baseline.await.ok().flatten() else { return };
    let (root, before) = (baseline.worktree.clone(), baseline.tree.clone());
    let lines = tokio::task::spawn_blocking(move || changed_lines_since(&root, &before)).await.unwrap_or(0);
    let Some(command) = command_to_verify(Some(&baseline.command), lines > 0, true) else { return };
    let emit = |event: AgentEvent| { let _ = emit_agent_event(app, workspace_id, conversation_id, &event); };
    emit(verification_event(VerifyState::Running, command, String::new()));
    if let Err(output) = run_verify(command, &baseline.worktree).await {
        return emit(verification_event(VerifyState::Failed, command, output));
    }
    emit(verification_event(VerifyState::Passed, command, String::new()));
    record.verified = true;
    let Some(parts) = fill_cost(&mut record, Some(lines), CostParts::default()) else { return };
    match state.store.grade_model_turn(id, &mut record, parts) {
        Ok(Some(grade)) => emit(grade.event()),
        Ok(None) => {}
        Err(error) => tracing::warn!("turn grade not saved: {error}"),
    }
}
