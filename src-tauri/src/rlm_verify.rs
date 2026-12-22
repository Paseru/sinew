//! The project's verify command after an RLM turn that changed files in its worktree. The result is
//! shown in the chat and a passing turn is graded; nothing goes back to the model, the user decides.
//! The check runs in a task of its own that holds neither the daemon nor `state.rlm`; a stop or a
//! new message aborts it, which kills the command.
use crate::*;
use claakecode_app::model_turns::ModelTurn;
use claakecode_app::token_tally::{descendants_usage, UsageTally};
use claakecode_app::turn_grade::{
    changed_lines_since, command_to_verify, fill_cost, run_verify, worktree_tree, CostParts, VerifyState,
};

/// conversation id -> its running verification.
pub(super) type Verifications = Arc<std::sync::Mutex<HashMap<String, tokio::task::JoinHandle<()>>>>;

/// Tokens of a chat's sub-agents, charged to the turn that ends once they are done. Without them,
/// a turn that delegates everything would look cheap.
#[derive(Clone)]
pub(super) struct SubAgentCost {
    socket: PathBuf,
    session: String,
    /// Reading up to which earlier turns were charged; `None` until the first reading.
    charged: Arc<Mutex<Option<UsageTally>>>,
}

impl SubAgentCost {
    pub(super) fn new(socket: &Path, session: &str) -> Self {
        Self { socket: socket.to_path_buf(), session: session.to_string(), charged: Arc::default() }
    }

    /// Leaves everything used so far out of the next turns.
    pub(super) async fn skip_past(self) {
        let total = descendants_usage(&self.socket, &self.session).await;
        *self.charged.lock().await = Some(total);
    }

    /// Cost since the last charged turn; `None` when a sub-agent could not be measured.
    async fn charge(&self) -> Option<CostParts> {
        let total = descendants_usage(&self.socket, &self.session).await;
        let earlier = self.charged.lock().await.replace(total).unwrap_or_default();
        new_cost(&total, &earlier)
    }
}

fn new_cost(total: &UsageTally, earlier: &UsageTally) -> Option<CostParts> {
    let new = total.since(earlier);
    (new.unmeasured == 0).then_some(CostParts {
        input: new.input as f64,
        cache_read: new.cache_read as f64,
        cache_creation: new.cache_write as f64,
        output: new.output as f64,
    })
}

/// The worktree as it was when a turn started, and the command to check it with.
pub(super) struct TurnBaseline {
    worktree: PathBuf,
    tree: String,
    command: String,
}

/// `None` when the project has no verify command: nothing is measured or run.
pub(super) async fn baseline_for_turn(
    state: DesktopState, workspace_id: String, conversation_id: String, sub_agents: SubAgentCost,
) -> Option<TurnBaseline> {
    let command = state.store.verify_command_for(&workspace_id)?;
    if sub_agents.charged.lock().await.is_none() {
        sub_agents.skip_past().await;
    }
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
/// `sub_agents` is `None` while one still runs: the turn is then checked but not graded.
pub(super) fn start(
    app: &AppHandle, state: &DesktopState, verifications: &Verifications, workspace_id: &str, conversation_id: &str,
    baseline: tokio::task::JoinHandle<Option<TurnBaseline>>, id: i64, record: ModelTurn, sub_agents: Option<SubAgentCost>,
) {
    let (app, state) = (app.clone(), state.clone());
    let (workspace, conversation) = (workspace_id.to_string(), conversation_id.to_string());
    let finished = verifications.clone();
    let key = conversation.clone();
    let task = tokio::spawn(async move {
        verify_turn(&app, &state, &workspace, &conversation, baseline, id, record, sub_agents).await;
        finished.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&conversation);
    });
    verifications.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(key, task);
}

async fn verify_turn(
    app: &AppHandle, state: &DesktopState, workspace_id: &str, conversation_id: &str,
    baseline: tokio::task::JoinHandle<Option<TurnBaseline>>, id: i64, mut record: ModelTurn, sub_agents: Option<SubAgentCost>,
) {
    let Some(baseline) = baseline.await.ok().flatten() else { return };
    let extra = match sub_agents {
        Some(sub_agents) => sub_agents.charge().await,
        None => None,
    };
    let (root, before) = (baseline.worktree.clone(), baseline.tree.clone());
    let lines = tokio::task::spawn_blocking(move || changed_lines_since(&root, &before)).await.unwrap_or(0);
    let Some(command) = command_to_verify(Some(&baseline.command), lines > 0, true) else { return };
    let emit = |event: AgentEvent| { let _ = emit_agent_event(app, workspace_id, conversation_id, &event); };
    emit(verification_event(VerifyState::Running, command, String::new()));
    if let Err(output) = run_verify(command, &baseline.worktree).await {
        return emit(verification_event(VerifyState::Failed, command, output));
    }
    record.verified = true;
    // Saved before the chat is told, so a reload sees the same verified turn as the chat does.
    if let Err(error) = state.store.save_model_turn(id, &record) {
        tracing::warn!("verified turn not saved: {error}");
    }
    emit(verification_event(VerifyState::Passed, command, String::new()));
    let Some(extra) = extra else { return };
    let Some(parts) = fill_cost(&mut record, Some(lines), extra) else { return };
    match state.store.grade_model_turn(id, &mut record, parts) {
        Ok(Some(grade)) => emit(grade.event()),
        Ok(None) => {}
        Err(error) => tracing::warn!("turn grade not saved: {error}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turn_pays_only_for_new_and_fully_measured_sub_agent_tokens() {
        let earlier = UsageTally { input: 10, output: 5, cache_read: 100, cache_write: 20, measured: 1, ..Default::default() };
        let total = UsageTally { input: 14, output: 8, cache_read: 160, cache_write: 20, measured: 3, ..Default::default() };
        let expected = CostParts { input: 4.0, cache_read: 60.0, cache_creation: 0.0, output: 3.0 };
        assert_eq!(new_cost(&total, &earlier), Some(expected));
        assert_eq!(new_cost(&UsageTally { unmeasured: 1, ..total }, &earlier), None);
        // A deleted sub-agent lowers the reading: it never becomes a negative cost.
        assert_eq!(new_cost(&earlier, &total), Some(CostParts::default()));
    }
}
