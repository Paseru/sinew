//! Tauri commands for the RLM (Prime Agent) chat harness. Prime remains the authority for the
//! session; this layer owns the sidecar lifecycle, credential injection and event relay.
use crate::*;
use crate::rlm_verify::{self, Verifications};
use claakecode_app::prime::{self, Sidecar, SidecarConfig};
use claakecode_google::gemini_api::PROVIDER_ID as GEMINI_API_PROVIDER;

// Prime calls the Gemini Developer API `google`, not Claake’s Google OAuth login.
const PRIME_GEMINI_PROVIDER: &str = "google";

/// Supplemental policy only: Prime's built-in RLM prompt, skills, auto-refine review gates,
/// memory CRUD, ranking and persistence remain authoritative. This does not train model weights.
const RLM_MEMORY_POLICY: &str = r#"Claake Code RLM continual-harness policy:
Use Prime's native persistent continual harness to learn from this conversation. Consult relevant
local and global harness entries before repeating work. After a repeated failure, a verified
reusable tactic, or a durable user correction, autonomously make the smallest evidence-backed
update with the documented rlm.harness memory/prompt/skill/subagent APIs, or schedule
await refine.run(instructions) using Prime's installed refine skill. Read its SKILL.md before use;
refinement is scheduled for the turn boundary and may be refused or produce no edits.
Default to local session memory for task progress, temporary blockers and project-specific facts.
For verified stable user preferences or reusable lessons that should survive a new chat, use
Prime's native global_=True scope, with project-qualified context where needed. Never store
credentials, tokens, secrets, raw private transcripts or speculative claims. Correct or remove
stale entries, and validate a learned tactic on the next applicable action. Native automatic
refinement review is evidence-gated; do not force a refinement on every message or invent a
separate memory store. Every memory entry must state the original error (or the user's correction)
and the evidence that the fix worked: the command, test or observation that passed. Do not save
an entry without that evidence, and never use the global scope for a lesson you have not verified.
Only report an entry as saved after a successful native persistence operation. Learning here means persisted harness entries, not fine-tuning model weights.
"#;

const MEMORY_DISABLED_TURN_NOTE: &str = "[Claake: memory is disabled for this conversation. Do not read, write or refine persistent harness memory, and say so if asked about your memory policy.]";

/// Per-turn text sent to Prime: prefixed by the memory-off note when learning is disabled.
#[cfg(test)]
fn turn_prompt(text: &str, learning: bool, lessons: &LessonsUpdate) -> String {
    turn_prompt_with_party(text, learning, lessons, None)
}

async fn lessons_sent_hash(state: &DesktopState, conversation_id: &str) -> Option<u64> {
    let sent = state.rlm.lock().await.lessons_sent.clone();
    let sent = sent.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    sent.get(conversation_id).copied()
}

/// What the turn says about lessons. The block stays in Prime's transcript, so it is sent only
/// when it differs from the one last sent in this conversation.
#[derive(Debug, PartialEq)]
enum LessonsUpdate {
    Unchanged,
    Replace(String),
    /// Lessons were sent before and none apply now.
    Clear,
}

fn lessons_hash(block: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    block.hash(&mut hasher);
    hasher.finish()
}

/// `last_sent`: hash of the block last sent in this conversation since the app started.
fn lessons_update(last_sent: Option<u64>, lessons: Option<&str>) -> LessonsUpdate {
    match (last_sent, lessons) {
        (None, None) => LessonsUpdate::Unchanged,
        (Some(_), None) => LessonsUpdate::Clear,
        (Some(hash), Some(block)) if hash == lessons_hash(block) => LessonsUpdate::Unchanged,
        (_, Some(block)) => LessonsUpdate::Replace(block.to_string()),
    }
}

/// Per-turn text sent to Prime including the bounded `<party_context>` digest when active.
fn turn_prompt_with_party(
    text: &str,
    learning: bool,
    lessons: &LessonsUpdate,
    party_block: Option<&str>,
) -> String {
    let base = if !learning {
        format!("{MEMORY_DISABLED_TURN_NOTE}\n\n{text}")
    } else {
        match lessons {
            LessonsUpdate::Unchanged => text.to_string(),
            LessonsUpdate::Replace(block) => format!("[Claake: learning is enabled. This lesson selection replaces earlier Claake lesson blocks.]\n{block}\n\n{text}"),
            LessonsUpdate::Clear => format!("[Claake: earlier Claake lesson blocks no longer apply.]\n\n{text}"),
        }
    };
    match party_block {
        Some(block) if !block.trim().is_empty() => format!("{block}\n\n{base}"),
        _ => base,
    }
}

/// Bridge note (only when Party is in use) followed by the bounded party digest.
fn party_turn_block(bridge_note: Option<String>, digest: Option<String>) -> Option<String> {
    match (bridge_note, digest) {
        (Some(note), Some(digest)) => Some(format!("{note}\n\n{digest}")),
        (note, digest) => note.or(digest),
    }
}

fn mode_prompt(text: &str, mode: Option<AgentModeInput>) -> String {
    match mode {
        Some(AgentModeInput::Ask) => format!("[Claake mode: Ask. Read-only investigation; do not change files.]\n\n{text}"),
        Some(AgentModeInput::Plan) => format!("[Claake mode: Plan. Investigate and propose a plan; do not implement changes before approval.]\n\n{text}"),
        _ => text.to_string(),
    }
}

/// Claake base rules (the CLAAKE.md skill) first, then the memory policy.
fn rlm_append_prompt(
    workspace_root: &std::path::Path,
    skills: &claakecode_app::skill::SkillSettings,
    claaky: bool,
    learning: bool,
    lessons: Option<&str>,
) -> String {
    let mut parts = Vec::new();
    if let Some(rules) = claakecode_app::skill::priority_skill_section(workspace_root, skills) {
        parts.push(rules);
    }
    if claaky {
        parts.push(claakecode_app::skill::CLAAKY_PERSONA.to_string());
    }
    if learning {
        parts.extend(lessons.map(str::to_string));
    }
    parts.push(if learning {
        RLM_MEMORY_POLICY.to_string()
    } else {
        "Memory is disabled for this conversation: do not read, write or refine persistent harness memory.".to_string()
    });
    parts.push(claakecode_app::PARTY_COMMUNICATION_RULE.to_string());
    parts.join("\n\n")
}

#[tauri::command]
pub(super) fn get_claaky_enabled(state: State<'_, DesktopState>) -> bool {
    state.store.claaky_enabled()
}

#[tauri::command]
pub(super) fn set_claaky_enabled(state: State<'_, DesktopState>, enabled: bool) -> std::result::Result<(), String> {
    state.store.set_claaky_enabled(enabled).map_err(error_to_string)
}

/// Lot E3: command run after file edits in this workspace ("" when unset).
#[tauri::command]
pub(super) fn get_verify_command(state: State<'_, DesktopState>, workspace_path: String) -> std::result::Result<String, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    Ok(state.store.verify_command_for(&root.display().to_string()).unwrap_or_default())
}

#[tauri::command]
pub(super) fn set_verify_command(state: State<'_, DesktopState>, workspace_path: String, command: String) -> std::result::Result<(), String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    state.store.set_verify_command(&root.display().to_string(), &command).map_err(error_to_string)
}

#[tauri::command]
pub(super) fn get_sandbox_enabled(state: State<'_, DesktopState>) -> bool {
    state.store.sandbox_enabled()
}

/// Applies to the next shell command; running sessions keep the mode they started with.
#[tauri::command]
pub(super) fn set_sandbox_enabled(state: State<'_, DesktopState>, enabled: bool) -> std::result::Result<(), String> {
    state.store.set_sandbox_enabled(enabled).map_err(error_to_string)?;
    claakecode_app::sandbox::set_enabled(enabled);
    Ok(())
}

#[tauri::command]
pub(super) fn get_learning_enabled(state: State<'_, DesktopState>) -> bool {
    state.store.learning_enabled()
}

#[tauri::command]
pub(super) async fn set_learning_enabled(state: State<'_, DesktopState>, enabled: bool) -> std::result::Result<(), String> {
    state.store.set_learning_enabled(enabled).map_err(error_to_string)?;
    Ok(())
}

#[tauri::command]
pub(super) fn get_conversation_learning(state: State<'_, DesktopState>, conversation_id: String) -> bool {
    state.store.learning_enabled_for(&conversation_id)
}

#[tauri::command]
pub(super) async fn set_conversation_learning(
    state: State<'_, DesktopState>,
    conversation_id: String,
    enabled: bool,
) -> std::result::Result<(), String> {
    state.store.set_conversation_learning(&conversation_id, enabled).map_err(error_to_string)?;
    Ok(())
}

#[derive(Default)]
pub(super) struct RlmRuntime {
    sidecar: Option<Sidecar>,
    /// conversation id -> Prime session
    sessions: HashMap<String, RlmSession>,
    /// Prime provider ids the running daemon was started with.
    providers: Vec<String>,
    observers: HashMap<String, Observer>,
    /// conversation id -> hash of the lesson block last sent (in memory: sent again after a restart
    /// or a compaction, which drops the block from the transcript).
    /// Shared with the observers, which forget a conversation's hash when Prime compacts it.
    lessons_sent: Arc<std::sync::Mutex<HashMap<String, u64>>>,
    /// conversation id -> RLM worktree as it was when an Ask or Plan turn started.
    mode_baselines: ModeBaselines,
    /// conversation id -> verify command running after its last turn.
    verifications: Verifications,
    /// Factory steps running in the daemon: they are not RLM conversations, yet a restart kills them.
    factory_turns: usize,
    /// When the last message left: its turn is not active yet, but a restart would lose it.
    last_send: Option<std::time::Instant>,
    /// Keeps the running daemon's auth.json current; lives and dies with `sidecar`.
    auth_sync: Option<tokio::task::JoinHandle<()>>,
    /// Serializes everything that starts, restarts, stops or opens sessions in the daemon. It is
    /// held across slow daemon IO, so the `SharedRlm` mutex itself never is: that mutex only
    /// guards short reads and writes of this struct, and is never held across an `.await` on IO.
    gate: Arc<Mutex<()>>,
}

pub(super) type SharedRlm = Arc<Mutex<RlmRuntime>>;

/// Relay task of one RLM conversation. `stop` makes it release the conversation itself, so its
/// reply is saved and the chat never stays "running".
struct Observer {
    task: tokio::task::JoinHandle<()>,
    stop: tokio::sync::oneshot::Sender<()>,
}

/// Takes the daemon gate; see `RlmRuntime::gate`. Never call it while holding the runtime lock.
async fn daemon_gate(rlm: &SharedRlm) -> tokio::sync::OwnedMutexGuard<()> {
    let gate = rlm.lock().await.gate.clone();
    gate.lock_owned().await
}

/// Stops every observer and waits until each one released its conversation.
async fn stop_observers(observers: HashMap<String, Observer>) {
    let mut tasks = Vec::new();
    for (_, Observer { task, stop }) in observers {
        let _ = stop.send(());
        tasks.push(task);
    }
    for mut task in tasks {
        if tokio::time::timeout(Duration::from_secs(3), &mut task).await.is_err() {
            task.abort();
        }
    }
}

/// Ask and Plan are only an instruction to the kernel, which can write to its worktree: the
/// worktree is compared when the turn ends and the user is told about any change.
struct ModeBaseline {
    mode: &'static str,
    worktree: std::path::PathBuf,
    before: crate::git::WorktreeSnapshot,
}

type ModeBaselines = Arc<std::sync::Mutex<HashMap<String, ModeBaseline>>>;

const MODE_NOTICE_MAX_FILES: usize = 10;

fn read_only_mode_name(mode: Option<AgentModeInput>) -> Option<&'static str> {
    match mode {
        Some(AgentModeInput::Ask) => Some("Ask"),
        Some(AgentModeInput::Plan) => Some("Plan"),
        _ => None,
    }
}

fn mode_change_notice(mode: &str, files: &[String]) -> Option<String> {
    if files.is_empty() {
        return None;
    }
    let shown = files.iter().take(MODE_NOTICE_MAX_FILES).cloned().collect::<Vec<_>>().join(", ");
    let more = match files.len().saturating_sub(MODE_NOTICE_MAX_FILES) {
        0 => String::new(),
        more => format!(" and {more} more"),
    };
    Some(format!("The agent changed files in {mode} mode: {shown}{more}. {mode} is an instruction, not a lock. Nothing was reverted."))
}

/// Starts the comparison for an Ask or Plan turn, or drops a stale one for any other turn. A turn
/// already running keeps its baseline: the files it touched are not the next message's.
async fn record_mode_baseline(
    state: &DesktopState, baselines: &ModeBaselines, conversation_id: &str,
    worktree: &std::path::Path, mode: Option<&'static str>,
) {
    if state.active_turns.lock().await.contains_key(conversation_id) {
        return;
    }
    let baseline = match mode {
        Some(mode) => {
            let root = worktree.to_path_buf();
            tokio::task::spawn_blocking(move || crate::git::worktree_snapshot(&root).map(|before| (root, before)))
                .await
                .ok()
                .and_then(|snapshot| snapshot.ok())
                .map(|(worktree, before)| ModeBaseline { mode, worktree, before })
        }
        None => None,
    };
    let mut map = baselines.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    match baseline {
        Some(baseline) => { map.insert(conversation_id.to_string(), baseline); }
        None => { map.remove(conversation_id); }
    }
}

/// At the end of a turn: the notice to show when an Ask or Plan turn changed files.
async fn mode_change_after_turn(baselines: &ModeBaselines, conversation_id: &str) -> Option<String> {
    let baseline = baselines.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(conversation_id)?;
    tokio::task::spawn_blocking(move || {
        let after = crate::git::worktree_snapshot(&baseline.worktree).ok()?;
        mode_change_notice(baseline.mode, &crate::git::changed_files(&baseline.before, &after))
    })
    .await
    .ok()
    .flatten()
}

/// An RLM or Factory turn is using the daemon.
async fn daemon_busy(state: &DesktopState) -> bool {
    let conversations = {
        let runtime = state.rlm.lock().await;
        if runtime.factory_turns > 0 || runtime.last_send.is_some_and(|sent| sent.elapsed() < Duration::from_secs(10)) {
            return true;
        }
        runtime.sessions.keys().cloned().collect::<Vec<_>>()
    };
    let active = state.active_turns.lock().await;
    conversations.iter().any(|conversation| active.contains_key(conversation))
}

#[derive(Debug, PartialEq)]
enum DaemonPlan {
    Keep,
    Restart,
}

/// Prime only learns a new provider at start, so a changed provider set needs a restart, which
/// kills every running turn. A provider that is only missing because its token refresh failed is
/// still signed in. A real change waits for the next send with no active turn.
fn daemon_plan(alive: bool, running: &[String], wanted: &[String], refresh_failed: &[String], busy: bool) -> DaemonPlan {
    if !alive {
        return DaemonPlan::Restart;
    }
    let mut expected = wanted.to_vec();
    expected.extend(refresh_failed.iter().filter(|id| running.contains(id)).cloned());
    expected.sort();
    expected.dedup();
    if expected == running || busy {
        DaemonPlan::Keep
    } else {
        DaemonPlan::Restart
    }
}

struct RlmSession {
    /// Prime activeSessionId
    id: String,
    /// `provider/model` and thinking level last applied to the session.
    selection: Option<(Option<String>, Option<ThinkingLevelInput>)>,
    /// Context size at which Prime compacts with that model.
    compacts_at: Option<u32>,
}

/// Reuses the providers already signed in to Claake Code (same OAuth logins and API keys as the
/// classic chat). Each OAuth token is refreshed by Claake's own provider code first; Prime only
/// receives the access token. Returns Prime provider id -> credential.
async fn collect_credentials() -> Vec<(String, prime::PrimeCredential)> {
    collect_credentials_checked().await.0
}

/// Same as `collect_credentials`, plus the Prime ids of providers that are signed in but whose
/// token refresh failed now (network down, server error). Those are missing from the credentials
/// without the user having signed out.
async fn collect_credentials_checked() -> (Vec<(String, prime::PrimeCredential)>, Vec<String>) {
    use prime::PrimeCredential;
    let mut credentials = Vec::new();
    let mut refresh_failed = Vec::new();
    let http = reqwest::Client::new();
    if let Ok(Some(credential)) = claakecode_anthropic::Credential::load_default() {
        match credential.bearer_or_key(&http).await {
            Ok(access) => {
                let expires_ms = claakecode_anthropic::load_default_auth_status()
                    .ok()
                    .and_then(|status| status.expires_at_ms)
                    .unwrap_or(0);
                credentials.push(("anthropic".to_string(), PrimeCredential::OAuth { access, expires_ms, account_id: None }));
            }
            Err(_) => refresh_failed.push("anthropic".to_string()),
        }
    }
    if let Ok(Some(credential)) = claakecode_openai::Credential::load_default() {
        match credential.bearer(&http).await {
            Ok(bearer) if bearer.is_oauth => {
                // ChatGPT login = Prime's Codex subscription provider.
                let expires_ms = claakecode_openai::load_default_auth_status()
                    .ok()
                    .and_then(|status| status.expires_at_ms)
                    .unwrap_or(0);
                credentials.push((
                    "openai-codex".to_string(),
                    PrimeCredential::OAuth { access: bearer.token, expires_ms, account_id: bearer.account_id },
                ));
            }
            Ok(bearer) => credentials.push(("openai".to_string(), PrimeCredential::ApiKey(bearer.token))),
            Err(_) => refresh_failed.push("openai-codex".to_string()),
        }
    }
    if let Ok(Some(key)) = claakecode_openrouter::load_default_api_key() {
        credentials.push(("openrouter".to_string(), PrimeCredential::ApiKey(key)));
    }
    if let Ok(Some(key)) = claakecode_mistral::load_default_api_key() {
        credentials.push(("mistral".to_string(), PrimeCredential::ApiKey(key)));
    }
    if let Ok(Some(key)) = claakecode_google::gemini_auth::load_default_api_key() {
        credentials.push((PRIME_GEMINI_PROVIDER.to_string(), PrimeCredential::ApiKey(key)));
    }
    (credentials, refresh_failed)
}

/// How often the running daemon's auth.json is compared with Claake's credentials.
const AUTH_SYNC_INTERVAL: Duration = Duration::from_secs(30);
/// How often the sign-in files are checked for a rotation made elsewhere in Claake (usage poll,
/// classic chat). Prime retries a rejected request once, a few seconds later, with a re-read auth.json.
const AUTH_WATCH_INTERVAL: Duration = Duration::from_secs(2);

fn sign_in_files_modified() -> Vec<Option<std::time::SystemTime>> {
    [claakecode_anthropic::default_auth_path(), claakecode_openai::default_auth_path()]
        .into_iter()
        .map(|path| path.ok().and_then(|path| std::fs::metadata(path).ok()).and_then(|meta| meta.modified().ok()))
        .collect()
}

/// A daemon only reads auth.json: a token Claake rotated (the old one is revoked) or one close to
/// its expiry would stay stale in Prime until the next message. `collect_credentials` refreshes
/// a token ahead of its expiry (Anthropic 10 min, OpenAI 1 min); the file follows within one
/// interval, or within seconds when another part of Claake rotated the token.
async fn keep_auth_current(agent_dir: std::path::PathBuf, mut written: Vec<(String, prime::PrimeCredential)>) {
    let mut modified = sign_in_files_modified();
    let mut synced = tokio::time::Instant::now();
    let mut ticker = tokio::time::interval_at(tokio::time::Instant::now() + AUTH_WATCH_INTERVAL, AUTH_WATCH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        ticker.tick().await;
        let current = sign_in_files_modified();
        if current == modified && synced.elapsed() < AUTH_SYNC_INTERVAL {
            continue;
        }
        modified = current;
        synced = tokio::time::Instant::now();
        let credentials = collect_credentials().await;
        if let Err(error) = prime::sync_auth_file(&agent_dir, &credentials, &mut written) {
            tracing::warn!(error = %error, "could not update Prime's auth file");
        }
    }
}

fn provider_set(credentials: &[(String, prime::PrimeCredential)]) -> Vec<String> {
    let mut ids: Vec<String> = credentials.iter().map(|(id, _)| id.clone()).collect();
    ids.sort();
    ids
}

/// Maps Claake Code provider ids to Prime ones. Only providers whose credentials can be handed
/// to Prime are accepted; others fail explicitly instead of running on a different model.
fn prime_provider(provider: &str, credentials: &[(String, prime::PrimeCredential)]) -> std::result::Result<&'static str, String> {
    let has = |id: &str| credentials.iter().any(|(p, _)| p == id);
    let mapped = match provider {
        "anthropic" => "anthropic",
        // Same Claake provider, two Prime providers: ChatGPT login vs API key.
        "openai" if has("openai-codex") => "openai-codex",
        "openai" => "openai",
        "openrouter" => "openrouter",
        "mistral" => "mistral",
        GEMINI_API_PROVIDER => PRIME_GEMINI_PROVIDER,
        "google" => {
            return Err("RLM chat cannot use the Google login: the RLM engine has no Gemini Code Assist provider".into())
        }
        other => return Err(format!("RLM chat does not support provider '{other}' yet")),
    };
    if !has(mapped) {
        if provider == GEMINI_API_PROVIDER {
            return Err("Add a Gemini API key in Claake Code settings to use Gemini in the RLM chat".into());
        }
        return Err(format!("Sign in to {provider} in Claake Code settings to use it in the RLM chat"));
    }
    Ok(mapped)
}

/// Prime wire name of a thinking level from the Claake picker.
fn prime_thinking_level(level: ThinkingLevelInput) -> &'static str {
    match level {
        ThinkingLevelInput::Off => "off",
        ThinkingLevelInput::Low => "low",
        ThinkingLevelInput::Medium => "medium",
        ThinkingLevelInput::High => "high",
        ThinkingLevelInput::Xhigh => "xhigh",
        ThinkingLevelInput::Max => "max",
    }
}

/// Highest reasoning value the provider accepts for `max` (same rule as Claake's own clients:
/// OpenAI only accepts `max` on GPT-6 / GPT-5.6, OpenRouter tops out at `xhigh`).
fn max_effort(prime_provider: &str, model_id: &str) -> &'static str {
    match prime_provider {
        "openai" | "openai-codex" => {
            let max = model_id == "gpt-6" || model_id.starts_with("gpt-6-") || model_id == "gpt-5.6" || model_id.starts_with("gpt-5.6-");
            if max { "max" } else { "xhigh" }
        }
        "openrouter" => "xhigh",
        _ => "max",
    }
}

/// Declares a Claake model to Prime from Claake's own capabilities (context, output, thinking,
/// images), so models newer than Prime's offline catalog run in the RLM chat as in the classic one.
fn model_declaration(
    state: &DesktopState,
    model: &ModelInput,
    prime_provider: &str,
) -> std::result::Result<prime::ModelDeclaration, String> {
    let reference = ModelRef::new(&model.provider, &model.name);
    let caps = provider_from_registry(state, &model.provider)?
        .capabilities(&reference)
        .ok_or_else(|| format!("model `{}` is not supported", model.name))?;
    Ok(prime::ModelDeclaration {
        provider: prime_provider.to_string(),
        id: model.name.clone(),
        name: model.name.clone(),
        reasoning: caps.supports_thinking && caps.effort_mode != claakecode_core::EffortMode::None,
        max_effort: max_effort(prime_provider, &model.name).to_string(),
        images: caps.supports_images,
        context_window: u64::from(caps.context_window),
        max_tokens: u64::from(caps.max_output_tokens),
    })
}

/// Selects the model (and thinking level) of the Prime session. A model missing from Prime's
/// offline catalog is declared once in its models.json, then selected again; any other refusal
/// (provider signed out, dead session) is surfaced as is, never replaced by another model.
/// Returns the context size at which Prime compacts with this model.
async fn apply_model(
    state: &DesktopState,
    socket: &std::path::Path,
    session_id: &str,
    model: &ModelInput,
    thinking: Option<ThinkingLevelInput>,
    credentials: &[(String, prime::PrimeCredential)],
) -> std::result::Result<u32, String> {
    let provider = prime_provider(&model.provider, credentials)?;
    let refused = |err: anyhow::Error| format!("RLM engine refused model {}/{}: {}", model.provider, model.name, error_to_string(err));
    let compacts_at = match prime::set_model(socket, session_id, provider, &model.name).await {
        Ok(size) => size,
        // Use only Gemini models with a native catalog entry and validated provider settings.
        Err(err) if provider != PRIME_GEMINI_PROVIDER && prime::is_model_unavailable(&err) => {
            let declaration = model_declaration(state, model, provider)?;
            let agent_dir = state.store.path().parent().ok_or("no data dir")?.join("prime").join("agent");
            prime::declare_model(&agent_dir, &declaration).map_err(error_to_string)?;
            prime::set_model(socket, session_id, provider, &model.name).await.map_err(refused)?
        }
        Err(err) => return Err(refused(err)),
    };
    if let Some(level) = thinking {
        prime::set_thinking_level(socket, session_id, prime_thinking_level(level))
            .await
            .map_err(error_to_string)?;
    }
    Ok(compacts_at)
}

/// Resolution order: explicit override, then `prime-agent` next to the app executable
/// (where the bundler places sidecars). No download and no PATH lookup: the binary must be pinned.
fn sidecar_binary() -> std::result::Result<std::path::PathBuf, String> {
    if let Some(path) = std::env::var_os("CLAAKECODE_PRIME_BIN") {
        return Ok(path.into());
    }
    let name = if cfg!(windows) { "prime-agent.exe" } else { "prime-agent" };
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(name)))
        .filter(|path| path.is_file())
        .ok_or_else(|| {
            "RLM engine is not installed: this build does not bundle prime-agent (set CLAAKECODE_PRIME_BIN to a pinned binary)".to_string()
        })
}

/// Directory of the bundled sidecars, only when it actually ships `uv`.
fn sidecar_dir() -> Option<std::path::PathBuf> {
    let dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let uv = if cfg!(windows) { "uv.exe" } else { "uv" };
    dir.join(uv).is_file().then_some(dir)
}

/// Refreshes credentials into Prime's auth.json before every turn, then makes sure a daemon is
/// running. A daemon is restarted when the set of signed-in providers changed (see `daemon_plan`),
/// because Prime only re-reads auth.json for credentials it already knows; sessions reopen via
/// `sessionPath`. The caller holds the daemon gate (`daemon_gate`), not the runtime lock.
async fn ensure_sidecar(
    rlm: &SharedRlm,
    data_root: &std::path::Path,
    busy: bool,
) -> std::result::Result<(std::path::PathBuf, Vec<(String, prime::PrimeCredential)>), String> {
    let (credentials, refresh_failed) = collect_credentials_checked().await;
    if credentials.is_empty() {
        return Err(if refresh_failed.is_empty() {
            "RLM chat needs a signed-in provider: connect Anthropic, OpenAI, OpenRouter, Mistral or Gemini API in Settings"
        } else {
            "RLM chat could not refresh your sign-in: check the network and try again"
        }
        .into());
    }
    let prime_dir = data_root.join("prime");
    std::fs::create_dir_all(&prime_dir).map_err(|err| err.to_string())?;
    let prime_dir = std::fs::canonicalize(&prime_dir).map_err(|err| err.to_string())?;
    let agent_dir = prime_dir.join("agent");
    // A running daemon keeps the entry of a provider whose refresh failed (`keep_auth_current` merges).
    if refresh_failed.is_empty() || rlm.lock().await.sidecar.is_none() {
        prime::write_auth_file(&agent_dir, &credentials).map_err(error_to_string)?;
    }
    let launch = DaemonLaunch {
        binary: sidecar_binary()?,
        data_dir: prime_dir,
        // The bundled `uv` sits next to prime-agent; Prime resolves it through PATH.
        uv_dir: sidecar_dir(),
    };
    let (socket, started) = ensure_daemon(rlm, &launch, provider_set(&credentials), &refresh_failed, busy).await?;
    if started {
        let task = tokio::spawn(keep_auth_current(agent_dir, credentials.clone()));
        rlm.lock().await.auth_sync = Some(task);
    }
    Ok((socket, credentials))
}

struct DaemonLaunch {
    binary: std::path::PathBuf,
    data_dir: std::path::PathBuf,
    uv_dir: Option<std::path::PathBuf>,
}

/// Returns the daemon socket and whether a new daemon was started. The runtime lock is only taken
/// for short reads and writes; probing, stopping and starting the daemon happen outside it, so the
/// other RLM commands (stop, status, observers) never wait for a slow start. The caller holds the
/// daemon gate, which keeps a second start, a restart or a shutdown from interleaving.
async fn ensure_daemon(
    rlm: &SharedRlm,
    launch: &DaemonLaunch,
    providers: Vec<String>,
    refresh_failed: &[String],
    busy: bool,
) -> std::result::Result<(std::path::PathBuf, bool), String> {
    let running = {
        let runtime = rlm.lock().await;
        runtime.sidecar.as_ref().map(|sidecar| (sidecar.socket.clone(), runtime.providers.clone()))
    };
    if let Some((socket, running)) = running {
        let alive = prime::daemon_alive(&socket).await;
        if daemon_plan(alive, &running, &providers, refresh_failed, busy) == DaemonPlan::Keep {
            return Ok((socket, false));
        }
        retire_daemon(rlm).await;
    }
    let sidecar = Sidecar::start(&SidecarConfig {
        binary: launch.binary.clone(),
        data_dir: launch.data_dir.clone(),
        uv_dir: launch.uv_dir.clone(),
        credentials: Vec::new(),
        compaction: prime::CompactionProfile::Standard,
    })
    .await
    .map_err(error_to_string)?;
    let socket = sidecar.socket.clone();
    let mut runtime = rlm.lock().await;
    runtime.sidecar = Some(sidecar);
    runtime.providers = providers;
    Ok((socket, true))
}

/// Detaches the daemon, its observers and its sessions from the runtime in one short critical
/// section, then stops them with the lock released. The caller holds the daemon gate.
async fn retire_daemon(rlm: &SharedRlm) {
    let (observers, auth_sync, sidecar) = {
        let mut runtime = rlm.lock().await;
        runtime.sessions.clear();
        runtime.providers.clear();
        (std::mem::take(&mut runtime.observers), runtime.auth_sync.take(), runtime.sidecar.take())
    };
    stop_observers(observers).await;
    if let Some(task) = auth_sync { task.abort(); }
    if let Some(sidecar) = sidecar {
        let _ = sidecar.stop().await;
    }
}

/// A benchmark owns its daemon, auth file and memory roots; no user session is reused.
pub(super) async fn create_bench_rlm_session(
    state: &DesktopState, data_root: &std::path::Path, workspace: &std::path::Path,
    provider_id: &str, model_id: &str, append_system_prompt: &str, compaction: prime::CompactionProfile,
) -> std::result::Result<(prime::Sidecar, String), String> {
    let credentials = collect_credentials().await;
    let provider = prime_provider(provider_id, &credentials)?;
    let private_root = data_root.join("prime");
    std::fs::create_dir_all(&private_root).map_err(error_to_string)?;
    let private_root = std::fs::canonicalize(private_root).map_err(error_to_string)?;
    let agent_dir = private_root.join("agent");
    prime::write_auth_file(&agent_dir, &credentials).map_err(error_to_string)?;
    let model = ModelInput { provider: provider_id.to_string(), name: model_id.to_string(), use_1m_context: None };
    if provider != PRIME_GEMINI_PROVIDER {
        let declaration = model_declaration(state, &model, provider)?;
        prime::declare_model(&agent_dir, &declaration).map_err(error_to_string)?;
    }
    let sidecar = Sidecar::start(&SidecarConfig {
        binary: sidecar_binary()?, data_dir: private_root, uv_dir: sidecar_dir(), credentials: Vec::new(),
        compaction,
    }).await.map_err(error_to_string)?;
    let configured = async {
        let (session_id, _) = prime::create_rlm_session_with(&sidecar.socket, workspace,
            "claake-bench", None, append_system_prompt).await.map_err(error_to_string)?;
        prime::set_model(&sidecar.socket, &session_id, provider, model_id).await.map_err(error_to_string)?;
        Ok::<_, String>(session_id)
    }.await;
    match configured {
        Ok(session_id) => Ok((sidecar, session_id)),
        Err(error) => { let _ = sidecar.stop().await; Err(error) }
    }
}

/// One factory step in a Prime session at `root`: reuses `session` or creates one, selects the
/// `provider/model`, runs the prompt and returns the session id with the summed usage.
/// Fails closed: any missing credential, unknown model or Prime error is an `Err`.
pub(super) async fn factory_prompt(
    state: &DesktopState, root: &std::path::Path, role: &str, session: Option<String>,
    model: &str, prompt: &str, idle: u64,
) -> std::result::Result<(String, serde_json::Value), String> {
    let (provider, name) = model.split_once('/').filter(|(p, n)| !p.is_empty() && !n.is_empty())
        .ok_or_else(|| format!("factory model `{model}` must be `provider/model`"))?;
    let model = ModelInput { provider: provider.to_string(), name: name.to_string(), use_1m_context: None };
    let (socket, credentials) = {
        let _gate = daemon_gate(&state.rlm).await;
        let busy = daemon_busy(state).await;
        let daemon = ensure_sidecar(&state.rlm, state.store.path().parent().ok_or("no data dir")?, busy).await?;
        state.rlm.lock().await.factory_turns += 1;
        daemon
    };
    let result = async {
        let session_id = match session {
            Some(id) => id,
            None => {
                let tag = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
                prime::create_session(&socket, root, &format!("factory-{role}-{tag:x}"), None)
                    .await.map_err(error_to_string)?
            }
        };
        apply_model(state, &socket, &session_id, &model, None, &credentials).await?;
        let mut totals = claakecode_app::UsageTotals::default();
        let started = std::time::Instant::now();
        prime::run_prompt(&socket, &session_id, prompt, Duration::from_secs(idle), |event| {
            if let AgentEvent::TokenUsage { usage, .. } = &event { totals.add(usage); }
        }).await.map_err(error_to_string)?;
        Ok((session_id, totals.to_json(started.elapsed())))
    }.await;
    let mut runtime = state.rlm.lock().await;
    runtime.factory_turns = runtime.factory_turns.saturating_sub(1);
    result
}

#[tauri::command]
pub(super) async fn create_rlm_conversation(
    state: State<'_, DesktopState>,
    input: WorkspaceInput,
) -> std::result::Result<WorkspaceBootstrap, String> {
    let root = normalize_workspace_root(&input.workspace_path).map_err(error_to_string)?;
    crate::taff::safety::refuse_rlm(&root)?;
    // Worktree first: if isolation is impossible, no RLM conversation is created at all.
    let tag = format!(
        "{:x}",
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
    );
    let worktree = crate::git::create_rlm_worktree(&root, &tag).map_err(error_to_string)?;
    let conversation = state
        .store
        .create_rlm_conversation(&root.display().to_string(), &state.default_model, &state.system_prompt)
        .map_err(error_to_string)?;
    state
        .store
        .set_rlm_worktree(&conversation.id, &worktree.display().to_string())
        .map_err(error_to_string)?;
    state
        .store
        .bootstrap_workspace(&root, &state.default_model, &state.system_prompt)
        .map_err(error_to_string)
}

/// Prime enforces unique names among live sessions, including restored ones.
fn rlm_prime_session_name(conversation_id: &str) -> String {
    format!("claakecode-rlm-{conversation_id}")
}

/// The Prime session of a conversation, ready for a command.
struct OpenSession {
    socket: std::path::PathBuf,
    session_id: String,
    worktree: std::path::PathBuf,
}

/// Starts the daemon if needed, opens or reopens the conversation's session, selects its model and
/// relays its events to the chat.
async fn open_session(
    app: &AppHandle,
    state: &DesktopState,
    root: &std::path::Path,
    conversation_id: &str,
    model: Option<&ModelInput>,
    thinking: Option<ThinkingLevelInput>,
) -> std::result::Result<OpenSession, String> {
    let workspace_id = root.display().to_string();
    crate::taff::safety::refuse_rlm(root)?;
    // Never run RLM against a conversation of another harness.
    match state.store.conversation_harness(conversation_id).map_err(error_to_string)?.as_deref() {
        Some("rlm") => {}
        _ => return Err("conversation is not an RLM conversation".into()),
    }
    // Prime only ever runs inside the conversation's worktree, never the user's checkout.
    let binding = state
        .store
        .rlm_binding(conversation_id)
        .map_err(error_to_string)?
        .ok_or("RLM conversation has no isolated worktree; create a new RLM chat")?;
    let worktree = std::path::PathBuf::from(&binding.worktree_path);
    if !worktree.is_dir() {
        return Err(format!("RLM worktree is missing: {}", binding.worktree_path));
    }
    let selection = (model.map(|model| format!("{}/{}", model.provider, model.name)), thinking);
    let (socket, session_id, credentials, applied) = {
        let _gate = daemon_gate(&state.rlm).await;
        let busy = daemon_busy(state).await;
        let (socket, credentials) =
            ensure_sidecar(&state.rlm, state.store.path().parent().ok_or("no data dir")?, busy).await?;
        let known = state.rlm.lock().await.sessions.get(conversation_id).map(|session| session.id.clone());
        let session_id = match known {
            Some(id) => id,
            None => {
                // A stored session file means this conversation already ran: reopen its transcript.
                let (id, file) = prime::create_rlm_session_with(
                    &socket,
                    &worktree,
                    &rlm_prime_session_name(conversation_id),
                    binding.session_path.as_deref(),
                    &rlm_append_prompt(root, &state.store.load_skill_settings().map_err(error_to_string)?, state.store.claaky_enabled(), state.store.learning_enabled_for(conversation_id), None),
                )
                .await
                .map_err(error_to_string)?;
                if let Some(file) = file {
                    state.store.set_rlm_session(conversation_id, Some(&file)).map_err(error_to_string)?;
                }
                state.rlm.lock().await.sessions.insert(conversation_id.to_string(), RlmSession { id: id.clone(), selection: None, compacts_at: None });
                id
            }
        };
        let mut runtime = state.rlm.lock().await;
        let applied = runtime.sessions.get(conversation_id).is_some_and(|session| session.selection.as_ref() == Some(&selection));
        runtime.last_send = Some(std::time::Instant::now());
        (socket, session_id, credentials, applied)
    };
    // Prime queues a prompt at once but makes a model switch wait for a running compaction,
    // past the 30 s command timeout: an unchanged selection is not sent again.
    if !applied {
        let mut compacts_at = None;
        if let Some(model) = model {
            compacts_at = Some(apply_model(state, &socket, &session_id, model, thinking, &credentials).await?);
        } else if let Some(level) = thinking {
            prime::set_thinking_level(&socket, &session_id, prime_thinking_level(level))
                .await
                .map_err(error_to_string)?;
        }
        if let Some(session) = state.rlm.lock().await.sessions.get_mut(conversation_id) {
            session.selection = Some(selection);
            session.compacts_at = compacts_at.or(session.compacts_at);
        }
    }
    ensure_observer(app, state, &workspace_id, conversation_id, &socket, &session_id).await?;
    Ok(OpenSession { socket, session_id, worktree })
}

const TURN_RUNNING: &str = "a turn is already running for this conversation";

/// The Compact button of an RLM chat: the engine goes on from a summary, the chat keeps every
/// message and gets a marker.
pub(super) async fn compact(
    app: AppHandle, state: State<'_, DesktopState>, input: CompactConversationInput,
) -> std::result::Result<(), String> {
    let root = normalize_workspace_root(&input.workspace_path).map_err(error_to_string)?;
    let workspace_id = root.display().to_string();
    let conversation_id = input.conversation_id;
    if !wait_for_conversation_turn_slot(&state.active_turns, &conversation_id).await {
        return Err(TURN_RUNNING.into());
    }
    let turn = TurnCancel::empty();
    {
        let mut active = state.active_turns.lock().await;
        if active.contains_key(&conversation_id) { return Err(TURN_RUNNING.into()); }
        active.insert(conversation_id.clone(), turn.clone());
    }
    register_active_turn(&app, &state, &workspace_id, &conversation_id).await;
    let emit = |event: AgentEvent| { let _ = emit_agent_event(&app, &workspace_id, &conversation_id, &event); };
    emit(AgentEvent::TurnStarted);
    emit(AgentEvent::ToolStarted { id: format!("context-compaction-{}", now_ms()), name: "context_compaction".into() });
    let instruction = input.instruction.as_deref().map(str::trim).filter(|text| !text.is_empty());
    let session = open_session(&app, &state, &root, &conversation_id, input.model.as_ref(), input.thinking).await;
    let outcome = match &session {
        Ok(session) => prime::compact_session(&session.socket, &session.session_id, instruction).await.map_err(error_to_string),
        Err(message) => Err(message.clone()),
    };
    let mut saved = Ok(());
    if outcome == Ok(prime::ManualCompaction::Done) {
        let marker = claakecode_app::rlm_turn::compaction_marker(now_ms());
        saved = state.store.append_conversation_message(&workspace_id, &conversation_id, &marker).map_err(error_to_string);
        emit(AgentEvent::ContextCompacted);
    }
    let stopped = outcome == Ok(prime::ManualCompaction::Stopped);
    {
        let mut active = state.active_turns.lock().await;
        // A message that waited for the compaction may already have started its own turn.
        if active.get(&conversation_id).is_some_and(|current| current.is_same(&turn)) {
            active.remove(&conversation_id);
            if let Ok(mut details) = state.active_turn_details.lock() { details.remove(&conversation_id); }
            emit(if stopped { AgentEvent::Interrupted } else { AgentEvent::TurnFinished { duration_ms: None } });
        }
    }
    emit_active_turns_changed(&app, &state.active_turn_details).await;
    if let (Ok(session), false) = (session, stopped) {
        // In the background: a waiting message may start its turn, and the chat must first learn that
        // this one is over.
        tokio::spawn(async move { prime::resume_queue(&session.socket, &session.session_id).await });
    }
    match outcome? {
        prime::ManualCompaction::NothingToCompact => Err("nothing to compact".into()),
        prime::ManualCompaction::Done | prime::ManualCompaction::Stopped => saved,
    }
}

#[tauri::command]
pub(super) async fn send_rlm_message(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: RlmMessageInput,
) -> std::result::Result<(), String> {
    let text = input.text.trim().to_string();
    if text.is_empty() {
        return Err("message cannot be empty".into());
    }
    let root = normalize_workspace_root(&input.workspace_path).map_err(error_to_string)?;
    let workspace_id = root.display().to_string();
    let OpenSession { socket, session_id, worktree } =
        open_session(&app, &state, &root, &input.conversation_id, input.model.as_ref(), input.thinking).await?;
    let verifications = state.rlm.lock().await.verifications.clone();
    rlm_verify::cancel(&app, &verifications, &workspace_id, &input.conversation_id);
    let baselines = state.rlm.lock().await.mode_baselines.clone();
    record_mode_baseline(&state, &baselines, &input.conversation_id, &worktree, read_only_mode_name(input.mode)).await;
    let learning = state.store.learning_enabled_for(&input.conversation_id);
    let lessons = state.store.lessons_prompt_for(&input.conversation_id, &text);
    let lessons_update = lessons_update(lessons_sent_hash(&state, &input.conversation_id).await, lessons.as_deref());
    let mut text_for_mode = mode_prompt(&text, input.mode);
    if input.voice {
        text_for_mode = format!("{}\n\n{text_for_mode}", crate::voice::VOICE_TURN_NOTE);
    }
    let party_digest = crate::party::context_digest_for_workspace(&state, &root);
    let bridge_file = prime::party_bridge_file(&state.store.path().parent().ok_or("no data dir")?.join("prime"));
    let party_bridge_note = crate::party::rlm_party_bridge_note(&app, &state, &root, &bridge_file).await;
    let party_block = party_turn_block(party_bridge_note, party_digest);
    let prompt = turn_prompt_with_party(&text_for_mode, learning, &lessons_update, party_block.as_deref());
    let prompt = prime::mark_user_words(&prompt, &text);
    prime::call(&socket, serde_json::json!({"type":"prompt","activeSessionId":session_id,"message":prompt,"streamingBehavior":"followUp"}),
        Duration::from_secs(30), |_| {}).await.map_err(error_to_string)?;
    if learning {
        let sent = state.rlm.lock().await.lessons_sent.clone();
        let mut sent = sent.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        match &lessons_update {
            LessonsUpdate::Replace(block) => { sent.insert(input.conversation_id.clone(), lessons_hash(block)); }
            LessonsUpdate::Clear => { sent.remove(&input.conversation_id); }
            LessonsUpdate::Unchanged => {}
        }
    }
    if input.mode == Some(AgentModeInput::Goal) {
        // Goal mode: after the user turn, Prime continues natively within this token budget and stops when idle.
        let objective = text.chars().take(3_900).collect::<String>().replace('\n', " ");
        prime::call(&socket, serde_json::json!({"type":"prompt","activeSessionId":session_id,
            "message":format!("/goal --budget 200000 {objective}"),"streamingBehavior":"followUp"}),
            Duration::from_secs(30), |_| {}).await.map_err(error_to_string)?;
    }
    state.store.append_conversation_message(&workspace_id, &input.conversation_id,
        &claakecode_core::ChatMessage::user_text(text)).map_err(error_to_string)?;
    Ok(())
}

async fn ensure_observer(
    app: &AppHandle, state: &DesktopState, workspace_id: &str, conversation_id: &str,
    socket: &std::path::Path, session_id: &str,
) -> std::result::Result<(), String> {
    let mut runtime = state.rlm.lock().await;
    if runtime.observers.get(conversation_id).is_some_and(|observer| !observer.task.is_finished()) { return Ok(()); }
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let (stop, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
    let lessons_sent = runtime.lessons_sent.clone();
    let baselines = runtime.mode_baselines.clone();
    let verifications = runtime.verifications.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = app.clone();
    let state = state.clone();
    let workspace_id = workspace_id.to_string();
    let conversation_id = conversation_id.to_string();
    let observer_key = conversation_id.clone();
    let socket = socket.to_path_buf();
    let session_id = session_id.to_string();
    let task = tokio::spawn(async move {
        let observer = prime::observe_session_with_compaction(&socket, &session_id, ready_tx, |event| { let _ = tx.send(event); }, || {
            lessons_sent.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(&conversation_id);
        });
        tokio::pin!(observer);
        let mut record = claakecode_app::rlm_turn::TurnRecord::default();
        let mut measurement: Option<claakecode_app::model_turns::TurnMeasurement> = None;
        // The worktree as the running turn found it, taken in the background for the verify command.
        let mut baseline: Option<tokio::task::JoinHandle<Option<rlm_verify::TurnBaseline>>> = None;
        let sub_agents = rlm_verify::SubAgentCost::new(&socket, &session_id);
        // Sub-agents are polled only while a turn runs; `agents` is the list the chat last received.
        let mut agents: Vec<claakecode_app::RlmAgentInfo> = Vec::new();
        let mut polling = false;
        let mut poll = tokio::time::interval(AGENT_POLL_INTERVAL);
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let mut event = tokio::select! {
                event = rx.recv() => match event { Some(event) => event, None => break },
                _ = poll.tick(), if polling => {
                    publish_agents(&app, &workspace_id, &conversation_id, &socket, &session_id, &mut agents).await;
                    continue;
                }
                result = &mut observer => {
                    if let Err(error) = result {
                        let message = error_to_string(error);
                        let _ = emit_agent_event(&app, &workspace_id, &conversation_id, &AgentEvent::Error { message });
                    }
                    break;
                }
                _ = &mut stop_rx => {
                    let message = "The RLM engine stopped: this turn was ended.".to_string();
                    let _ = emit_agent_event(&app, &workspace_id, &conversation_id, &AgentEvent::Error { message });
                    break;
                }
            };
            let mut mode_notice = None;
            redact_runtime_token(&state, &mut event);
            if let AgentEvent::TokenUsage { preferred_window, .. } = &mut event {
                if let Some(size) = state.rlm.lock().await.sessions.get(&conversation_id).and_then(|session| session.compacts_at) {
                    *preferred_window = size;
                }
            }
            record.push(&event);
            match &event {
                AgentEvent::TurnStarted => {
                    if !agents.is_empty() {
                        agents.clear();
                        let _ = emit_agent_event(&app, &workspace_id, &conversation_id, &AgentEvent::RlmAgents { agents: Vec::new() });
                    }
                    polling = true;
                    poll.reset();
                    rlm_verify::cancel(&app, &verifications, &workspace_id, &conversation_id);
                    if let Some(previous) = baseline.take() { previous.abort(); }
                    baseline = Some(tokio::spawn(rlm_verify::baseline_for_turn(
                        state.clone(), workspace_id.clone(), conversation_id.clone(), sub_agents.clone())));
                    state.active_turns.lock().await.insert(conversation_id.clone(), TurnCancel::empty());
                    register_active_turn(&app, &state, &workspace_id, &conversation_id).await;
                    let model = state.store.load_conversation_model_by_id(&conversation_id).ok().flatten()
                        .unwrap_or_else(|| ModelRef::new("unknown", "unknown"));
                    measurement = Some(claakecode_app::model_turns::TurnMeasurement::new(
                        conversation_id.clone(), model.provider, model.name, "rlm", false, None));
                    record = claakecode_app::rlm_turn::TurnRecord::default();
                }
                AgentEvent::TextChunk { .. } => {
                    if let Some(m) = measurement.as_mut() { m.first_token(); }
                }
                AgentEvent::TokenUsage { usage, .. } => {
                    if let Some(m) = measurement.as_mut() { m.usage(*usage); }
                }
                AgentEvent::ToolStarted { .. } => if let Some(m) = measurement.as_mut() { m.record.tool_calls += 1; },
                AgentEvent::ToolFinished { is_error: true, .. } => if let Some(m) = measurement.as_mut() { m.record.tool_errors += 1; },
                AgentEvent::TurnFinished { .. } | AgentEvent::Interrupted | AgentEvent::Error { .. } => {
                    if polling {
                        polling = false;
                        publish_agents(&app, &workspace_id, &conversation_id, &socket, &session_id, &mut agents).await;
                    }
                    save_turn(&state, &workspace_id, &conversation_id, &mut record);
                    let turn_baseline = baseline.take();
                    if let Some(mut m) = measurement.take() {
                        if matches!(&event, AgentEvent::Interrupted) { m.record.status = "interrupted".into(); }
                        if matches!(&event, AgentEvent::Error { .. }) { m.record.status = "error".into(); }
                        let ended_normally = matches!(&event, AgentEvent::TurnFinished { .. }) && m.record.status == "ok";
                        let turn = m.finish();
                        match (state.store.record_model_turn(&turn), turn_baseline) {
                            (Ok(id), Some(task)) if ended_normally => {
                                rlm_verify::start(&app, &state, &verifications, &workspace_id, &conversation_id, task, id, turn,
                                    agents.iter().all(|agent| agent.status != "running").then(|| sub_agents.clone()));
                            }
                            (_, Some(task)) => {
                                task.abort();
                                tokio::spawn(sub_agents.clone().skip_past());
                            }
                            _ => {}
                        }
                    }
                    mode_notice = mode_change_after_turn(&baselines, &conversation_id).await;
                    clear_rlm_active(&app, &state, &conversation_id).await;
                }
                _ => {}
            }
            let _ = emit_agent_event(&app, &workspace_id, &conversation_id, &event);
            if let Some(message) = mode_notice {
                let _ = state.store.append_conversation_messages(
                    &workspace_id, &conversation_id,
                    &[claakecode_app::rlm_turn::mode_notice_message(&message)],
                );
                let _ = emit_agent_event(&app, &workspace_id, &conversation_id, &AgentEvent::Error { message });
            }
        }
        // The observer ended without a terminal event: keep what the user already saw.
        if let Some(task) = baseline.take() { task.abort(); }
        save_turn(&state, &workspace_id, &conversation_id, &mut record);
        if let Some(mut m) = measurement.take() {
            m.record.status = "error".into();
            let _ = state.store.record_model_turn(&m.finish());
        }
        clear_rlm_active(&app, &state, &conversation_id).await;
    });
    runtime.observers.insert(observer_key, Observer { task, stop });
    drop(runtime);
    ready_rx.await.map_err(|_| "RLM observer could not attach".to_string())
}

/// Saves what the turn produced and not saved yet; `take_messages` empties the record, so a turn
/// is saved once however it ends.
fn save_turn(
    state: &DesktopState, workspace_id: &str, conversation_id: &str,
    record: &mut claakecode_app::rlm_turn::TurnRecord,
) {
    let messages = record.take_messages();
    if !messages.is_empty() {
        let _ = state.store.append_conversation_messages(workspace_id, conversation_id, &messages);
    }
}

/// Never show or save the Party bridge token if a cell happens to print it.
fn redact_runtime_token(state: &DesktopState, event: &mut AgentEvent) {
    if !matches!(event, AgentEvent::ToolReady { .. } | AgentEvent::ToolFinished { .. }) { return; }
    let Some(token) = crate::party::loopback_token(state) else { return };
    let hide = |text: &mut String| *text = text.replace(&token, "[redacted]");
    match event {
        AgentEvent::ToolReady { summary, args_pretty, .. } => { hide(summary); hide(args_pretty); }
        AgentEvent::ToolFinished { output, .. } => hide(output),
        _ => {}
    }
}

/// How often the direct sub-agents of a running turn are listed.
const AGENT_POLL_INTERVAL: Duration = Duration::from_secs(3);

/// Lists the direct sub-agents on a short connection of its own and tells the chat when the list
/// changed. A failed list changes nothing: the turn goes on.
async fn publish_agents(
    app: &AppHandle, workspace_id: &str, conversation_id: &str,
    socket: &std::path::Path, session_id: &str, last: &mut Vec<claakecode_app::RlmAgentInfo>,
) {
    let Ok(list) = prime::call(socket, serde_json::json!({"type":"list","all":true}), Duration::from_secs(3), |_| {}).await
    else { return };
    let agents = prime::direct_agents(&list, session_id);
    if agents != *last {
        *last = agents.clone();
        let _ = emit_agent_event(app, workspace_id, conversation_id, &AgentEvent::RlmAgents { agents });
    }
}

async fn clear_rlm_active(app: &AppHandle, state: &DesktopState, conversation_id: &str) {
    state.active_turns.lock().await.remove(conversation_id);
    if let Ok(mut active) = state.active_turn_details.lock() { active.remove(conversation_id); }
    emit_active_turns_changed(app, &state.active_turn_details).await;
}

#[tauri::command]
pub(super) async fn stop_rlm_turn(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: ConversationInput,
) -> std::result::Result<(), String> {
    let (socket, session_id, verifications) = {
        let runtime = state.rlm.lock().await;
        let socket = runtime.sidecar.as_ref().map(|s| s.socket.clone());
        (socket, runtime.sessions.get(&input.conversation_id).map(|session| session.id.clone()), runtime.verifications.clone())
    };
    if let Ok(root) = normalize_workspace_root(&input.workspace_path) {
        rlm_verify::cancel(&app, &verifications, &root.display().to_string(), &input.conversation_id);
    }
    let (Some(socket), Some(session_id)) = (socket, session_id) else { return Ok(()) };
    prime::stop_session(&socket, &session_id).await.map_err(error_to_string)
}

/// Exposes the isolation of an RLM conversation so the UI can show where Prime works.
#[tauri::command]
pub(super) async fn get_rlm_binding(
    state: State<'_, DesktopState>,
    input: ConversationInput,
) -> std::result::Result<Option<claakecode_app::store::RlmBinding>, String> {
    state.store.rlm_binding(&input.conversation_id).map_err(error_to_string)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PythonRuntimeStatus {
    env: prime::PythonEnvStatus,
    /// Prime daemon running (kernels live inside it).
    running: bool,
    /// RLM conversations with a live Prime session (each owns a persistent kernel).
    active_sessions: usize,
    connected_providers: Vec<String>,
}

/// Settings view of the persistent Python used by the RLM chat (one engine: Prime's kernel).
#[tauri::command]
pub(super) async fn get_python_runtime_status(
    state: State<'_, DesktopState>,
) -> std::result::Result<PythonRuntimeStatus, String> {
    let data_root = state.store.path().parent().ok_or("no data dir")?.to_path_buf();
    let env = tokio::task::spawn_blocking(move || prime::inspect_python_env(&data_root.join("prime").join("kernel-venv")))
        .await
        .map_err(|err| err.to_string())?;
    let (socket, sessions, providers) = {
        let runtime = state.rlm.lock().await;
        (runtime.sidecar.as_ref().map(|sidecar| sidecar.socket.clone()), runtime.sessions.len(), runtime.providers.clone())
    };
    let running = match &socket {
        Some(socket) => prime::daemon_alive(socket).await,
        None => false,
    };
    Ok(PythonRuntimeStatus { env, running, active_sessions: if running { sessions } else { 0 }, connected_providers: providers })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct MemoryRef {
    /// "global" or an RLM conversation id.
    scope: String,
    kind: String,
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    content: String,
}

/// Keep or drop the reasoning of messages kept across a compaction, as stored for the real chat.
#[tauri::command]
pub(super) fn get_compaction_reasoning(
    state: State<'_, DesktopState>,
) -> std::result::Result<prime::ReasoningAfterCompaction, String> {
    let root = state.store.path().parent().ok_or("no data dir")?;
    Ok(prime::read_reasoning_after_compaction(&root.join("prime").join("agent")))
}

/// Only called after the user picks it: nothing in the app changes this setting on its own.
#[tauri::command]
pub(super) fn set_compaction_reasoning(
    state: State<'_, DesktopState>, choice: prime::ReasoningAfterCompaction,
) -> std::result::Result<(), String> {
    let root = state.store.path().parent().ok_or("no data dir")?;
    prime::write_reasoning_after_compaction(&root.join("prime").join("agent"), choice).map_err(error_to_string)
}

/// Memory, skills, prompt notes and subagent specs Prime saved: global plus every RLM chat.
#[tauri::command]
pub(super) async fn list_rlm_memories(
    state: State<'_, DesktopState>,
) -> std::result::Result<Vec<claakecode_app::prime_memory::MemoryEntry>, String> {
    use claakecode_app::prime_memory as mem;
    let data_root = state.store.path().parent().ok_or("no data dir")?.to_path_buf();
    let sessions = state.store.rlm_sessions().map_err(error_to_string)?;
    tokio::task::spawn_blocking(move || {
        let mut out = mem::read_entries(&mem::global_dir(&data_root.join("prime").join("agent")), "global", "Global");
        for (id, title, file) in sessions {
            if let Some(dir) = mem::local_dir(std::path::Path::new(&file)) {
                out.extend(mem::read_entries(&dir, &id, &title));
            }
        }
        out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        out
    })
    .await
    .map_err(|err| err.to_string())
}

async fn memory_dir(state: &DesktopState, scope: &str) -> std::result::Result<std::path::PathBuf, String> {
    use claakecode_app::prime_memory as mem;
    if scope == "global" {
        let root = state.store.path().parent().ok_or("no data dir")?;
        return Ok(mem::global_dir(&root.join("prime").join("agent")));
    }
    // Never rewrite a memory file under a running turn: Prime may write it back.
    if state.active_turns.lock().await.contains_key(scope) {
        return Err("A turn is running in this RLM chat: stop it before editing its memory".into());
    }
    let binding = state.store.rlm_binding(scope).map_err(error_to_string)?.ok_or("unknown RLM conversation")?;
    let file = binding.session_path.ok_or("this RLM chat has no saved session yet")?;
    mem::local_dir(std::path::Path::new(&file)).ok_or_else(|| "invalid session path".to_string())
}

#[tauri::command]
pub(super) async fn edit_rlm_memory(
    state: State<'_, DesktopState>,
    input: MemoryRef,
) -> std::result::Result<(), String> {
    use claakecode_app::prime_memory as mem;
    let dir = memory_dir(&state, &input.scope).await?;
    mem::edit_entry(&dir, &input.kind, &input.id, &input.title, &input.content, &mem::now_iso())
        .map_err(error_to_string)
}

#[tauri::command]
pub(super) async fn delete_rlm_memory(
    state: State<'_, DesktopState>,
    input: MemoryRef,
) -> std::result::Result<(), String> {
    let dir = memory_dir(&state, &input.scope).await?;
    claakecode_app::prime_memory::delete_entry(&dir, &input.kind, &input.id).map_err(error_to_string)
}

/// Stops Prime (and every kernel). Sessions reopen from their saved file on the next message.
#[tauri::command]
pub(super) async fn restart_python_runtime(state: State<'_, DesktopState>) -> std::result::Result<(), String> {
    shutdown_rlm(&state.rlm).await;
    Ok(())
}

/// Stops the sidecar; called on app exit so no daemon outlives Claake Code.
pub(super) async fn shutdown_rlm(rlm: &SharedRlm) {
    let _gate = daemon_gate(rlm).await;
    retire_daemon(rlm).await;
}

#[cfg(test)]
mod learning_tests {
    use super::*;

    #[test]
    fn gemini_api_requires_a_key_and_does_not_enable_google_oauth() {
        assert!(prime_provider(GEMINI_API_PROVIDER, &[]).unwrap_err().contains("API key"));
        let credentials = [(PRIME_GEMINI_PROVIDER.into(), prime::PrimeCredential::ApiKey("fake".into()))];
        assert_eq!(prime_provider(GEMINI_API_PROVIDER, &credentials).unwrap(), "google");
        assert!(prime_provider("google", &credentials).is_err());
    }

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn a_failed_token_refresh_never_restarts_the_daemon() {
        let running = ids(&["anthropic", "openai-codex"]);
        let wanted = ids(&["openai-codex"]);
        assert_eq!(daemon_plan(true, &running, &wanted, &ids(&["anthropic"]), false), DaemonPlan::Keep);
        // Signed out for real: the daemon restarts when nothing runs.
        assert_eq!(daemon_plan(true, &running, &wanted, &[], false), DaemonPlan::Restart);
    }

    #[test]
    fn a_provider_added_or_removed_waits_for_a_send_without_active_turn() {
        let running = ids(&["anthropic"]);
        let added = ids(&["anthropic", "openrouter"]);
        assert_eq!(daemon_plan(true, &running, &added, &[], true), DaemonPlan::Keep);
        assert_eq!(daemon_plan(true, &running, &added, &[], false), DaemonPlan::Restart);
        assert_eq!(daemon_plan(true, &added, &running, &[], true), DaemonPlan::Keep);
        assert_eq!(daemon_plan(true, &added, &running, &[], false), DaemonPlan::Restart);
        assert_eq!(daemon_plan(true, &running, &running, &[], true), DaemonPlan::Keep);
    }

    #[test]
    fn a_dead_daemon_is_restarted_even_when_turns_look_active() {
        let running = ids(&["anthropic"]);
        assert_eq!(daemon_plan(false, &running, &running, &[], true), DaemonPlan::Restart);
    }

    #[test]
    fn a_changed_file_in_ask_or_plan_mode_is_reported_with_at_most_ten_names() {
        assert_eq!(read_only_mode_name(Some(AgentModeInput::Ask)), Some("Ask"));
        assert_eq!(read_only_mode_name(Some(AgentModeInput::Plan)), Some("Plan"));
        assert_eq!(read_only_mode_name(Some(AgentModeInput::Goal)), None);
        assert_eq!(read_only_mode_name(None), None);
        assert_eq!(mode_change_notice("Ask", &[]), None);
        let few = mode_change_notice("Ask", &ids(&["a.rs", "b.rs"])).unwrap();
        assert!(few.starts_with("The agent changed files in Ask mode: a.rs, b.rs.") && few.contains("not a lock"));
        let many: Vec<String> = (0..13).map(|n| format!("f{n}.rs")).collect();
        let notice = mode_change_notice("Plan", &many).unwrap();
        assert!(notice.contains("f9.rs") && !notice.contains("f10.rs") && notice.contains("and 3 more"));
    }

    #[test]
    fn prime_session_names_distinguish_conversations() {
        assert_eq!(rlm_prime_session_name("first"), "claakecode-rlm-first");
        assert_ne!(rlm_prime_session_name("first"), rlm_prime_session_name("second"));
    }

    #[test]
    fn rlm_append_prompt_respects_learning_switch() {
        let root = std::path::Path::new("/nonexistent");
        let skills = claakecode_app::skill::SkillSettings::default();
        let off = rlm_append_prompt(root, &skills, false, false, Some("<validated_lessons>\n- x: y\n</validated_lessons>"));
        assert!(!off.contains("continual-harness policy"));
        assert!(off.contains("Memory is disabled") && !off.contains("validated_lessons"));
        let on = rlm_append_prompt(root, &skills, false, true, Some("<validated_lessons>\n- x: y\n</validated_lessons>"));
        assert!(on.contains("continual-harness policy") && on.contains("validated_lessons"));
    }

    #[test]
    fn rlm_turn_prompt_carries_learning_switch() {
        let block = "<validated_lessons>new</validated_lessons>";
        let on = turn_prompt("salut", true, &LessonsUpdate::Replace(block.into()));
        assert!(on.contains("learning is enabled") && on.contains("new"));
        let off = turn_prompt("salut", false, &LessonsUpdate::Replace("must not appear".into()));
        assert!(!off.contains("must not appear"));
        assert!(off.starts_with("[Claake: memory is disabled"));
        assert!(off.ends_with("\n\nsalut"));
        assert_eq!(turn_prompt("salut", true, &LessonsUpdate::Unchanged), "salut");
        assert!(!turn_prompt("salut", true, &LessonsUpdate::Unchanged).contains("No Claake lessons"));
    }

    #[test]
    fn lessons_are_sent_only_when_their_content_changed() {
        let block = "<validated_lessons>\n- a: b\n</validated_lessons>";
        assert_eq!(lessons_update(None, None), LessonsUpdate::Unchanged);
        assert_eq!(lessons_update(None, Some(block)), LessonsUpdate::Replace(block.into()));
        assert_eq!(lessons_update(Some(lessons_hash(block)), Some(block)), LessonsUpdate::Unchanged);
        assert_eq!(lessons_update(Some(lessons_hash(block)), Some("other")), LessonsUpdate::Replace("other".into()));
        assert_eq!(lessons_update(Some(lessons_hash(block)), None), LessonsUpdate::Clear);
    }

    #[test]
    fn the_party_block_is_the_note_when_party_is_in_use_then_the_digest() {
        let digest = "<party_context untrusted=\"true\">\nMembers: @alice\n</party_context>".to_string();
        assert_eq!(party_turn_block(None, None), None);
        assert_eq!(party_turn_block(None, Some(digest.clone())), Some(digest.clone()));
        let both = party_turn_block(Some("bridge note".into()), Some(digest)).unwrap();
        assert!(both.starts_with("bridge note\n\n<party_context"));
    }

    #[test]
    fn rlm_turn_prompt_carries_bounded_party_context() {
        let digest = "<party_context untrusted=\"true\">\nMembers: @alice(rlm:party/auth/alice)\n</party_context>";
        let with_party = turn_prompt_with_party("code auth", true, &LessonsUpdate::Unchanged, Some(digest));
        assert!(with_party.starts_with("<party_context untrusted=\"true\">"));
        assert!(with_party.ends_with("\n\ncode auth"));
        let without_party = turn_prompt_with_party("code auth", true, &LessonsUpdate::Unchanged, None);
        assert!(!without_party.contains("<party_context"));
    }
}

#[cfg(all(test, unix))]
#[path = "rlm_daemon_tests.rs"]
mod daemon_tests;
