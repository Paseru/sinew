use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use claakecode_core::{ChatMessage, ModelRef, Part, Role, ToolDescriptor};
use directories::ProjectDirs;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Deserialize, Deserializer, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::agent::AgentMode;
use crate::bash::active_shell_display_name;
use crate::database::{DatabaseActivityEntry, DatabaseSettings, DatabaseSourceSecrets};
use crate::mcp::McpSettings;
use crate::prod::{
    prod_token_preview, redact_prod_secret_text, validate_prod_provider_id, validate_prod_token,
    ProdProviderSecretState, ProdSettings, PROD_PROVIDER_IDS,
};
use crate::skill::SkillSettings;
use crate::subagent::SubAgentSettings;
use crate::todo::TodoListState;
use crate::tool_names;
use crate::tool_run::TurnCheckpoint;
use crate::workspace::{workspace_info, WorkspaceInfo};

const DEFAULT_CONVERSATION_TITLE: &str = "New conversation";
const MODE_MODEL_SETTINGS_KEY: &str = "mode_model_settings";
const MCP_SETTINGS_KEY: &str = "mcp_settings";
const SUB_AGENT_SETTINGS_KEY: &str = "sub_agent_settings";
const TOOL_SETTINGS_KEY: &str = "tool_settings";
const SKILL_SETTINGS_KEY: &str = "skill_settings";
const DATABASE_SETTINGS_KEY: &str = "database_settings";
const DATABASE_ACTIVITY_KEY: &str = "database_activity";
const DATABASE_ACTIVITY_LIMIT_PER_SOURCE: i64 = 500;

/// Signalled after each activity insert so the desktop shell can tell the UI to refresh.
pub static DATABASE_ACTIVITY_CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();
const PROD_SETTINGS_KEY: &str = "prod_settings";
const OPENROUTER_MODELS_KEY: &str = "openrouter_models";
const MISTRAL_MODELS_KEY: &str = "mistral_models";
const MODEL_CATALOG_KEY: &str = "model_catalog";
const HIDDEN_TOOL_SETTING_NAMES: &[&str] = &["skill"];

pub const DEFAULT_PLAN_MODE_PROMPT: &str = r#"You are in Plan mode.

Rules:
- Build understanding by reading/searching/running diagnostic shell commands as needed.
- Do not edit workspace files.
- You must keep the user in a Question loop until the user explicitly clicks "Send and stop questions".
- If the user message does not contain <plan_mode_control action="stop_questions">, your turn must end by calling the Question tool. Do not write the final plan yet.
- After each normal answer to a Question, inspect/explore more if needed, then ask the next Question.
- If you have no remaining substantive question, ask the user to confirm that you should create the plan now. Still use the Question tool.
- Only when the user message contains <plan_mode_control action="stop_questions">, stop asking questions and write the complete plan now.
- When the plan is ready, respond with only the Markdown plan. Do not implement it.

STRICTLY FORBIDDEN:
- Low-level implementation details: code snippets, file paths/structures, function/variable names, or shell commands.

REQUIRED:
- All specific technologies, design choices, and parameters agreed upon during brainstorming. Do not invent extra components or options not discussed.

Focus on WHAT the system should do and how components behave, not HOW the code is written. Keep it clear and aligned with the discussed scope.

You may include Mermaid diagrams (in ```mermaid fenced blocks) when a flow, decision tree, sequence, or set of relationships would be clearer as a picture than as prose. Keep diagram labels at the same level of abstraction as the rest of the plan: describe intent and behavior, not files, functions, or implementation details."#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
    pub updated_at_ms: i64,
    /// `classic` (default for every pre-existing conversation) or `rlm`.
    pub harness: String,
}

pub const HARNESS_CLASSIC: &str = "classic";
pub const HARNESS_RLM: &str = "rlm";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RlmBinding {
    pub worktree_path: String,
    /// Prime session file, used to reopen the transcript after a daemon restart.
    pub session_path: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TurnCheckpointRecord {
    pub history_index: usize,
    pub checkpoint: TurnCheckpoint,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedConversation {
    pub id: String,
    pub workspace_id: String,
    pub title: String,
    pub model: ModelRef,
    pub mode_model_settings: ModeModelSettings,
    pub system_prompt: String,
    pub todo_list: TodoListState,
    pub plan_workflow: PlanWorkflowState,
    pub goal_workflow: GoalWorkflowState,
    pub history: Vec<ChatMessage>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModeModelSettings {
    pub act: ModelRef,
    pub ask: ModelRef,
    pub plan: ModelRef,
    pub goal: ModelRef,
}

impl ModeModelSettings {
    pub fn new(default_model: &ModelRef) -> Self {
        Self {
            act: default_model.clone(),
            ask: default_model.clone(),
            plan: default_model.clone(),
            goal: default_model.clone(),
        }
    }

    pub fn get(&self, mode: AgentMode) -> &ModelRef {
        match mode {
            AgentMode::Act => &self.act,
            AgentMode::Ask => &self.ask,
            AgentMode::Plan => &self.plan,
            AgentMode::Goal => &self.goal,
        }
    }

    pub fn set(&mut self, mode: AgentMode, model: ModelRef) {
        match mode {
            AgentMode::Act => self.act = model,
            AgentMode::Ask => self.ask = model,
            AgentMode::Plan => self.plan = model,
            AgentMode::Goal => self.goal = model,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawModeModelSettings {
    act: ModelRef,
    #[serde(default)]
    ask: Option<ModelRef>,
    plan: ModelRef,
    #[serde(default)]
    goal: Option<ModelRef>,
}

impl<'de> Deserialize<'de> for ModeModelSettings {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = RawModeModelSettings::deserialize(deserializer)?;
        Ok(Self {
            ask: raw.ask.unwrap_or_else(|| raw.act.clone()),
            goal: raw.goal.unwrap_or_else(|| raw.act.clone()),
            act: raw.act,
            plan: raw.plan,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanArtifactState {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub absolute_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
#[derive(Default)]
pub enum PlanWorkflowState {
    #[default]
    Idle,
    PlanningQuestions,
    PlanReady {
        artifact: PlanArtifactState,
    },
}

fn is_zero_u32(value: &u32) -> bool {
    *value == 0
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
#[derive(Default)]
pub enum GoalWorkflowState {
    #[default]
    Idle,
    Active {
        objective: String,
        started_at_ms: i64,
        updated_at_ms: i64,
        /// Consecutive goal turns that ended without any tool call.
        #[serde(default, skip_serializing_if = "is_zero_u32")]
        idle_turns: u32,
    },
    Paused {
        objective: String,
        started_at_ms: i64,
        updated_at_ms: i64,
    },
    Complete {
        objective: String,
        started_at_ms: i64,
        completed_at_ms: i64,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBootstrap {
    pub workspace: WorkspaceInfo,
    pub conversations: Vec<ConversationSummary>,
    pub active_conversation: SavedConversation,
    pub mode_model_settings: ModeModelSettings,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSettings {
    #[serde(default)]
    pub tools: Vec<ToolConfig>,
    #[serde(default)]
    pub plan_mode_prompt: String,
    #[serde(default)]
    pub image_provider: ImageProvider,
    #[serde(default)]
    pub openai_image_use_subscription: bool,
    #[serde(default)]
    pub openai_image_api_key: String,
    #[serde(default)]
    pub nano_banana_api_key: String,
    #[serde(default)]
    pub web_search_provider: WebSearchProvider,
    #[serde(default)]
    pub linkup_api_key: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImageProvider {
    #[default]
    #[serde(rename = "gptImage2")]
    GptImage2,
    #[serde(rename = "nanoBanana2")]
    NanoBanana2,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum WebSearchProvider {
    #[serde(rename = "linkup")]
    LinkUp,
    #[default]
    #[serde(rename = "classic")]
    Classic,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolConfig {
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub description_override: bool,
    #[serde(default, skip_serializing)]
    pub default_description: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub require_approval: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSettingsView {
    pub tools: Vec<ToolConfigView>,
    pub plan_mode_prompt: String,
    pub default_plan_mode_prompt: String,
    pub image_provider: ImageProvider,
    pub openai_image_use_subscription: bool,
    pub openai_image_api_key: String,
    pub nano_banana_api_key: String,
    pub web_search_provider: WebSearchProvider,
    pub linkup_api_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenRouterModelRecord {
    pub id: String,
    pub name: String,
    pub context_window: u32,
    pub max_output_tokens: u32,
    #[serde(default)]
    pub supports_images: bool,
    #[serde(default)]
    pub supports_thinking: bool,
    #[serde(default = "default_enabled")]
    pub supports_tools: bool,
    #[serde(default)]
    pub added_at_ms: i64,
}

impl OpenRouterModelRecord {
    pub fn normalized(mut self) -> Option<Self> {
        self.id = self.id.trim().to_string();
        self.name = self.name.trim().to_string();
        if self.id.is_empty() {
            return None;
        }
        if self.name.is_empty() {
            self.name = self.id.clone();
        }
        self.context_window = self.context_window.max(1);
        self.max_output_tokens = self.max_output_tokens.max(1).min(self.context_window);
        if self.added_at_ms <= 0 {
            self.added_at_ms = now_ms();
        }
        Some(self)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MistralModelRecord {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub context_window: u32,
    pub max_output_tokens: u32,
    #[serde(default)]
    pub supports_images: bool,
    #[serde(default = "default_enabled")]
    pub supports_tools: bool,
    #[serde(default)]
    pub deprecated: bool,
    #[serde(default)]
    pub added_at_ms: i64,
}

impl MistralModelRecord {
    pub fn normalized(mut self) -> Option<Self> {
        self.id = self.id.trim().to_string();
        self.name = self.name.trim().to_string();
        if self.id.is_empty() {
            return None;
        }
        if self.name.is_empty() {
            self.name = self.id.clone();
        }
        self.context_window = self.context_window.max(1);
        self.max_output_tokens = self.max_output_tokens.max(1).min(self.context_window);
        if self.added_at_ms <= 0 {
            self.added_at_ms = now_ms();
        }
        Some(self)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolConfigView {
    pub name: String,
    pub display_name: String,
    pub description: String,
    pub default_description: String,
    pub enabled: bool,
    pub require_approval: bool,
}

impl ToolSettings {
    pub fn normalized(mut self) -> Self {
        let mut seen = HashSet::new();
        self.plan_mode_prompt = normalize_plan_mode_prompt(&self.plan_mode_prompt);
        self.openai_image_api_key = self.openai_image_api_key.trim().to_string();
        self.nano_banana_api_key = self.nano_banana_api_key.trim().to_string();
        self.linkup_api_key = self.linkup_api_key.trim().to_string();
        self.tools = self
            .tools
            .into_iter()
            .filter_map(|mut tool| {
                tool.name = tool_names::canonical_tool_name(tool.name.trim()).to_string();
                if tool.name.is_empty()
                    || HIDDEN_TOOL_SETTING_NAMES.contains(&tool.name.as_str())
                    || !seen.insert(tool.name.clone())
                {
                    return None;
                }
                tool.default_description.clear();
                if !tool.description_override {
                    tool.description.clear();
                }
                Some(tool)
            })
            .collect();
        self
    }

    pub fn normalized_for_catalog(mut self, catalog: &[ToolDescriptor]) -> Self {
        let defaults = catalog
            .iter()
            .map(|descriptor| (descriptor.name.as_str(), descriptor.description.as_str()))
            .collect::<HashMap<_, _>>();

        for tool in &mut self.tools {
            let canonical_name = tool_names::canonical_tool_name(tool.name.trim()).to_string();
            tool.name = canonical_name.clone();
            if let Some(default_description) =
                defaults.get(canonical_name.as_str()).copied().or_else(|| {
                    (!tool.default_description.is_empty())
                        .then_some(tool.default_description.as_str())
                })
            {
                tool.description_override = tool.description != default_description;
            }
        }

        self.normalized()
    }

    pub fn apply_to_descriptors(&self, descriptors: Vec<ToolDescriptor>) -> Vec<ToolDescriptor> {
        let by_name = self
            .tools
            .iter()
            .map(|tool| (tool.name.as_str(), tool))
            .collect::<HashMap<_, _>>();

        descriptors
            .into_iter()
            .filter_map(|mut descriptor| {
                let setting = by_name.get(descriptor.name.as_str());
                let enabled = setting
                    .map(|tool| tool.enabled)
                    .unwrap_or_else(|| default_tool_enabled(&descriptor.name));
                if !enabled {
                    return None;
                }
                if let Some(setting) = setting.filter(|tool| tool.description_override) {
                    descriptor.description = setting.description.clone();
                }
                Some(descriptor)
            })
            .collect()
    }

    pub fn plan_mode_prompt(&self) -> &str {
        let prompt = self.plan_mode_prompt.trim();
        if prompt.is_empty() {
            DEFAULT_PLAN_MODE_PROMPT
        } else {
            prompt
        }
    }

    pub fn is_enabled(&self, name: &str) -> bool {
        self.tools
            .iter()
            .find(|tool| tool.name == tool_names::canonical_tool_name(name))
            .map(|tool| tool.enabled)
            .unwrap_or_else(|| default_tool_enabled(tool_names::canonical_tool_name(name)))
    }

    pub fn requires_approval(&self, name: &str) -> bool {
        let name = tool_names::canonical_tool_name(name);
        self.tools
            .iter()
            .find(|tool| tool.name == name)
            .map(|tool| tool.require_approval)
            .unwrap_or(false)
    }

    pub fn openai_image_api_key(&self) -> Option<String> {
        let key = self.openai_image_api_key.trim();
        if key.is_empty() {
            None
        } else {
            Some(key.to_string())
        }
    }

    pub fn nano_banana_api_key(&self) -> Option<String> {
        let key = self.nano_banana_api_key.trim();
        if key.is_empty() {
            None
        } else {
            Some(key.to_string())
        }
    }

    pub fn linkup_api_key(&self) -> Option<String> {
        let key = self.linkup_api_key.trim();
        if key.is_empty() {
            None
        } else {
            Some(key.to_string())
        }
    }
}

fn normalize_plan_mode_prompt(value: &str) -> String {
    let prompt = value.trim();
    if prompt.is_empty() || prompt == DEFAULT_PLAN_MODE_PROMPT.trim() {
        String::new()
    } else {
        prompt.to_string()
    }
}

pub fn tool_settings_view(settings: &ToolSettings, catalog: &[ToolDescriptor]) -> ToolSettingsView {
    let by_name = settings
        .tools
        .iter()
        .map(|tool| (tool.name.as_str(), tool))
        .collect::<HashMap<_, _>>();
    let mut seen = HashSet::new();

    ToolSettingsView {
        plan_mode_prompt: settings.plan_mode_prompt().to_string(),
        default_plan_mode_prompt: DEFAULT_PLAN_MODE_PROMPT.to_string(),
        image_provider: settings.image_provider,
        openai_image_use_subscription: settings.openai_image_use_subscription,
        openai_image_api_key: settings.openai_image_api_key.clone(),
        nano_banana_api_key: settings.nano_banana_api_key.clone(),
        web_search_provider: settings.web_search_provider,
        linkup_api_key: settings.linkup_api_key.clone(),
        tools: catalog
            .iter()
            .filter_map(|descriptor| {
                if !seen.insert(descriptor.name.clone()) {
                    return None;
                }
                let setting = by_name.get(descriptor.name.as_str());
                Some(ToolConfigView {
                    name: descriptor.name.clone(),
                    display_name: tool_display_name(&descriptor.name),
                    description: setting
                        .filter(|tool| tool.description_override)
                        .map(|tool| tool.description.clone())
                        .unwrap_or_else(|| descriptor.description.clone()),
                    default_description: descriptor.description.clone(),
                    enabled: setting
                        .map(|tool| tool.enabled)
                        .unwrap_or_else(|| default_tool_enabled(&descriptor.name)),
                    require_approval: setting.map(|tool| tool.require_approval).unwrap_or(false),
                })
            })
            .collect(),
    }
}

fn tool_display_name(name: &str) -> String {
    match name {
        "bash" => active_shell_display_name().to_string(),
        "bash_input" => format!("{} input", active_shell_display_name()),
        "python" => "Python".to_string(),
        _ => default_tool_display_name(name),
    }
}

fn default_tool_display_name(name: &str) -> String {
    match name {
        "read" => "Read".to_string(),
        "python" => "Python".to_string(),
        "edit_file" => "Edit file".to_string(),
        "write_file" => "Write file".to_string(),
        "glob" => "Glob".to_string(),
        "grep" => "Grep".to_string(),
        "web_search" => "Web search".to_string(),
        "web_fetch" => "Web fetch".to_string(),
        "create_image" => "Create image".to_string(),
        "read_document" => "Read document".to_string(),
        "search_papers" => "Search papers".to_string(),
        "read_paper" => "Read paper".to_string(),
        "plan_request" => "Plan request".to_string(),
        "create_document" => "Create document".to_string(),
        "database_list_sources" => "List database sources".to_string(),
        "database_describe_schema" => "Describe database schema".to_string(),
        "database_execute_query" => "Execute database query".to_string(),
        "question" => "Question".to_string(),
        "todo_list" => "To-do list".to_string(),
        "load_mcp_tool" => "Load MCP tool".to_string(),
        "skill" => "Load skill".to_string(),
        "team_run" => "Team run".to_string(),
        "team_status" => "Team status".to_string(),
        "team_stop" => "Team stop".to_string(),
        "send_message" => "Send message".to_string(),
        "clean_context" => "Clean context".to_string(),
        "update_goal" => "Update goal".to_string(),
        "context_compaction" => "Compact context".to_string(),
        _ => humanize_tool_name(name),
    }
}

fn humanize_tool_name(name: &str) -> String {
    let mut out = String::new();
    let mut previous_was_separator = true;
    let mut previous_was_lowercase = false;

    for ch in name.chars() {
        if ch == '_' || ch == '-' || ch.is_whitespace() {
            if !out.ends_with(' ') && !out.is_empty() {
                out.push(' ');
            }
            previous_was_separator = true;
            previous_was_lowercase = false;
            continue;
        }
        if ch.is_uppercase() && previous_was_lowercase && !out.ends_with(' ') {
            out.push(' ');
        }
        if previous_was_separator {
            out.extend(ch.to_uppercase());
        } else {
            out.extend(ch.to_lowercase());
        }
        previous_was_separator = false;
        previous_was_lowercase = ch.is_lowercase();
    }

    let trimmed = out.trim();
    if trimmed.is_empty() {
        name.to_string()
    } else {
        trimmed.to_string()
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredProdSecrets {
    #[serde(default)]
    provider: String,
    #[serde(default)]
    auth_mode: String,
    #[serde(default)]
    tokens: HashMap<String, StoredProdProviderToken>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredProdProviderToken {
    #[serde(default)]
    token: String,
    #[serde(default)]
    updated_at_ms: i64,
}

impl StoredProdSecrets {
    fn normalized(mut self) -> Self {
        self.provider = "prod".into();
        self.auth_mode = "provider_tokens".into();
        self.tokens = self
            .tokens
            .into_iter()
            .filter_map(|(provider_id, record)| {
                let provider_id = validate_prod_provider_id(&provider_id).ok()?;
                let token = record.token.trim().to_string();
                if token.is_empty() {
                    return None;
                }
                Some((
                    provider_id,
                    StoredProdProviderToken {
                        token,
                        updated_at_ms: record.updated_at_ms.max(0),
                    },
                ))
            })
            .collect();
        self
    }

    fn secret_states(&self) -> Vec<ProdProviderSecretState> {
        PROD_PROVIDER_IDS
            .iter()
            .map(|provider_id| {
                self.tokens
                    .get(*provider_id)
                    .map(|record| {
                        ProdProviderSecretState::from_token(
                            provider_id,
                            &record.token,
                            record.updated_at_ms,
                        )
                    })
                    .unwrap_or_else(|| ProdProviderSecretState::absent(provider_id))
            })
            .collect()
    }

    fn secret_values(&self) -> Vec<String> {
        self.tokens
            .values()
            .map(|record| record.token.trim())
            .filter(|token| !token.is_empty())
            .map(str::to_string)
            .collect()
    }

    fn is_empty(&self) -> bool {
        self.tokens.is_empty()
    }
}

const DB_FILE: &str = "desktop-state.sqlite3";
const SCHEMA_VERSION: i64 = 14;
const KEPT_BACKUPS: usize = 2;

#[derive(Debug, Clone)]
pub struct AppStore {
    path: PathBuf,
}

impl AppStore {
    pub fn open_default() -> Result<Self> {
        let dirs = ProjectDirs::from("dev", "williampeynichou", "claakecode")
            .context("unable to resolve local data directory")?;
        std::fs::create_dir_all(dirs.data_local_dir())
            .context("unable to create local data directory")?;

        let store = Self {
            path: dirs.data_local_dir().join(DB_FILE),
        };
        store.migrate()?;
        Ok(store)
    }

    /// Directory that holds the database, its backups and the logs.
    pub fn default_data_dir() -> Result<PathBuf> {
        let dirs = ProjectDirs::from("dev", "williampeynichou", "claakecode")
            .context("unable to resolve local data directory")?;
        Ok(dirs.data_local_dir().to_path_buf())
    }

    /// Path of the database file `open_default` uses.
    pub fn default_db_path() -> Result<PathBuf> {
        Ok(Self::default_data_dir()?.join(DB_FILE))
    }

    /// Most recent pre-migration backup of the database at `db`, if any.
    pub fn latest_backup(db: &Path) -> Option<PathBuf> {
        list_backups(db).into_iter().next().map(|(_, path)| path)
    }

    /// Build an in-memory store backed by a unique temporary SQLite file.
    /// Intended for tests only.
    pub fn in_memory() -> Result<Self> {
        // A counter, not just the clock: parallel tests in the same millisecond shared a file
        // and raced on migrations.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir();
        let unique = format!(
            "claakecode-test-{}-{}-{}.sqlite3",
            std::process::id(),
            now_ms(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let store = Self {
            path: dir.join(unique),
        };
        store.migrate()?;
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn bootstrap_workspace(
        &self,
        workspace_root: &Path,
        default_model: &ModelRef,
        default_system: &str,
    ) -> Result<WorkspaceBootstrap> {
        let workspace_id = workspace_root.display().to_string();
        let mode_model_settings = self.load_mode_model_settings(default_model)?;
        let mut conversations = self.list_conversations(&workspace_id)?;
        let active_conversation = if let Some(first) = conversations.first() {
            self.load_conversation(&workspace_id, &first.id)?
                .context("conversation listed in index but missing from store")?
        } else {
            let created = self.create_conversation(&workspace_id, default_model, default_system)?;
            conversations = self.list_conversations(&workspace_id)?;
            created
        };

        Ok(WorkspaceBootstrap {
            workspace: workspace_info(workspace_root),
            conversations,
            active_conversation,
            mode_model_settings,
        })
    }

    pub fn create_conversation(
        &self,
        workspace_id: &str,
        default_model: &ModelRef,
        default_system: &str,
    ) -> Result<SavedConversation> {
        let id = Uuid::new_v4().to_string();
        let now = now_ms();
        let title = DEFAULT_CONVERSATION_TITLE.to_string();
        let todo_list = TodoListState::default();
        let todo_list_json = serde_json::to_string(&todo_list)?;
        let plan_workflow = PlanWorkflowState::default();
        let plan_workflow_json = serde_json::to_string(&plan_workflow)?;
        let goal_workflow = GoalWorkflowState::default();
        let goal_workflow_json = serde_json::to_string(&goal_workflow)?;
        let mode_model_settings = self.load_mode_model_settings(default_model)?;
        let conversation_model = mode_model_settings.act.clone();
        let mode_model_settings_json = serde_json::to_string(&mode_model_settings)?;
        let conn = self.connection()?;
        conn.execute(
            "insert into conversations (id, workspace_id, title, title_initialized, model_json, mode_model_settings_json, system_prompt, todo_list_json, plan_workflow_json, goal_workflow_json, created_at_ms, updated_at_ms)
             values (?1, ?2, ?3, 0, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                &id,
                workspace_id,
                &title,
                serde_json::to_string(&conversation_model)?,
                mode_model_settings_json,
                default_system,
                todo_list_json,
                plan_workflow_json,
                goal_workflow_json,
                now,
                now,
            ],
        )
        .context("unable to insert conversation")?;

        Ok(SavedConversation {
            id,
            workspace_id: workspace_id.to_string(),
            title,
            model: conversation_model,
            mode_model_settings,
            system_prompt: default_system.to_string(),
            todo_list,
            plan_workflow,
            goal_workflow,
            history: Vec::new(),
        })
    }

    /// Harness is immutable after creation: no conversion between classic and RLM.
    pub fn create_rlm_conversation(
        &self,
        workspace_id: &str,
        default_model: &ModelRef,
        default_system: &str,
    ) -> Result<SavedConversation> {
        let conversation = self.create_conversation(workspace_id, default_model, default_system)?;
        self.connection()?
            .execute(
                "update conversations set harness = ?1 where id = ?2",
                params![HARNESS_RLM, &conversation.id],
            )
            .context("unable to mark conversation as rlm")?;
        Ok(conversation)
    }

    /// Binds an RLM conversation to its isolated worktree. Set once, at creation.
    pub fn set_rlm_worktree(&self, conversation_id: &str, worktree_path: &str) -> Result<()> {
        self.connection()?
            .execute(
                "insert into rlm_bindings (conversation_id, worktree_path) values (?1, ?2)
                 on conflict(conversation_id) do update set worktree_path = excluded.worktree_path",
                params![conversation_id, worktree_path],
            )
            .context("unable to bind rlm worktree")?;
        Ok(())
    }

    /// Persists the Prime session file so a reopened conversation resumes the same session.
    pub fn set_rlm_session(&self, conversation_id: &str, session_path: Option<&str>) -> Result<()> {
        self.connection()?
            .execute(
                "update rlm_bindings set session_path = ?2 where conversation_id = ?1",
                params![conversation_id, session_path],
            )
            .context("unable to bind rlm session")?;
        Ok(())
    }

    /// Every RLM conversation with a saved Prime session: (id, title, session file).
    pub fn rlm_sessions(&self) -> Result<Vec<(String, String, String)>> {
        let conn = self.connection()?;
        let mut stmt = conn
            .prepare(
                "select b.conversation_id, c.title, b.session_path from rlm_bindings b \
                 join conversations c on c.id = b.conversation_id where b.session_path is not null",
            )
            .context("unable to list rlm sessions")?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .context("unable to list rlm sessions")?
            .collect::<std::result::Result<Vec<_>, _>>()
            .context("unable to read rlm sessions")?;
        Ok(rows)
    }

    pub fn rlm_binding(&self, conversation_id: &str) -> Result<Option<RlmBinding>> {
        self.connection()?
            .query_row(
                "select worktree_path, session_path from rlm_bindings where conversation_id = ?1",
                params![conversation_id],
                |row| Ok(RlmBinding { worktree_path: row.get(0)?, session_path: row.get(1)? }),
            )
            .optional()
            .context("unable to load rlm binding")
    }

    /// Unknown conversations are `None`; callers must not assume classic for them.
    pub fn conversation_harness(&self, id: &str) -> Result<Option<String>> {
        self.connection()?
            .query_row("select harness from conversations where id = ?1", params![id], |row| row.get(0))
            .optional()
            .context("unable to load conversation harness")
    }

    pub fn list_conversations(&self, workspace_id: &str) -> Result<Vec<ConversationSummary>> {
        let conn = self.connection()?;
        let mut statement = conn
            .prepare(
                "select id, title, updated_at_ms, harness from conversations
                 where workspace_id = ?1
                 order by updated_at_ms desc",
            )
            .context("unable to prepare conversation list query")?;

        let rows = statement
            .query_map(params![workspace_id], |row| {
                Ok(ConversationSummary {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    updated_at_ms: row.get(2)?,
                    harness: row.get(3)?,
                })
            })
            .context("unable to read conversation list")?;

        let mut conversations = Vec::new();
        for row in rows {
            conversations.push(row.context("bad conversation row")?);
        }
        Ok(conversations)
    }

    pub fn load_conversation(
        &self,
        workspace_id: &str,
        id: &str,
    ) -> Result<Option<SavedConversation>> {
        let conn = self.connection()?;
        let conversation = conn
            .query_row(
                "select title, model_json, system_prompt, todo_list_json, plan_workflow_json, mode_model_settings_json, goal_workflow_json from conversations where workspace_id = ?1 and id = ?2",
                params![workspace_id, id],
                |row| {
                    let model_json: String = row.get(1)?;
                    let todo_list_json: String = row.get(3)?;
                    let plan_workflow_json: String = row.get(4)?;
                    let mode_model_settings_json: Option<String> = row.get(5)?;
                    let goal_workflow_json: String = row.get(6)?;
                    let model = serde_json::from_str::<ModelRef>(&model_json).map_err(|err| {
                        rusqlite::Error::FromSqlConversionFailure(
                            1,
                            rusqlite::types::Type::Text,
                            Box::new(err),
                        )
                    })?;
                    let mode_model_settings = mode_model_settings_json
                        .and_then(|json| serde_json::from_str::<ModeModelSettings>(&json).ok())
                        .unwrap_or_else(|| ModeModelSettings::new(&model));
                    let mut todo_list = serde_json::from_str::<TodoListState>(&todo_list_json)
                        .unwrap_or_default();
                    todo_list.normalize();
                    Ok((
                        row.get::<_, String>(0)?,
                        model,
                        mode_model_settings,
                        row.get::<_, String>(2)?,
                        todo_list,
                        serde_json::from_str::<PlanWorkflowState>(&plan_workflow_json)
                            .unwrap_or_default(),
                        serde_json::from_str::<GoalWorkflowState>(&goal_workflow_json)
                            .unwrap_or_default(),
                    ))
                },
            )
            .optional()
            .context("unable to load conversation metadata")?;

        let Some((
            title,
            model,
            mode_model_settings,
            system_prompt,
            todo_list,
            plan_workflow,
            goal_workflow,
        )) = conversation
        else {
            return Ok(None);
        };

        let mut statement = conn
            .prepare(
                "select message_json from messages
                 where conversation_id = ?1
                 order by ordinal asc",
            )
            .context("unable to prepare message query")?;
        let rows = statement
            .query_map(params![id], |row| {
                let message_json: String = row.get(0)?;
                serde_json::from_str::<ChatMessage>(&message_json).map_err(|err| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(err),
                    )
                })
            })
            .context("unable to read stored messages")?;

        let mut history = Vec::new();
        for row in rows {
            history.push(row.context("bad stored message")?);
        }

        Ok(Some(SavedConversation {
            id: id.to_string(),
            workspace_id: workspace_id.to_string(),
            title,
            model,
            mode_model_settings,
            system_prompt,
            todo_list,
            plan_workflow,
            goal_workflow,
            history,
        }))
    }

    pub fn save_conversation(&self, conversation: &SavedConversation) -> Result<()> {
        let now = now_ms();
        let mut todo_list = conversation.todo_list.clone();
        todo_list.normalize();
        let todo_list_json = serde_json::to_string(&todo_list)?;
        let plan_workflow_json = serde_json::to_string(&conversation.plan_workflow)?;
        let goal_workflow_json = serde_json::to_string(&conversation.goal_workflow)?;
        let mode_model_settings_json = serde_json::to_string(&conversation.mode_model_settings)?;
        let mut conn = self.connection()?;
        let tx = conn
            .transaction()
            .context("unable to open sqlite transaction")?;
        let current_title_state =
            load_conversation_title_state(&tx, &conversation.workspace_id, &conversation.id)?;
        let title_state = resolve_title_for_save(
            current_title_state.as_ref(),
            &conversation.title,
            &conversation.history,
        );

        tx.execute(
            "update conversations
             set title = ?2, model_json = ?3, system_prompt = ?4, updated_at_ms = ?5, todo_list_json = ?6, plan_workflow_json = ?7, mode_model_settings_json = ?8, goal_workflow_json = ?9, title_initialized = ?10
             where id = ?1 and workspace_id = ?11",
            params![
                &conversation.id,
                &title_state.title,
                serde_json::to_string(&conversation.model)?,
                &conversation.system_prompt,
                now,
                todo_list_json,
                plan_workflow_json,
                mode_model_settings_json,
                goal_workflow_json,
                title_state.initialized as i64,
                &conversation.workspace_id,
            ],
        )
        .context("unable to update conversation")?;

        tx.execute(
            "delete from messages where conversation_id = ?1",
            params![&conversation.id],
        )
        .context("unable to clear previous conversation messages")?;

        for (ordinal, message) in conversation.history.iter().enumerate() {
            tx.execute(
                "insert into messages (conversation_id, ordinal, message_json) values (?1, ?2, ?3)",
                params![
                    &conversation.id,
                    ordinal as i64,
                    serde_json::to_string(message)?
                ],
            )
            .context("unable to write conversation message")?;
        }

        tx.commit()
            .context("unable to commit conversation transaction")?;
        Ok(())
    }

    pub fn save_conversation_and_mode_model_settings(
        &self,
        conversation: &SavedConversation,
        settings: &ModeModelSettings,
    ) -> Result<()> {
        let now = now_ms();
        let mut todo_list = conversation.todo_list.clone();
        todo_list.normalize();
        let todo_list_json = serde_json::to_string(&todo_list)?;
        let plan_workflow_json = serde_json::to_string(&conversation.plan_workflow)?;
        let goal_workflow_json = serde_json::to_string(&conversation.goal_workflow)?;
        let mode_model_settings_json = serde_json::to_string(&conversation.mode_model_settings)?;
        let default_settings_json = serde_json::to_string(settings)?;
        let mut conn = self.connection()?;
        let tx = conn
            .transaction()
            .context("unable to open sqlite transaction")?;
        let current_title_state =
            load_conversation_title_state(&tx, &conversation.workspace_id, &conversation.id)?;
        let title_state = resolve_title_for_save(
            current_title_state.as_ref(),
            &conversation.title,
            &conversation.history,
        );

        tx.execute(
            "update conversations
             set title = ?2, model_json = ?3, system_prompt = ?4, updated_at_ms = ?5, todo_list_json = ?6, plan_workflow_json = ?7, mode_model_settings_json = ?8, goal_workflow_json = ?9, title_initialized = ?10
             where id = ?1 and workspace_id = ?11",
            params![
                &conversation.id,
                &title_state.title,
                serde_json::to_string(&conversation.model)?,
                &conversation.system_prompt,
                now,
                todo_list_json,
                plan_workflow_json,
                mode_model_settings_json,
                goal_workflow_json,
                title_state.initialized as i64,
                &conversation.workspace_id,
            ],
        )
        .context("unable to update conversation")?;

        tx.execute(
            "delete from messages where conversation_id = ?1",
            params![&conversation.id],
        )
        .context("unable to clear previous conversation messages")?;

        for (ordinal, message) in conversation.history.iter().enumerate() {
            tx.execute(
                "insert into messages (conversation_id, ordinal, message_json) values (?1, ?2, ?3)",
                params![
                    &conversation.id,
                    ordinal as i64,
                    serde_json::to_string(message)?
                ],
            )
            .context("unable to write conversation message")?;
        }

        tx.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![MODE_MODEL_SETTINGS_KEY, default_settings_json, now],
        )
        .context("unable to save mode model settings")?;

        tx.commit()
            .context("unable to commit conversation/settings transaction")?;
        Ok(())
    }

    pub fn append_conversation_message(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        message: &ChatMessage,
    ) -> Result<()> {
        self.append_conversation_messages(workspace_id, conversation_id, std::slice::from_ref(message))
    }

    /// Appends all messages in one transaction: a turn is saved whole or not at all.
    pub fn append_conversation_messages(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        messages: &[ChatMessage],
    ) -> Result<()> {
        let now = now_ms();
        let mut conn = self.connection()?;
        let tx = conn
            .transaction()
            .context("unable to open sqlite transaction")?;
        let next_ordinal: i64 = tx
            .query_row(
                "select coalesce(max(ordinal) + 1, 0) from messages where conversation_id = ?1",
                params![conversation_id],
                |row| row.get(0),
            )
            .context("unable to read next message ordinal")?;
        for (offset, message) in (0_i64..).zip(messages) {
            tx.execute(
                "insert into messages (conversation_id, ordinal, message_json) values (?1, ?2, ?3)",
                params![
                    conversation_id,
                    next_ordinal + offset,
                    serde_json::to_string(message)?
                ],
            )
            .context("unable to append conversation message")?;
        }
        tx.execute(
            "update conversations set updated_at_ms = ?3 where workspace_id = ?1 and id = ?2",
            params![workspace_id, conversation_id, now],
        )
        .context("unable to update conversation timestamp")?;
        tx.commit()
            .context("unable to commit append message transaction")?;
        Ok(())
    }

    pub fn save_turn_checkpoint(
        &self,
        conversation_id: &str,
        history_index: usize,
        checkpoint: &TurnCheckpoint,
    ) -> Result<()> {
        let conn = self.connection()?;
        if checkpoint.files.is_empty() {
            conn.execute(
                "delete from turn_checkpoints where conversation_id = ?1 and history_index = ?2",
                params![conversation_id, history_index as i64],
            )
            .context("unable to clear empty turn checkpoint")?;
            return Ok(());
        }

        conn.execute(
            "insert into turn_checkpoints (conversation_id, history_index, checkpoint_json)
             values (?1, ?2, ?3)
             on conflict(conversation_id, history_index) do update set
                checkpoint_json = excluded.checkpoint_json",
            params![
                conversation_id,
                history_index as i64,
                serde_json::to_string(checkpoint)?,
            ],
        )
        .context("unable to save turn checkpoint")?;
        Ok(())
    }

    pub fn load_turn_checkpoints_from(
        &self,
        conversation_id: &str,
        history_index: usize,
    ) -> Result<Vec<TurnCheckpointRecord>> {
        let conn = self.connection()?;
        let mut statement = conn
            .prepare(
                "select history_index, checkpoint_json from turn_checkpoints
                 where conversation_id = ?1 and history_index >= ?2
                 order by history_index asc",
            )
            .context("unable to prepare turn checkpoint query")?;
        let rows = statement
            .query_map(params![conversation_id, history_index as i64], |row| {
                let checkpoint_json: String = row.get(1)?;
                let checkpoint =
                    serde_json::from_str::<TurnCheckpoint>(&checkpoint_json).map_err(|err| {
                        rusqlite::Error::FromSqlConversionFailure(
                            1,
                            rusqlite::types::Type::Text,
                            Box::new(err),
                        )
                    })?;
                let stored_index: i64 = row.get(0)?;
                Ok(TurnCheckpointRecord {
                    history_index: stored_index.max(0) as usize,
                    checkpoint,
                })
            })
            .context("unable to read turn checkpoints")?;

        let mut records = Vec::new();
        for row in rows {
            records.push(row.context("bad turn checkpoint row")?);
        }
        Ok(records)
    }

    pub fn delete_turn_checkpoints_from(
        &self,
        conversation_id: &str,
        history_index: usize,
    ) -> Result<()> {
        let conn = self.connection()?;
        conn.execute(
            "delete from turn_checkpoints where conversation_id = ?1 and history_index >= ?2",
            params![conversation_id, history_index as i64],
        )
        .context("unable to delete turn checkpoints")?;
        Ok(())
    }

    pub fn save_factory_run(&self, id: &str, workspace: &str, payload: &str) -> Result<()> {
        self.connection()?.execute("INSERT INTO factory_runs VALUES (?1,?2,?3) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload", params![id,workspace,payload])?;
        Ok(())
    }

    pub fn factory_runs(&self, workspace: Option<&str>, id: Option<&str>) -> Result<Vec<String>> {
        let conn = self.connection()?;
        let mut stmt = conn.prepare("SELECT payload FROM factory_runs WHERE (?1 IS NULL OR workspace=?1) AND (?2 IS NULL OR id=?2) ORDER BY rowid DESC")?;
        let rows = stmt.query_map(params![workspace,id], |row| row.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn load_json_setting<T>(&self, key: &str) -> Result<Option<T>>
    where
        T: DeserializeOwned,
    {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .with_context(|| format!("unable to read setting `{key}`"))?;
        stored
            .map(|json| serde_json::from_str::<T>(&json))
            .transpose()
            .with_context(|| format!("unable to decode setting `{key}`"))
    }

    pub fn save_json_setting<T>(&self, key: &str, value: &T) -> Result<()>
    where
        T: Serialize,
    {
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![key, serde_json::to_string(value)?, now_ms()],
        )
        .with_context(|| format!("unable to save setting `{key}`"))?;
        Ok(())
    }

    pub fn load_mode_model_settings(&self, default_model: &ModelRef) -> Result<ModeModelSettings> {
        let conn = self.connection()?;
        load_mode_model_settings_from_conn(&conn, default_model)
    }

    pub fn save_mode_model_settings(&self, settings: &ModeModelSettings) -> Result<()> {
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                MODE_MODEL_SETTINGS_KEY,
                serde_json::to_string(settings)?,
                now_ms(),
            ],
        )
        .context("unable to save mode model settings")?;
        Ok(())
    }

    pub fn load_mcp_settings(&self) -> Result<McpSettings> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![MCP_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read MCP settings")?;

        if let Some(json) = stored {
            if let Ok(settings) = serde_json::from_str::<McpSettings>(&json) {
                return Ok(settings);
            }
        }

        Ok(McpSettings::default())
    }

    pub fn save_mcp_settings(&self, settings: &McpSettings) -> Result<()> {
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![MCP_SETTINGS_KEY, serde_json::to_string(settings)?, now_ms()],
        )
        .context("unable to save MCP settings")?;
        Ok(())
    }

    pub fn load_tool_settings(&self) -> Result<ToolSettings> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![TOOL_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read tool settings")?;

        if let Some(json) = stored {
            if let Ok(settings) = serde_json::from_str::<ToolSettings>(&json) {
                return Ok(settings.normalized());
            }
        }

        Ok(ToolSettings::default())
    }

    pub fn save_tool_settings(&self, settings: &ToolSettings) -> Result<ToolSettings> {
        self.save_tool_settings_for_catalog(settings, &[])
    }

    pub fn save_tool_settings_for_catalog(
        &self,
        settings: &ToolSettings,
        catalog: &[ToolDescriptor],
    ) -> Result<ToolSettings> {
        let normalized = settings.clone().normalized_for_catalog(catalog);
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                TOOL_SETTINGS_KEY,
                serde_json::to_string(&normalized)?,
                now_ms()
            ],
        )
        .context("unable to save tool settings")?;
        Ok(normalized)
    }

    /// Full settings, secrets included. Only Rust callers (agent tool, connection test) may hold this;
    /// the UI gets `DatabaseSettings::redacted`. Secrets found in the settings JSON are moved out first.
    pub fn load_database_settings(&self) -> Result<DatabaseSettings> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![DATABASE_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read database settings")?;
        let Some(json) = stored else {
            return Ok(DatabaseSettings::default());
        };
        let parsed = serde_json::from_str::<DatabaseSettings>(&json)
            .context("stored database settings are unreadable; they were left untouched")?
            .normalized();

        let mut secrets = self.load_database_secrets()?;
        let mut migrated = false;
        let mut clean = Vec::new();
        for source in parsed.sources {
            let (source, found) = source.split_secrets();
            if !found.is_empty() {
                secrets.entry(source.id.clone()).or_default().merge(found);
                migrated = true;
            }
            clean.push(source);
        }
        if migrated {
            self.save_database_secrets(&secrets)?;
            self.write_database_settings(&DatabaseSettings { sources: clean.clone() })?;
        }
        let no_secrets = DatabaseSourceSecrets::default();
        Ok(DatabaseSettings {
            sources: clean
                .into_iter()
                .map(|source| {
                    let stored = secrets.get(&source.id).unwrap_or(&no_secrets).clone();
                    source.apply_secrets(&stored)
                })
                .collect(),
        })
    }

    /// Saves the settings. An empty secret keeps the stored one unless its `clear_secrets` flag is set.
    /// Returns the redacted settings. Activity of removed sources is purged.
    pub fn save_database_settings(&self, settings: &DatabaseSettings) -> Result<DatabaseSettings> {
        self.load_database_settings()?;
        let stored = self.load_database_secrets()?;
        let no_secrets = DatabaseSourceSecrets::default();
        let resolved = DatabaseSettings {
            sources: settings
                .sources
                .iter()
                .map(|source| source.clone().apply_secrets(stored.get(&source.id).unwrap_or(&no_secrets)))
                .collect(),
        };
        let normalized = resolved.normalized_for_save()?;

        let mut secrets = BTreeMap::new();
        let mut clean = Vec::new();
        for source in normalized.sources {
            let (source, found) = source.split_secrets();
            if !found.is_empty() {
                secrets.insert(source.id.clone(), found);
            }
            clean.push(source);
        }
        let saved = DatabaseSettings { sources: clean };
        self.save_database_secrets(&secrets)?;
        self.write_database_settings(&saved)?;
        let kept: HashSet<&str> = saved.sources.iter().map(|source| source.id.as_str()).collect();
        for id in self.database_activity_source_ids()? {
            if !kept.contains(id.as_str()) {
                self.clear_database_source_activity(&id)?;
            }
        }
        Ok(saved)
    }

    /// Resolves a draft from the UI against the stored secrets, so a test uses what a save would keep.
    pub fn resolve_database_source(
        &self,
        draft: crate::database::DatabaseSourceConfig,
    ) -> Result<crate::database::DatabaseSourceConfig> {
        let stored = self.load_database_secrets()?.remove(&draft.id).unwrap_or_default();
        Ok(draft.apply_secrets(&stored))
    }

    fn write_database_settings(&self, settings: &DatabaseSettings) -> Result<()> {
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![DATABASE_SETTINGS_KEY, serde_json::to_string(settings)?, now_ms()],
        )
        .context("unable to save database settings")?;
        Ok(())
    }

    fn database_secrets_path(&self) -> PathBuf {
        if self.path.file_name().and_then(|name| name.to_str()) == Some("desktop-state.sqlite3") {
            self.path.with_file_name("database-secrets.json")
        } else {
            self.path.with_extension("database-secrets.json")
        }
    }

    fn load_database_secrets(&self) -> Result<BTreeMap<String, DatabaseSourceSecrets>> {
        match std::fs::read(self.database_secrets_path()) {
            Ok(bytes) => serde_json::from_slice(&bytes).context("invalid database secrets file"),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(err) => Err(err).context("unable to read database secrets file"),
        }
    }

    fn save_database_secrets(&self, secrets: &BTreeMap<String, DatabaseSourceSecrets>) -> Result<()> {
        let path = self.database_secrets_path();
        if secrets.is_empty() {
            return match std::fs::remove_file(&path) {
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                    Err(err).context("unable to delete database secrets file")
                }
                _ => Ok(()),
            };
        }
        let temp = path.with_extension("json.tmp");
        std::fs::write(&temp, serde_json::to_vec_pretty(secrets)?)
            .context("unable to write database secrets temp file")?;
        apply_private_file_permissions(&temp)?;
        std::fs::rename(&temp, &path).context("unable to replace database secrets file")?;
        Ok(())
    }

    pub fn load_prod_settings(&self) -> Result<ProdSettings> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![PROD_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read Prod settings")?;

        let mut settings = if let Some(json) = stored {
            serde_json::from_str::<ProdSettings>(&json).unwrap_or_default()
        } else {
            ProdSettings::default()
        }
        .normalized();
        let secrets = self.load_prod_secrets()?;
        settings.apply_secret_states(&secrets.secret_states());
        Ok(settings.redacted_with_secrets(&secrets.secret_values()))
    }

    pub fn save_prod_settings(&self, settings: &ProdSettings) -> Result<ProdSettings> {
        let normalized = settings.clone().normalized_for_save()?;
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                PROD_SETTINGS_KEY,
                serde_json::to_string(&normalized)?,
                now_ms(),
            ],
        )
        .context("unable to save Prod settings")?;
        self.load_prod_settings()
    }

    pub fn list_prod_provider_secret_states(&self) -> Result<Vec<ProdProviderSecretState>> {
        Ok(self.load_prod_secrets()?.secret_states())
    }

    pub fn load_prod_provider_token(&self, provider_id: &str) -> Result<Option<String>> {
        let provider_id = validate_prod_provider_id(provider_id)?;
        Ok(self
            .load_prod_secrets()?
            .tokens
            .get(&provider_id)
            .map(|record| record.token.trim().to_string())
            .filter(|token| !token.is_empty()))
    }

    pub fn save_prod_provider_token(
        &self,
        provider_id: &str,
        token: &str,
    ) -> Result<ProdProviderSecretState> {
        let provider_id = validate_prod_provider_id(provider_id)?;
        let token = validate_prod_token(token)?;
        let mut secrets = self.load_prod_secrets()?;
        let updated_at_ms = now_ms();
        secrets.tokens.insert(
            provider_id.clone(),
            StoredProdProviderToken {
                token: token.clone(),
                updated_at_ms,
            },
        );
        self.save_prod_secrets(&secrets)?;
        Ok(ProdProviderSecretState {
            provider_id,
            has_token: true,
            token_preview: prod_token_preview(&token),
            updated_at_ms: Some(updated_at_ms),
        })
    }

    pub fn clear_prod_provider_token(&self, provider_id: &str) -> Result<ProdProviderSecretState> {
        let provider_id = validate_prod_provider_id(provider_id)?;
        let mut secrets = self.load_prod_secrets()?;
        secrets.tokens.remove(&provider_id);
        self.save_prod_secrets(&secrets)?;
        Ok(ProdProviderSecretState::absent(&provider_id))
    }

    pub fn prod_secret_values(&self) -> Result<Vec<String>> {
        Ok(self.load_prod_secrets()?.secret_values())
    }

    pub fn redact_prod_message(&self, message: impl AsRef<str>) -> String {
        let secrets = self.prod_secret_values().unwrap_or_default();
        redact_prod_secret_text(message.as_ref(), &secrets)
    }

    fn prod_secrets_path(&self) -> PathBuf {
        if self.path.file_name().and_then(|name| name.to_str()) == Some("desktop-state.sqlite3") {
            self.path.with_file_name("prod-auth.json")
        } else {
            self.path.with_extension("prod-auth.json")
        }
    }

    fn load_prod_secrets(&self) -> Result<StoredProdSecrets> {
        let path = self.prod_secrets_path();
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                return Ok(StoredProdSecrets::default().normalized())
            }
            Err(err) => return Err(err).context("unable to read Prod token store"),
        };
        serde_json::from_slice::<StoredProdSecrets>(&bytes)
            .context("invalid Prod token store")
            .map(StoredProdSecrets::normalized)
    }

    fn save_prod_secrets(&self, secrets: &StoredProdSecrets) -> Result<()> {
        let path = self.prod_secrets_path();
        let secrets = secrets.clone().normalized();
        if secrets.is_empty() {
            match std::fs::remove_file(&path) {
                Ok(()) => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(err) => return Err(err).context("unable to delete Prod token store"),
            }
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).context("unable to create Prod token directory")?;
        }
        let temp = path.with_extension("json.tmp");
        let pretty =
            serde_json::to_vec_pretty(&secrets).context("unable to serialize Prod tokens")?;
        std::fs::write(&temp, pretty).context("unable to write Prod token temp file")?;
        apply_private_file_permissions(&temp)?;
        std::fs::rename(&temp, &path).context("unable to replace Prod token store")?;
        Ok(())
    }

    pub fn list_database_source_activity(
        &self,
        source_id: &str,
        limit: Option<usize>,
    ) -> Result<Vec<DatabaseActivityEntry>> {
        let conn = self.connection()?;
        let mut statement = conn
            .prepare(
                "select entry_json from database_activity
                 where ?1 = '' or source_id = ?1
                 order by timestamp_ms desc, rowid desc limit ?2",
            )
            .context("unable to read database activity")?;
        let limit = limit.filter(|limit| *limit > 0).map_or(-1, |limit| limit as i64);
        let rows = statement
            .query_map(params![source_id.trim(), limit], |row| row.get::<_, String>(0))
            .context("unable to read database activity")?;
        rows.map(|json| {
            let json = json.context("unable to read database activity")?;
            serde_json::from_str(&json).context("stored database activity is unreadable")
        })
        .collect()
    }

    pub fn append_database_source_activity(&self, entry: &DatabaseActivityEntry) -> Result<()> {
        let entry = entry.clone().normalized();
        let mut conn = self.connection()?;
        let tx = conn.transaction().context("unable to save database activity")?;
        tx.execute(
            "insert or replace into database_activity (id, source_id, timestamp_ms, entry_json)
             values (?1, ?2, ?3, ?4)",
            params![entry.id, entry.source_id, entry.timestamp_ms, serde_json::to_string(&entry)?],
        )
        .context("unable to save database activity")?;
        tx.execute(
            "delete from database_activity where source_id = ?1 and rowid not in (
                 select rowid from database_activity where source_id = ?1
                 order by timestamp_ms desc, rowid desc limit ?2)",
            params![entry.source_id, DATABASE_ACTIVITY_LIMIT_PER_SOURCE],
        )
        .context("unable to prune database activity")?;
        tx.commit().context("unable to save database activity")?;
        DATABASE_ACTIVITY_CHANGED.notify_one();
        Ok(())
    }

    pub fn clear_database_source_activity(
        &self,
        source_id: &str,
    ) -> Result<Vec<DatabaseActivityEntry>> {
        self.connection()?
            .execute("delete from database_activity where source_id = ?1", params![source_id.trim()])
            .context("unable to clear database activity")?;
        Ok(Vec::new())
    }

    fn database_activity_source_ids(&self) -> Result<Vec<String>> {
        let conn = self.connection()?;
        let mut statement = conn
            .prepare("select distinct source_id from database_activity")
            .context("unable to read database activity")?;
        let ids = statement
            .query_map([], |row| row.get::<_, String>(0))
            .context("unable to read database activity")?
            .collect::<rusqlite::Result<Vec<_>>>()
            .context("unable to read database activity")?;
        Ok(ids)
    }

    pub fn load_skill_settings(&self) -> Result<SkillSettings> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![SKILL_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read skill settings")?;

        if let Some(json) = stored {
            if let Ok(settings) = serde_json::from_str::<SkillSettings>(&json) {
                return Ok(settings.normalized());
            }
        }

        Ok(SkillSettings::default())
    }

    pub fn save_skill_settings(&self, settings: &SkillSettings) -> Result<SkillSettings> {
        let normalized = settings.clone().normalized();
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                SKILL_SETTINGS_KEY,
                serde_json::to_string(&normalized)?,
                now_ms()
            ],
        )
        .context("unable to save skill settings")?;
        Ok(normalized)
    }

    /// Claaky (the companion character and its persona) is on unless the user turned it off.
    pub fn claaky_enabled(&self) -> bool {
        let Ok(conn) = self.connection() else { return true };
        conn.query_row(
            "select value_json from app_settings where key = 'claaky_enabled'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .ok()
        .flatten()
        .map(|json| json != "false")
        .unwrap_or(true)
    }

    pub fn set_claaky_enabled(&self, enabled: bool) -> Result<()> {
        self.connection()?
            .execute(
                "insert into app_settings (key, value_json, updated_at_ms)
                 values ('claaky_enabled', ?1, ?2)
                 on conflict(key) do update set
                    value_json = excluded.value_json,
                    updated_at_ms = excluded.updated_at_ms",
                params![if enabled { "true" } else { "false" }, now_ms()],
            )
            .context("unable to save claaky setting")?;
        Ok(())
    }

    /// Lot E3: command run after file edits, per workspace. Empty clears it.
    pub fn verify_command_for(&self, workspace_id: &str) -> Option<String> {
        self.load_json_setting::<HashMap<String, String>>("verify_commands")
            .ok()
            .flatten()?
            .remove(workspace_id)
            .filter(|command| !command.trim().is_empty())
    }

    pub fn set_verify_command(&self, workspace_id: &str, command: &str) -> Result<()> {
        let mut all = self
            .load_json_setting::<HashMap<String, String>>("verify_commands")
            .ok()
            .flatten()
            .unwrap_or_default();
        if command.trim().is_empty() {
            all.remove(workspace_id);
        } else {
            all.insert(workspace_id.to_string(), command.trim().to_string());
        }
        self.save_json_setting("verify_commands", &all)
    }

    /// Write sandbox of the shell tools (A2a): on by default.
    pub fn sandbox_enabled(&self) -> bool {
        self.load_json_setting::<bool>("sandbox_enabled").ok().flatten().unwrap_or(true)
    }

    /// The setting as stored in `data_dir`, read without creating anything. Unreadable: on.
    pub fn sandbox_enabled_in(data_dir: &Path) -> bool {
        let path = data_dir.join(DB_FILE);
        if !path.is_file() {
            return true;
        }
        Self { path }.sandbox_enabled()
    }

    pub fn set_sandbox_enabled(&self, enabled: bool) -> Result<()> {
        self.save_json_setting("sandbox_enabled", &enabled)
    }

    /// Learning and recall switch (D1): global flag, on by default.
    pub fn learning_enabled(&self) -> bool {
        self.load_json_setting::<bool>("learning_enabled").ok().flatten().unwrap_or(true)
    }

    pub fn set_learning_enabled(&self, enabled: bool) -> Result<()> {
        self.save_json_setting("learning_enabled", &enabled)
    }

    /// Global switch on AND conversation not listed as disabled.
    pub fn learning_enabled_for(&self, conversation_id: &str) -> bool {
        self.learning_enabled() && !self.learning_disabled_conversations().iter().any(|id| id == conversation_id)
    }

    pub fn learning_disabled_conversations(&self) -> Vec<String> {
        self.load_json_setting::<Vec<String>>("learning_disabled_conversations")
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    pub fn set_conversation_learning(&self, conversation_id: &str, enabled: bool) -> Result<()> {
        let mut ids = self.learning_disabled_conversations();
        ids.retain(|id| id != conversation_id);
        if !enabled {
            ids.push(conversation_id.to_string());
        }
        self.save_json_setting("learning_disabled_conversations", &ids)
    }

    /// Model usage stats (benchmark B1). Messages carry no timestamp, so the period keeps
    /// conversations active since `since_ms` (`updated_at_ms`): an approximation, shown as such.
    pub fn model_stats(
        &self,
        since_ms: Option<i64>,
        harness: Option<&str>,
    ) -> Result<crate::model_stats::ModelStatsReport> {
        self.model_stats_in_range(since_ms, None, harness)
    }

    /// Legacy history only: bounds apply to conversation `updated_at_ms`, not message dates.
    /// These approximate counters must never be added to exact measured-turn counters.
    pub fn model_stats_in_range(
        &self,
        since_ms: Option<i64>,
        until_ms: Option<i64>,
        harness: Option<&str>,
    ) -> Result<crate::model_stats::ModelStatsReport> {
        anyhow::ensure!(!matches!((since_ms, until_ms), (Some(start), Some(end)) if start >= end), "start must be before end");
        let cleared: Option<bool> = self.load_json_setting("model_stats_legacy_cleared")?;
        if cleared.unwrap_or(false) { return Ok(crate::model_stats::ModelStatsAccumulator::default().finish(since_ms)); }
        let conn = self.connection()?;
        let mut statement = conn
            .prepare(
                "select m.conversation_id, c.harness, m.message_json
                 from messages m join conversations c on c.id = m.conversation_id
                 where c.updated_at_ms >= ?1 and (?2 is null or c.harness = ?2)
                   and (?3 is null or c.updated_at_ms < ?3)
                 order by m.conversation_id, m.ordinal",
            )
            .context("unable to prepare model stats query")?;
        let mut rows = statement
            .query(params![since_ms.unwrap_or(i64::MIN), harness, until_ms])
            .context("unable to read messages for model stats")?;

        let mut acc = crate::model_stats::ModelStatsAccumulator::default();
        let mut current: Option<(String, String)> = None;
        let mut batch: Vec<ChatMessage> = Vec::new();
        while let Some(row) = rows.next().context("bad model stats row")? {
            let conversation_id: String = row.get(0)?;
            let row_harness: String = row.get(1)?;
            let json: String = row.get(2)?;
            if current.as_ref().map(|(id, _)| id != &conversation_id).unwrap_or(true) {
                if let Some((id, h)) = current.take() {
                    acc.add_conversation(&id, &h, &batch);
                }
                batch.clear();
                current = Some((conversation_id, row_harness));
            }
            // Cheap pre-filter: user messages are needed only for tool results.
            if json.contains("token_usage") || json.contains("\"is_error\":true") {
                if let Ok(message) = serde_json::from_str::<ChatMessage>(&json) {
                    batch.push(message);
                }
            }
        }
        if let Some((id, h)) = current {
            acc.add_conversation(&id, &h, &batch);
        }
        Ok(acc.finish(since_ms))
    }

    pub fn load_sub_agent_settings(&self) -> Result<SubAgentSettings> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![SUB_AGENT_SETTINGS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read sub-agent settings")?;

        if let Some(json) = stored {
            if let Ok(settings) = serde_json::from_str::<SubAgentSettings>(&json) {
                return Ok(settings.normalized());
            }
        }

        Ok(SubAgentSettings::default())
    }

    pub fn load_openrouter_models(&self) -> Result<Vec<OpenRouterModelRecord>> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![OPENROUTER_MODELS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read OpenRouter model list")?;

        if let Some(json) = stored {
            if let Ok(models) = serde_json::from_str::<Vec<OpenRouterModelRecord>>(&json) {
                return Ok(normalize_openrouter_models(models));
            }
        }

        Ok(Vec::new())
    }

    pub fn save_openrouter_models(
        &self,
        models: &[OpenRouterModelRecord],
    ) -> Result<Vec<OpenRouterModelRecord>> {
        let normalized = normalize_openrouter_models(models.to_vec());
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                OPENROUTER_MODELS_KEY,
                serde_json::to_string(&normalized)?,
                now_ms(),
            ],
        )
        .context("unable to save OpenRouter model list")?;
        Ok(normalized)
    }

    pub fn add_openrouter_model(
        &self,
        model: OpenRouterModelRecord,
    ) -> Result<Vec<OpenRouterModelRecord>> {
        let Some(model) = model.normalized() else {
            anyhow::bail!("OpenRouter model id cannot be empty");
        };
        let mut models = self.load_openrouter_models()?;
        if !models.iter().any(|existing| existing.id == model.id) {
            models.push(model);
        }
        self.save_openrouter_models(&models)
    }

    pub fn remove_openrouter_model(&self, id: &str) -> Result<Vec<OpenRouterModelRecord>> {
        let id = id.trim();
        let models = self
            .load_openrouter_models()?
            .into_iter()
            .filter(|model| model.id != id)
            .collect::<Vec<_>>();
        self.save_openrouter_models(&models)
    }

    /// Raw JSON of the last valid remote model catalog (validated by the caller).
    pub fn load_model_catalog_json(&self) -> Option<String> {
        self.connection()
            .ok()?
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![MODEL_CATALOG_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()?
    }

    pub fn save_model_catalog_json(&self, json: &str) -> Result<()> {
        self.connection()?
            .execute(
                "insert into app_settings (key, value_json, updated_at_ms)
                 values (?1, ?2, ?3)
                 on conflict(key) do update set
                    value_json = excluded.value_json,
                    updated_at_ms = excluded.updated_at_ms",
                params![MODEL_CATALOG_KEY, json, now_ms()],
            )
            .context("unable to save model catalog")?;
        Ok(())
    }

    pub fn load_mistral_models(&self) -> Result<Vec<MistralModelRecord>> {
        let conn = self.connection()?;
        let stored = conn
            .query_row(
                "select value_json from app_settings where key = ?1",
                params![MISTRAL_MODELS_KEY],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .context("unable to read Mistral model list")?;

        if let Some(json) = stored {
            if let Ok(models) = serde_json::from_str::<Vec<MistralModelRecord>>(&json) {
                return Ok(normalize_mistral_models(models));
            }
        }

        Ok(Vec::new())
    }

    pub fn save_mistral_models(
        &self,
        models: &[MistralModelRecord],
    ) -> Result<Vec<MistralModelRecord>> {
        let normalized = normalize_mistral_models(models.to_vec());
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                MISTRAL_MODELS_KEY,
                serde_json::to_string(&normalized)?,
                now_ms(),
            ],
        )
        .context("unable to save Mistral model list")?;
        Ok(normalized)
    }

    pub fn save_sub_agent_settings(&self, settings: &SubAgentSettings) -> Result<SubAgentSettings> {
        let normalized = settings.clone().normalized();
        let conn = self.connection()?;
        conn.execute(
            "insert into app_settings (key, value_json, updated_at_ms)
             values (?1, ?2, ?3)
             on conflict(key) do update set
                value_json = excluded.value_json,
                updated_at_ms = excluded.updated_at_ms",
            params![
                SUB_AGENT_SETTINGS_KEY,
                serde_json::to_string(&normalized)?,
                now_ms(),
            ],
        )
        .context("unable to save sub-agent settings")?;
        Ok(normalized)
    }

    pub fn rename_conversation(&self, workspace_id: &str, id: &str, title: &str) -> Result<()> {
        let conn = self.connection()?;
        conn.execute(
            "update conversations set title = ?3, title_initialized = 1, updated_at_ms = ?4 where workspace_id = ?1 and id = ?2",
            params![workspace_id, id, title.trim(), now_ms()],
        )
        .context("unable to rename conversation")?;
        Ok(())
    }

    pub fn delete_conversation(&self, workspace_id: &str, id: &str) -> Result<()> {
        let conn = self.connection()?;
        conn.execute(
            "delete from conversations where workspace_id = ?1 and id = ?2",
            params![workspace_id, id],
        )
        .context("unable to delete conversation")?;
        Ok(())
    }

    pub fn load_conversation_model_by_id(&self, id: &str) -> Result<Option<ModelRef>> {
        let conn = self.connection()?;
        conn.query_row(
            "select model_json from conversations where id = ?1",
            params![id],
            |row| {
                let model_json: String = row.get(0)?;
                serde_json::from_str::<ModelRef>(&model_json).map_err(|err| {
                    rusqlite::Error::FromSqlConversionFailure(
                        0,
                        rusqlite::types::Type::Text,
                        Box::new(err),
                    )
                })
            },
        )
        .optional()
        .context("unable to load conversation model")
    }

    fn migrate(&self) -> Result<()> {
        let conn = self.connection()?;
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap_or(0);

        if version >= SCHEMA_VERSION {
            return Ok(());
        }
        backup_before_migration(&conn, &self.path, version)?;

        if version < 2 {
            conn.execute_batch(
                "
            create table if not exists conversations (
                id text primary key,
                workspace_id text not null,
                title text not null,
                title_initialized integer not null default 0,
                model_json text not null,
                mode_model_settings_json text,
                system_prompt text not null,
                todo_list_json text not null default '{\"active\":false,\"tasks\":[],\"nextId\":1}',
                plan_workflow_json text not null default '{\"status\":\"idle\"}',
                goal_workflow_json text not null default '{\"status\":\"idle\"}',
                created_at_ms integer not null,
                updated_at_ms integer not null
            );

            create table if not exists messages (
                conversation_id text not null,
                ordinal integer not null,
                message_json text not null,
                primary key (conversation_id, ordinal),
                foreign key (conversation_id) references conversations(id) on delete cascade
            );

            create index if not exists idx_conversations_workspace_updated
                on conversations(workspace_id, updated_at_ms desc);

            create table if not exists app_settings (
                key text primary key,
                value_json text not null,
                updated_at_ms integer not null
            );
            ",
            )
            .context("unable to migrate sqlite schema")?;
        }
        ensure_conversations_todo_column(&conn)?;
        ensure_conversations_plan_workflow_column(&conn)?;
        ensure_conversations_goal_workflow_column(&conn)?;
        ensure_conversations_mode_model_settings_column(&conn)?;
        ensure_conversations_title_initialized_column(&conn)?;
        ensure_app_settings_table(&conn)?;
        if version == 0 {
            seed_default_tool_approvals(&conn)?;
        }
        ensure_turn_checkpoints_table(&conn)?;
        ensure_database_activity_table(&conn)?;
        if version < 8 {
            conn.execute("delete from turn_checkpoints", [])
                .context("unable to clear legacy turn checkpoints")?;
        }
        ensure_conversations_harness_column(&conn)?;
        ensure_rlm_bindings_table(&conn)?;
        ensure_lessons_table(&conn)?;
        conn.execute_batch("create table if not exists model_turns (
            id integer primary key autoincrement,
            conversation_id text not null,
            started_at_ms integer not null,
            history_index integer,
            rewritten integer not null default 0,
            record_json text not null
        ); create index if not exists idx_model_turns_time on model_turns(started_at_ms);")?;
        conn.execute_batch("CREATE TABLE IF NOT EXISTS factory_runs(id TEXT PRIMARY KEY, workspace TEXT NOT NULL, payload TEXT NOT NULL);")?;
        conn.pragma_update(None, "user_version", SCHEMA_VERSION)
            .context("unable to set sqlite schema version")?;
        Ok(())
    }

    pub(crate) fn connection(&self) -> Result<Connection> {
        let conn = Connection::open(&self.path).context("unable to open sqlite database")?;
        conn.execute_batch("pragma foreign_keys = on;")
            .context("unable to enable foreign keys")?;
        Ok(conn)
    }
}

/// `<db file name>.v<old version>.bak`; it starts with the database file name, so `sensitive.rs`
/// hides it from the agent like the database itself.
fn backup_path(db: &Path, version: i64) -> PathBuf {
    let name = db.file_name().and_then(|n| n.to_str()).unwrap_or(DB_FILE);
    db.with_file_name(format!("{name}.v{version}.bak"))
}

/// Backups next to `db`, newest first (highest old schema version first).
fn list_backups(db: &Path) -> Vec<(i64, PathBuf)> {
    let (Some(dir), Some(name)) = (db.parent(), db.file_name().and_then(|n| n.to_str())) else {
        return Vec::new();
    };
    let prefix = format!("{name}.v");
    let mut backups: Vec<(i64, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let file = entry.file_name().into_string().ok()?;
            let version = file.strip_prefix(&prefix)?.strip_suffix(".bak")?.parse().ok()?;
            Some((version, entry.path()))
        })
        .collect();
    backups.sort_by(|a, b| b.0.cmp(&a.0));
    backups
}

/// Writes a consistent private copy of a database that is about to be migrated, then keeps only
/// the newest backups. A failure is an error: the migration must not start without its backup.
/// A backup of the same version is kept as is: it predates any half-finished earlier attempt.
fn backup_before_migration(conn: &Connection, db: &Path, version: i64) -> Result<()> {
    let has_data: bool = conn
        .query_row("select exists(select 1 from sqlite_master)", [], |row| row.get(0))
        .context("unable to inspect the database before migration")?;
    if !has_data {
        return Ok(());
    }
    let target = backup_path(db, version);
    if !target.is_file() {
        write_backup(conn, &target).with_context(|| {
            format!("unable to back up the database to {} before migration; nothing was changed", target.display())
        })?;
    }
    for (_, stale) in list_backups(db).into_iter().skip(KEPT_BACKUPS) {
        let _ = std::fs::remove_file(stale);
    }
    Ok(())
}

fn write_backup(conn: &Connection, target: &Path) -> Result<()> {
    let mut partial = target.as_os_str().to_owned();
    partial.push(".tmp");
    let partial = PathBuf::from(partial);
    let _ = std::fs::remove_file(&partial);
    // VACUUM INTO accepts an empty file; creating it first makes it private from the start.
    create_private_file(&partial)?;
    let copied = conn
        .execute("vacuum into ?1", [partial.to_string_lossy().as_ref()])
        .context("sqlite refused to copy the database")
        .and_then(|_| std::fs::rename(&partial, target).context("unable to finalize the backup"));
    if copied.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    copied
}

#[cfg(unix)]
fn create_private_file(path: &Path) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .context("unable to create the backup file")?;
    Ok(())
}

#[cfg(not(unix))]
fn create_private_file(path: &Path) -> Result<()> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .context("unable to create the backup file")?;
    Ok(())
}

fn ensure_conversations_todo_column(conn: &Connection) -> Result<()> {
    if conversation_has_column(conn, "todo_list_json")? {
        return Ok(());
    }
    conn.execute_batch(
        r#"
        alter table conversations
            add column todo_list_json text not null
            default '{"active":false,"tasks":[],"nextId":1}';
        "#,
    )
    .context("unable to add todo list state column")?;
    Ok(())
}

fn ensure_conversations_plan_workflow_column(conn: &Connection) -> Result<()> {
    if conversation_has_column(conn, "plan_workflow_json")? {
        return Ok(());
    }
    conn.execute_batch(
        r#"
        alter table conversations
            add column plan_workflow_json text not null
            default '{"status":"idle"}';
        "#,
    )
    .context("unable to add plan workflow state column")?;
    Ok(())
}

fn ensure_conversations_goal_workflow_column(conn: &Connection) -> Result<()> {
    if conversation_has_column(conn, "goal_workflow_json")? {
        return Ok(());
    }
    conn.execute_batch(
        r#"
        alter table conversations
            add column goal_workflow_json text not null
            default '{"status":"idle"}';
        "#,
    )
    .context("unable to add goal workflow state column")?;
    Ok(())
}

fn ensure_conversations_mode_model_settings_column(conn: &Connection) -> Result<()> {
    if conversation_has_column(conn, "mode_model_settings_json")? {
        return Ok(());
    }
    conn.execute_batch(
        r#"
        alter table conversations
            add column mode_model_settings_json text;
        "#,
    )
    .context("unable to add mode model settings column")?;
    Ok(())
}

fn ensure_conversations_title_initialized_column(conn: &Connection) -> Result<()> {
    if conversation_has_column(conn, "title_initialized")? {
        return Ok(());
    }
    conn.execute_batch(
        r#"
        alter table conversations
            add column title_initialized integer not null default 1;
        update conversations
            set title_initialized = case
                when trim(title) = 'New conversation' then 0
                else 1
            end;
        "#,
    )
    .context("unable to add conversation title initialization column")?;
    Ok(())
}

fn ensure_conversations_harness_column(conn: &Connection) -> Result<()> {
    if conversation_has_column(conn, "harness")? {
        return Ok(());
    }
    conn.execute_batch("alter table conversations add column harness text not null default 'classic';")
        .context("unable to add conversation harness column")?;
    Ok(())
}

fn ensure_rlm_bindings_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "create table if not exists rlm_bindings (
            conversation_id text primary key references conversations(id) on delete cascade,
            worktree_path text not null,
            session_path text
        );",
    )
    .context("unable to create rlm bindings table")?;
    Ok(())
}

fn ensure_lessons_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "create table if not exists lessons (
            id text primary key,
            title text not null,
            content text not null,
            status text not null default 'candidate',
            source_kind text not null,
            evidence text not null,
            tags_json text not null default '[]',
            run_id text,
            conversation_id text,
            score_without real,
            score_with real,
            bench_runs integer not null default 0,
            created_at_ms integer not null,
            updated_at_ms integer not null
        );
        create index if not exists idx_lessons_status on lessons(status);",
    )
    .context("unable to create lessons table")?;
    Ok(())
}

fn ensure_app_settings_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        create table if not exists app_settings (
            key text primary key,
            value_json text not null,
            updated_at_ms integer not null
        );
        "#,
    )
    .context("unable to create app settings table")?;
    Ok(())
}

// Installation neuve seulement : les utilisateurs existants gardent leur comportement.
fn seed_default_tool_approvals(conn: &Connection) -> Result<()> {
    let conversations: i64 = conn
        .query_row("select count(*) from conversations", [], |row| row.get(0))
        .context("unable to count conversations")?;
    let existing: i64 = conn
        .query_row(
            "select count(*) from app_settings where key = ?1",
            params![TOOL_SETTINGS_KEY],
            |row| row.get(0),
        )
        .context("unable to read tool settings key")?;
    if conversations > 0 || existing > 0 {
        return Ok(());
    }
    conn.execute(
        "insert into app_settings (key, value_json, updated_at_ms) values (?1, ?2, ?3)",
        params![
            TOOL_SETTINGS_KEY,
            r#"{"tools":[{"name":"bash","requireApproval":true},{"name":"python","requireApproval":true}]}"#,
            now_ms()
        ],
    )
    .context("unable to seed default tool approvals")?;
    Ok(())
}

/// Activity used to be one JSON array in `app_settings`; its entries are imported once.
fn ensure_database_activity_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "create table if not exists database_activity (
             id text primary key,
             source_id text not null,
             timestamp_ms integer not null,
             entry_json text not null
         );
         create index if not exists idx_database_activity_source
             on database_activity(source_id, timestamp_ms);",
    )
    .context("unable to create database activity table")?;
    let legacy = conn
        .query_row(
            "select value_json from app_settings where key = ?1",
            params![DATABASE_ACTIVITY_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("unable to read legacy database activity")?;
    if let Some(json) = legacy {
        for entry in serde_json::from_str::<Vec<DatabaseActivityEntry>>(&json).unwrap_or_default() {
            let entry = entry.normalized();
            conn.execute(
                "insert or ignore into database_activity (id, source_id, timestamp_ms, entry_json)
                 values (?1, ?2, ?3, ?4)",
                params![entry.id, entry.source_id, entry.timestamp_ms, serde_json::to_string(&entry)?],
            )
            .context("unable to import legacy database activity")?;
        }
        conn.execute("delete from app_settings where key = ?1", params![DATABASE_ACTIVITY_KEY])
            .context("unable to drop legacy database activity")?;
    }
    Ok(())
}

fn ensure_turn_checkpoints_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        r#"
        create table if not exists turn_checkpoints (
            conversation_id text not null,
            history_index integer not null,
            checkpoint_json text not null,
            primary key (conversation_id, history_index),
            foreign key (conversation_id) references conversations(id) on delete cascade
        );
        "#,
    )
    .context("unable to create turn checkpoint table")?;
    Ok(())
}

#[cfg(unix)]
fn apply_private_file_permissions(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .context("unable to chmod private file")?;
    Ok(())
}

#[cfg(not(unix))]
fn apply_private_file_permissions(_path: &Path) -> Result<()> {
    Ok(())
}

fn default_enabled() -> bool {
    true
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn default_tool_enabled(name: &str) -> bool {
    !matches!(name, "mgrep" | tool_names::CREATE_IMAGE | tool_names::WEB_SEARCH)
}

fn normalize_openrouter_models(models: Vec<OpenRouterModelRecord>) -> Vec<OpenRouterModelRecord> {
    let mut seen = HashSet::new();
    models
        .into_iter()
        .filter_map(OpenRouterModelRecord::normalized)
        .filter(|model| seen.insert(model.id.clone()))
        .collect()
}

fn normalize_mistral_models(models: Vec<MistralModelRecord>) -> Vec<MistralModelRecord> {
    let mut seen = HashSet::new();
    models
        .into_iter()
        .filter_map(MistralModelRecord::normalized)
        .filter(|model| seen.insert(model.id.clone()))
        .collect()
}

fn load_mode_model_settings_from_conn(
    conn: &Connection,
    default_model: &ModelRef,
) -> Result<ModeModelSettings> {
    let stored = conn
        .query_row(
            "select value_json from app_settings where key = ?1",
            params![MODE_MODEL_SETTINGS_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("unable to read mode model settings")?;

    if let Some(json) = stored {
        if let Ok(settings) = serde_json::from_str::<ModeModelSettings>(&json) {
            return Ok(settings);
        }
    }

    let latest_conversation_settings = conn
        .query_row(
            "select mode_model_settings_json from conversations
             where mode_model_settings_json is not null
             order by updated_at_ms desc
             limit 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .context("unable to read latest conversation model settings")?;

    if let Some(json) = latest_conversation_settings {
        if let Ok(settings) = serde_json::from_str::<ModeModelSettings>(&json) {
            return Ok(settings);
        }
    }

    Ok(ModeModelSettings::new(default_model))
}

fn conversation_has_column(conn: &Connection, name: &str) -> Result<bool> {
    let mut statement = conn
        .prepare("pragma table_info(conversations)")
        .context("unable to inspect conversations table")?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(1))
        .context("unable to read conversations columns")?;

    for row in rows {
        if row.context("bad conversations column row")? == name {
            return Ok(true);
        }
    }
    Ok(false)
}

struct ConversationTitleState {
    title: String,
    initialized: bool,
}

fn load_conversation_title_state(
    conn: &Connection,
    workspace_id: &str,
    id: &str,
) -> Result<Option<ConversationTitleState>> {
    conn.query_row(
        "select title, title_initialized from conversations where workspace_id = ?1 and id = ?2",
        params![workspace_id, id],
        |row| {
            let initialized: i64 = row.get(1)?;
            Ok(ConversationTitleState {
                title: row.get(0)?,
                initialized: initialized != 0,
            })
        },
    )
    .optional()
    .context("unable to load conversation title state")
}

fn resolve_title_for_save(
    current_state: Option<&ConversationTitleState>,
    incoming_title: &str,
    history: &[ChatMessage],
) -> ConversationTitleState {
    if let Some(state) = current_state {
        if state.initialized && state.title.trim() != DEFAULT_CONVERSATION_TITLE {
            return ConversationTitleState {
                title: state.title.clone(),
                initialized: true,
            };
        }
    }

    let fallback_title = current_state
        .map(|state| state.title.as_str())
        .unwrap_or(incoming_title);
    match title_from_history(history) {
        Some(title) => ConversationTitleState {
            title,
            initialized: true,
        },
        None => ConversationTitleState {
            title: fallback_title.to_string(),
            initialized: false,
        },
    }
}

fn title_from_history(history: &[ChatMessage]) -> Option<String> {
    history
        .iter()
        .filter(|message| matches!(message.role, Role::User))
        .find_map(|message| {
            message.parts.iter().find_map(|part| match part {
                Part::Text { text, meta }
                    if !title_hidden_text(meta) && !text.trim().is_empty() =>
                {
                    Some(text.trim().to_string())
                }
                _ => None,
            })
        })
        .map(|title| {
            if title.chars().count() <= 48 {
                title
            } else {
                let mut shortened = title.chars().take(45).collect::<String>();
                shortened.push_str("...");
                shortened
            }
        })
}

fn title_hidden_text(meta: &Option<Value>) -> bool {
    let Some(Value::Object(meta)) = meta else {
        return false;
    };
    meta.get("ui_only").and_then(Value::as_bool) == Some(true)
        || meta
            .get("compaction_retained_user")
            .and_then(Value::as_bool)
            == Some(true)
        || meta.get("compaction_summary").and_then(Value::as_bool) == Some(true)
        || meta.get("system_reminder").and_then(Value::as_bool) == Some(true)
        || meta.get("attachment_context").and_then(Value::as_bool) == Some(true)
        || meta.get("plan_control").and_then(Value::as_str).is_some()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn message(role: Role, text: &str, meta: Option<Value>) -> ChatMessage {
        ChatMessage {
            role,
            parts: vec![Part::Text {
                text: text.to_string(),
                meta,
            }],
        }
    }

    #[test]
    fn sandbox_setting_is_read_from_a_data_dir_and_defaults_to_on() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("claakecode-sandbox-setting-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        assert!(AppStore::sandbox_enabled_in(&dir));
        assert!(!dir.join(DB_FILE).exists());
        let store = AppStore { path: dir.join(DB_FILE) };
        store.migrate()?;
        assert!(AppStore::sandbox_enabled_in(&dir));
        store.set_sandbox_enabled(false)?;
        assert!(!AppStore::sandbox_enabled_in(&dir));
        fs::write(dir.join(DB_FILE), "not a database")?;
        assert!(AppStore::sandbox_enabled_in(&dir));
        fs::remove_dir_all(&dir)?;
        Ok(())
    }

    #[test]
    fn learning_switch_global_and_per_conversation() -> Result<()> {
        let path = std::env::temp_dir().join(format!("claakecode-learning-{}.sqlite3", Uuid::new_v4()));
        let store = AppStore { path: path.clone() };
        let result = (|| -> Result<()> {
            store.migrate()?;
            assert!(store.learning_enabled_for("c1"));
            store.set_conversation_learning("c1", false)?;
            assert!(!store.learning_enabled_for("c1"));
            assert!(store.learning_enabled_for("c2"));
            store.set_conversation_learning("c1", true)?;
            assert!(store.learning_enabled_for("c1"));
            store.set_learning_enabled(false)?;
            assert!(!store.learning_enabled_for("c2"));
            Ok(())
        })();
        let _ = fs::remove_file(path);
        result
    }

    #[test]
    fn harness_defaults_to_classic_and_rlm_persists_and_migrates_legacy_db() -> Result<()> {
        let path = std::env::temp_dir().join(format!("claakecode-harness-{}.sqlite3", Uuid::new_v4()));
        let store = AppStore { path: path.clone() };
        let result = (|| -> Result<()> {
            store.migrate()?;
            let model = ModelRef::new("test", "model");
            let classic = store.create_conversation("w", &model, "system")?;
            let rlm = store.create_rlm_conversation("w", &model, "system")?;
            assert_eq!(store.conversation_harness(&classic.id)?.as_deref(), Some(HARNESS_CLASSIC));
            assert_eq!(store.conversation_harness(&rlm.id)?.as_deref(), Some(HARNESS_RLM));
            assert_eq!(store.conversation_harness("missing")?, None);
            let listed = store.list_conversations("w")?;
            assert_eq!(listed.iter().find(|c| c.id == rlm.id).unwrap().harness, HARNESS_RLM);
            assert_eq!(store.rlm_binding(&rlm.id)?, None);
            store.set_rlm_worktree(&rlm.id, "/tmp/wt")?;
            store.set_rlm_session(&rlm.id, Some("s1"))?;
            assert_eq!(
                store.rlm_binding(&rlm.id)?,
                Some(RlmBinding { worktree_path: "/tmp/wt".into(), session_path: Some("s1".into()) })
            );
            // Simulate a v9 database: column absent, rows must become classic.
            let conn = Connection::open(&path)?;
            conn.execute_batch("alter table conversations drop column harness; pragma user_version = 9;")?;
            drop(conn);
            store.migrate()?;
            assert_eq!(store.conversation_harness(&rlm.id)?.as_deref(), Some(HARNESS_CLASSIC));
            Ok(())
        })();
        let _ = fs::remove_file(backup_path(&path, 9));
        let _ = fs::remove_file(path);
        result
    }

    fn backup_test_dir() -> Result<PathBuf> {
        let dir = std::env::temp_dir().join(format!("claakecode-backup-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    fn old_database(dir: &Path, version: i64) -> Result<AppStore> {
        let store = AppStore { path: dir.join(DB_FILE) };
        store.migrate()?;
        let conn = Connection::open(&store.path)?;
        conn.execute_batch(&format!(
            "create table marker(value text); insert into marker values ('kept'); pragma user_version = {version};"
        ))?;
        Ok(store)
    }

    #[test]
    fn migration_writes_a_private_readable_backup_only_when_needed() -> Result<()> {
        let dir = backup_test_dir()?;
        let fresh = AppStore { path: dir.join("fresh.sqlite3") };
        fresh.migrate()?;
        assert!(list_backups(&fresh.path).is_empty(), "a new database has nothing to back up");
        fresh.migrate()?;
        assert!(list_backups(&fresh.path).is_empty(), "a current database is not copied");

        let store = old_database(&dir, 13)?;
        store.migrate()?;
        let backup = AppStore::latest_backup(&store.path).expect("backup written");
        assert_eq!(backup.file_name().and_then(|n| n.to_str()), Some("desktop-state.sqlite3.v13.bak"));
        let copy = Connection::open(&backup)?;
        let value: String = copy.query_row("select value from marker", [], |row| row.get(0))?;
        let version: i64 = copy.pragma_query_value(None, "user_version", |row| row.get(0))?;
        assert_eq!((value.as_str(), version), ("kept", 13));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&backup)?.permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(&dir)?;
        Ok(())
    }

    #[test]
    fn migration_keeps_only_the_two_newest_backups() -> Result<()> {
        let dir = backup_test_dir()?;
        let store = AppStore { path: dir.join(DB_FILE) };
        for version in [3, 5, 4] {
            fs::write(backup_path(&store.path, version), "old")?;
        }
        let store = old_database(&dir, 13)?;
        store.migrate()?;
        let kept: Vec<i64> = list_backups(&store.path).into_iter().map(|(version, _)| version).collect();
        assert_eq!(kept, vec![13, 5]);
        fs::remove_dir_all(&dir)?;
        Ok(())
    }

    #[test]
    fn failed_backup_stops_the_migration_and_keeps_the_data() -> Result<()> {
        let dir = backup_test_dir()?;
        let store = old_database(&dir, 13)?;
        let mut partial = backup_path(&store.path, 13).into_os_string();
        partial.push(".tmp");
        fs::create_dir(&partial)?;
        let error = store.migrate().expect_err("migration must not run without a backup");
        assert!(format!("{error:#}").contains("back up"), "{error:#}");
        let conn = Connection::open(&store.path)?;
        let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        let value: String = conn.query_row("select value from marker", [], |row| row.get(0))?;
        assert_eq!((version, value.as_str()), (13, "kept"));
        fs::remove_dir_all(&dir)?;
        Ok(())
    }

    #[test]
    fn a_saved_rlm_turn_reloads_in_order_with_its_tool_parts() -> Result<()> {
        let store = AppStore::in_memory()?;
        let rlm = store.create_rlm_conversation("w", &ModelRef::new("test", "model"), "system")?;
        store.append_conversation_message("w", &rlm.id, &message(Role::User, "go", None))?;
        let call = Part::ToolCall { id: "c1".into(), name: "ipython".into(), input: json!({ "code": "1+1" }), meta: None };
        let result = Part::ToolResult {
            tool_call_id: "c1".into(), content: "2".into(), images: Vec::new(), is_error: false, meta: None,
        };
        let turn = [
            ChatMessage { role: Role::Assistant, parts: vec![call] },
            ChatMessage { role: Role::User, parts: vec![result] },
            message(Role::Assistant, "done", None),
        ];
        store.append_conversation_messages("w", &rlm.id, &turn)?;
        let history = store.load_conversation("w", &rlm.id)?.unwrap().history;
        let roles: Vec<_> = history.iter().map(|m| m.role).collect();
        assert_eq!(roles, vec![Role::User, Role::Assistant, Role::User, Role::Assistant]);
        assert!(matches!(&history[1].parts[0], Part::ToolCall { name, input, .. } if name == "ipython" && input["code"] == "1+1"));
        assert!(matches!(&history[2].parts[0], Part::ToolResult { tool_call_id, content, .. } if tool_call_id == "c1" && content == "2"));
        Ok(())
    }

    #[test]
    fn model_stats_reads_history_and_filters_by_harness_and_period() -> Result<()> {
        let store = AppStore::in_memory()?;
        let model = ModelRef::new("test", "model");
        let classic = store.create_conversation("w", &model, "system")?;
        let rlm = store.create_rlm_conversation("w", &model, "system")?;
        let usage = |m: &str| {
            Some(json!({ "token_usage": { "provider": "anthropic", "model": m, "input_tokens": 10, "output_tokens": 4 } }))
        };
        store.append_conversation_message("w", &classic.id, &message(Role::User, "q", None))?;
        store.append_conversation_message("w", &classic.id, &message(Role::Assistant, "a", usage("opus")))?;
        store.append_conversation_message("w", &classic.id, &message(Role::Assistant, "b", usage("opus")))?;
        store.append_conversation_message("w", &rlm.id, &message(Role::Assistant, "c", usage("sonnet")))?;

        let all = store.model_stats(None, None)?;
        assert_eq!(all.total_responses, 3);
        assert_eq!(all.rows[0].model, "opus");
        assert_eq!(all.rows[0].input_tokens, 20);

        let only_rlm = store.model_stats(None, Some(HARNESS_RLM))?;
        assert_eq!(only_rlm.rows.len(), 1);
        assert_eq!(only_rlm.rows[0].model, "sonnet");

        let future = store.model_stats(Some(now_ms() + 60_000), None)?;
        assert!(future.rows.is_empty());

        // Legacy periods use the conversation update date, not invented message timestamps.
        let conn = store.connection()?;
        conn.execute("update conversations set updated_at_ms = 100 where id = ?1", [&classic.id])?;
        conn.execute("update conversations set updated_at_ms = 200 where id = ?1", [&rlm.id])?;
        drop(conn);
        let bounded = store.model_stats_in_range(Some(100), Some(200), None)?;
        assert_eq!(bounded.total_responses, 2);
        assert_eq!(bounded.rows[0].model, "opus");
        assert!(store.model_stats_in_range(Some(100), Some(200), Some(HARNESS_RLM))?.rows.is_empty());
        assert_eq!(store.model_stats_in_range(Some(200), Some(300), None)?.total_responses, 1);
        assert!(store.model_stats_in_range(Some(200), Some(100), None).is_err());
        assert_eq!(store.model_stats(None, None)?.total_responses, 3);
        let _ = fs::remove_file(store.path());
        Ok(())
    }

    #[test]
    fn resolve_title_for_save_initializes_uninitialized_title_from_first_visible_user_text() {
        let history = vec![message(Role::User, "First request", None)];
        let current = ConversationTitleState {
            title: DEFAULT_CONVERSATION_TITLE.to_string(),
            initialized: false,
        };

        let resolved = resolve_title_for_save(Some(&current), DEFAULT_CONVERSATION_TITLE, &history);

        assert_eq!(resolved.title, "First request");
        assert!(resolved.initialized);
    }

    #[test]
    fn resolve_title_for_save_recovers_new_conversation_marked_initialized_by_migration_bug() {
        let history = vec![message(Role::User, "First request", None)];
        let current = ConversationTitleState {
            title: DEFAULT_CONVERSATION_TITLE.to_string(),
            initialized: true,
        };

        let resolved = resolve_title_for_save(Some(&current), DEFAULT_CONVERSATION_TITLE, &history);

        assert_eq!(resolved.title, "First request");
        assert!(resolved.initialized);
    }

    #[test]
    fn resolve_title_for_save_preserves_initialized_title() {
        let history = vec![message(Role::User, "A later request", None)];
        let current = ConversationTitleState {
            title: "Original request".to_string(),
            initialized: true,
        };

        let resolved = resolve_title_for_save(Some(&current), "Stale incoming title", &history);

        assert_eq!(resolved.title, "Original request");
        assert!(resolved.initialized);
    }

    #[test]
    fn resolve_title_for_save_preserves_initialized_title_after_compaction() {
        let history = vec![
            message(
                Role::User,
                "Retained compacted request",
                Some(json!({ "compaction_retained_user": true })),
            ),
            message(
                Role::User,
                "Compaction summary",
                Some(json!({ "compaction_summary": true })),
            ),
            message(Role::User, "New post-compaction request", None),
        ];
        let current = ConversationTitleState {
            title: "Original request".to_string(),
            initialized: true,
        };

        let resolved = resolve_title_for_save(Some(&current), "Original request", &history);

        assert_eq!(resolved.title, "Original request");
        assert!(resolved.initialized);
    }

    #[test]
    fn save_conversation_initializes_title_from_first_user_message_and_preserves_it() -> Result<()>
    {
        let path = std::env::temp_dir().join(format!(
            "claakecode-store-title-test-{}.sqlite3",
            Uuid::new_v4()
        ));
        let store = AppStore { path: path.clone() };
        let result = (|| -> Result<()> {
            store.migrate()?;
            let model = ModelRef::new("test", "model");
            let mut conversation = store.create_conversation("workspace", &model, "system")?;
            conversation
                .history
                .push(message(Role::User, "First request", None));

            store.save_conversation(&conversation)?;
            let loaded = store
                .load_conversation("workspace", &conversation.id)?
                .expect("conversation should exist");
            assert_eq!(loaded.title, "First request");
            assert_eq!(
                store.list_conversations("workspace")?[0].title,
                "First request"
            );

            let mut compacted = loaded;
            compacted.history = vec![
                message(
                    Role::User,
                    "Retained compacted request",
                    Some(json!({ "compaction_retained_user": true })),
                ),
                message(
                    Role::User,
                    "Compaction summary",
                    Some(json!({ "compaction_summary": true })),
                ),
                message(Role::User, "New post-compaction request", None),
            ];
            store.save_conversation(&compacted)?;
            let reloaded = store
                .load_conversation("workspace", &conversation.id)?
                .expect("conversation should exist");
            assert_eq!(reloaded.title, "First request");
            Ok(())
        })();
        let _ = fs::remove_file(path);
        result
    }

    #[test]
    fn title_from_history_uses_first_visible_user_text() {
        let history = vec![
            message(Role::Assistant, "Assistant text", None),
            message(
                Role::User,
                "Hidden system reminder",
                Some(json!({ "system_reminder": true })),
            ),
            message(Role::User, "Real user request", None),
        ];

        assert_eq!(
            title_from_history(&history).as_deref(),
            Some("Real user request")
        );
    }

    #[test]
    fn title_from_history_ignores_assistant_when_no_visible_user_text() {
        let history = vec![
            message(
                Role::User,
                "Implement completely this plan",
                Some(json!({ "system_reminder": true })),
            ),
            message(Role::Assistant, "I'll start implementing the plan.", None),
        ];

        assert_eq!(title_from_history(&history), None);
    }

    fn descriptor(name: &str, description: &str) -> ToolDescriptor {
        ToolDescriptor {
            name: name.to_string(),
            description: description.to_string(),
            input_schema: json!({ "type": "object" }),
        }
    }

    #[test]
    fn requires_approval_defaults_to_false_without_field() {
        let settings: ToolSettings =
            serde_json::from_str(r#"{"tools":[{"name":"bash"},{"name":"python","requireApproval":true}]}"#)
                .unwrap();
        assert!(!settings.requires_approval("bash"));
        assert!(settings.requires_approval("python"));
        assert!(!settings.requires_approval("read"));
    }

    #[test]
    fn tool_settings_ignore_legacy_saved_descriptions_without_user_override() {
        let settings = ToolSettings {
            tools: vec![ToolConfig {
                name: "edit_file".to_string(),
                description: "old default from database".to_string(),
                enabled: true,
                description_override: false,
                default_description: String::new(),
                require_approval: false,
            }],
            ..ToolSettings::default()
        }
        .normalized();

        let tools =
            settings.apply_to_descriptors(vec![descriptor("edit_file", "new code default")]);

        assert_eq!(tools[0].description, "new code default");
    }

    #[test]
    fn tool_settings_persist_only_descriptions_that_differ_from_catalog_default() {
        let settings = ToolSettings {
            tools: vec![
                ToolConfig {
                    name: "read".to_string(),
                    description: "read default".to_string(),
                    enabled: true,
                    description_override: false,
                    default_description: "read default".to_string(),
                    require_approval: false,
                },
                ToolConfig {
                    name: "edit_file".to_string(),
                    description: "custom edit instructions".to_string(),
                    enabled: true,
                    description_override: false,
                    default_description: "edit default".to_string(),
                    require_approval: false,
                },
            ],
            ..ToolSettings::default()
        }
        .normalized_for_catalog(&[
            descriptor("read", "read default"),
            descriptor("edit_file", "edit default"),
        ]);

        assert_eq!(settings.tools[0].description, "");
        assert!(!settings.tools[0].description_override);
        assert_eq!(settings.tools[1].description, "custom edit instructions");
        assert!(settings.tools[1].description_override);
    }

    #[test]
    fn tool_settings_apply_user_description_override() {
        let settings = ToolSettings {
            tools: vec![ToolConfig {
                name: "edit_file".to_string(),
                description: "custom edit instructions".to_string(),
                enabled: true,
                description_override: true,
                default_description: String::new(),
                require_approval: false,
            }],
            ..ToolSettings::default()
        }
        .normalized();

        let tools =
            settings.apply_to_descriptors(vec![descriptor("edit_file", "new code default")]);

        assert_eq!(tools[0].description, "custom edit instructions");
    }

    #[test]
    fn database_settings_round_trip_and_activity_cap() {
        use crate::database::{
            DatabaseActivityEntry, DatabaseActivityOperation, DatabaseActivityStatus,
            DatabaseSettings, DatabaseSourceConfig, DatabaseSourceEngine,
        };

        let store = AppStore::in_memory().expect("in-memory store");
        let settings = DatabaseSettings {
            sources: vec![DatabaseSourceConfig {
                id: "src-1".into(),
                name: "primary".into(),
                engine: DatabaseSourceEngine::Sqlite,
                enabled: true,
                sqlite: crate::database::DatabaseSqliteConfig {
                    file_path: "/tmp/claake-test.sqlite".into(),
                    create_if_missing: true,
                },
                ..DatabaseSourceConfig::default()
            }],
        };
        let saved = store
            .save_database_settings(&settings)
            .expect("save database settings");
        assert_eq!(saved.sources.len(), 1);
        let loaded = store
            .load_database_settings()
            .expect("load database settings");
        assert_eq!(loaded.sources.len(), 1);
        assert_eq!(loaded.sources[0].name, "primary");

        for i in 0..600 {
            let entry = DatabaseActivityEntry {
                id: format!("e-{i}"),
                source_id: "src-1".into(),
                source_name: "primary".into(),
                engine: DatabaseSourceEngine::Sqlite,
                operation: DatabaseActivityOperation::Read,
                query_preview: String::new(),
                status: DatabaseActivityStatus::Ok,
                timestamp_ms: i as i64,
                duration_ms: 1,
                rows_returned: None,
                rows_affected: None,
                error: None,
            };
            store
                .append_database_source_activity(&entry)
                .expect("append activity");
        }
        let listed = store
            .list_database_source_activity("src-1", Some(1000))
            .expect("list activity");
        assert!(
            listed.len() <= 500,
            "activity cap 500 (got {})",
            listed.len()
        );
        // Most recent first.
        assert_eq!(listed.first().unwrap().id, "e-599");

        store
            .clear_database_source_activity("src-1")
            .expect("clear activity");
        let listed = store
            .list_database_source_activity("src-1", None)
            .expect("relist activity");
        assert!(listed.is_empty());
    }

    #[test]
    fn unreadable_database_config_is_an_error_and_never_overwritten() {
        use crate::database::{
            DatabaseSettings, DatabaseSourceConfig, DatabaseSourceEngine, DatabaseSqliteConfig,
        };
        let store = AppStore::in_memory().expect("in-memory store");
        let raw = r#"{"sources":[{"engine":"cassandra"}]}"#;
        let write = |key: &str, json: &str| {
            store
                .connection()
                .unwrap()
                .execute(
                    "insert or replace into app_settings (key, value_json, updated_at_ms) values (?1, ?2, 0)",
                    params![key, json],
                )
                .unwrap();
        };
        let read = |key: &str| {
            store
                .connection()
                .unwrap()
                .query_row(
                    "select value_json from app_settings where key = ?1",
                    params![key],
                    |row| row.get::<_, String>(0),
                )
                .unwrap()
        };
        write(DATABASE_SETTINGS_KEY, raw);
        assert!(store.load_database_settings().is_err());
        let replacement = DatabaseSettings {
            sources: vec![DatabaseSourceConfig {
                id: "a".into(),
                name: "a".into(),
                engine: DatabaseSourceEngine::Sqlite,
                sqlite: DatabaseSqliteConfig { file_path: "/tmp/a.sqlite".into(), create_if_missing: true },
                ..DatabaseSourceConfig::default()
            }],
        };
        assert!(store.save_database_settings(&replacement).is_err());
        assert_eq!(read(DATABASE_SETTINGS_KEY), raw);

    }

    fn secret_source(id: &str) -> crate::database::DatabaseSourceConfig {
        use crate::database::{DatabaseCredentialMode, DatabaseSourceConfig, DatabaseSourceEngine};
        let mut source = DatabaseSourceConfig {
            id: id.into(),
            name: id.into(),
            engine: DatabaseSourceEngine::Postgres,
            credential_mode: DatabaseCredentialMode::Fields,
            ..DatabaseSourceConfig::default()
        };
        source.fields.host = "db.local".into();
        source.fields.user = "u".into();
        source.fields.database = "db".into();
        source.fields.password = "pw-field".into();
        source.supabase_rest.anon_key = "anon-key".into();
        source.supabase_rest.service_role_key = "service-key".into();
        source.connection_string = "postgres://u:pw-url@h/db".into();
        source
    }

    fn assert_no_secret(json: &str) {
        for secret in ["pw-field", "pw-url", "anon-key", "service-key"] {
            assert!(!json.contains(secret), "{secret} leaked");
        }
    }

    #[test]
    fn database_secrets_stay_out_of_the_settings_and_the_ui_view() {
        let store = AppStore::in_memory().unwrap();
        let settings = DatabaseSettings { sources: vec![secret_source("a")] };
        let saved = store.save_database_settings(&settings).unwrap();
        assert_no_secret(&serde_json::to_string(&saved).unwrap());
        let view = store.load_database_settings().unwrap().redacted();
        let json = serde_json::to_string(&view).unwrap();
        assert_no_secret(&json);
        assert!(json.contains("postgres://u:********@h/db"));
        assert!(view.sources[0].secrets_saved.password && view.sources[0].secrets_saved.anon_key);
        let stored: String = store
            .connection()
            .unwrap()
            .query_row("select value_json from app_settings where key = ?1", params![DATABASE_SETTINGS_KEY], |r| r.get(0))
            .unwrap();
        assert_no_secret(&stored);

        // The Rust side still reads the real values.
        let loaded = store.load_database_settings().unwrap();
        let full = &loaded.sources[0];
        assert_eq!(full.fields.password, "pw-field");
        assert_eq!(full.connection_string, "postgres://u:pw-url@h/db");
        assert_eq!(full.supabase_rest.service_role_key, "service-key");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(store.database_secrets_path()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn unchanged_database_secret_is_kept_and_cleared_on_request() {
        let store = AppStore::in_memory().unwrap();
        store.save_database_settings(&DatabaseSettings { sources: vec![secret_source("a")] }).unwrap();

        // The UI sends back what it received: masked URL, empty secrets.
        let mut edited = store.load_database_settings().unwrap().redacted().sources.remove(0);
        edited.name = "renamed".into();
        edited.supabase_rest.anon_key = "new-anon".into();
        edited.clear_secrets.service_role_key = true;
        store.save_database_settings(&DatabaseSettings { sources: vec![edited] }).unwrap();

        let loaded = store.load_database_settings().unwrap();
        let full = &loaded.sources[0];
        assert_eq!(full.name, "renamed");
        assert_eq!(full.fields.password, "pw-field");
        assert_eq!(full.connection_string, "postgres://u:pw-url@h/db");
        assert_eq!(full.supabase_rest.anon_key, "new-anon");
        assert_eq!(full.supabase_rest.service_role_key, "");

        let draft = store.load_database_settings().unwrap().redacted().sources.remove(0);
        assert_eq!(store.resolve_database_source(draft).unwrap().fields.password, "pw-field");
    }

    #[test]
    fn plaintext_database_secrets_are_migrated_out_of_the_settings_json() {
        let store = AppStore::in_memory().unwrap();
        let legacy = serde_json::to_string(&DatabaseSettings { sources: vec![secret_source("a")] }).unwrap();
        store
            .connection()
            .unwrap()
            .execute(
                "insert into app_settings (key, value_json, updated_at_ms) values (?1, ?2, 0)",
                params![DATABASE_SETTINGS_KEY, legacy],
            )
            .unwrap();
        let full = store.load_database_settings().unwrap();
        assert_eq!(full.sources[0].fields.password, "pw-field");
        let stored: String = store
            .connection()
            .unwrap()
            .query_row("select value_json from app_settings where key = ?1", params![DATABASE_SETTINGS_KEY], |r| r.get(0))
            .unwrap();
        assert_no_secret(&stored);
        let file = std::fs::read_to_string(store.database_secrets_path()).unwrap();
        assert!(file.contains("pw-field") && file.contains("pw-url"));
    }

    fn activity(id: &str, source_id: &str, timestamp_ms: i64) -> crate::database::DatabaseActivityEntry {
        use crate::database::{DatabaseActivityEntry, DatabaseActivityOperation, DatabaseActivityStatus, DatabaseSourceEngine};
        DatabaseActivityEntry {
            id: id.into(),
            source_id: source_id.into(),
            source_name: source_id.into(),
            engine: DatabaseSourceEngine::Sqlite,
            operation: DatabaseActivityOperation::Read,
            query_preview: String::new(),
            status: DatabaseActivityStatus::Refused,
            timestamp_ms,
            duration_ms: 0,
            rows_returned: None,
            rows_affected: None,
            error: None,
        }
    }

    #[test]
    fn deleting_a_source_purges_its_activity_and_secrets() {
        let store = AppStore::in_memory().unwrap();
        store
            .save_database_settings(&DatabaseSettings { sources: vec![secret_source("a"), secret_source("b")] })
            .unwrap();
        store.append_database_source_activity(&activity("1", "a", 1)).unwrap();
        store.append_database_source_activity(&activity("2", "b", 2)).unwrap();
        let kept = store.load_database_settings().unwrap().redacted().sources.remove(1);
        store.save_database_settings(&DatabaseSettings { sources: vec![kept] }).unwrap();
        assert!(store.list_database_source_activity("a", None).unwrap().is_empty());
        assert_eq!(store.list_database_source_activity("", None).unwrap().len(), 1);
        assert!(!std::fs::read_to_string(store.database_secrets_path()).unwrap().contains("\"a\""));
    }

    #[test]
    fn concurrent_activity_appends_are_all_kept() {
        let store = AppStore::in_memory().unwrap();
        let handles: Vec<_> = (0..8)
            .map(|thread| {
                let store = store.clone();
                std::thread::spawn(move || {
                    for i in 0..10 {
                        store
                            .append_database_source_activity(&activity(&format!("{thread}-{i}"), "a", i))
                            .unwrap();
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        assert_eq!(store.list_database_source_activity("a", None).unwrap().len(), 80);
    }

    #[test]
    fn stored_mssql_source_loads_as_disabled_error() {
        let store = AppStore::in_memory().expect("in-memory store");
        store
            .connection()
            .unwrap()
            .execute(
                "insert into app_settings (key, value_json, updated_at_ms) values (?1, ?2, 0)",
                params![
                    DATABASE_SETTINGS_KEY,
                    r#"{"sources":[{"id":"m","name":"old","engine":"mssql","connectionString":"sqlserver://h/db"}]}"#
                ],
            )
            .unwrap();
        let loaded = store.load_database_settings().unwrap();
        assert!(!loaded.sources[0].enabled);
        assert_eq!(
            loaded.sources[0].last_connection_status.status,
            crate::database::DatabaseConnectionState::Error
        );
    }

    #[test]
    fn database_settings_normalize_and_validate_unique_names() {
        use crate::database::{
            DatabaseSettings, DatabaseSourceConfig, DatabaseSourceEngine, DatabaseSqliteConfig,
        };
        let settings = DatabaseSettings {
            sources: vec![DatabaseSourceConfig {
                id: "".to_string(),
                name: " local ".to_string(),
                engine: DatabaseSourceEngine::Sqlite,
                sqlite: DatabaseSqliteConfig {
                    file_path: "/tmp/example.sqlite".to_string(),
                    create_if_missing: true,
                },
                default_row_limit: 50_000,
                default_timeout_ms: 10,
                ..DatabaseSourceConfig::default()
            }],
        }
        .normalized_for_save()
        .expect("valid database settings");

        assert_eq!(settings.sources[0].name, "local");
        assert!(!settings.sources[0].id.is_empty());
        assert_eq!(settings.sources[0].default_row_limit, 10_000);
        assert_eq!(settings.sources[0].default_timeout_ms, 1_000);

        let duplicate = DatabaseSettings {
            sources: vec![
                DatabaseSourceConfig {
                    id: "a".to_string(),
                    name: "Prod".to_string(),
                    engine: DatabaseSourceEngine::Sqlite,
                    sqlite: DatabaseSqliteConfig {
                        file_path: "/tmp/a.sqlite".to_string(),
                        create_if_missing: true,
                    },
                    ..DatabaseSourceConfig::default()
                },
                DatabaseSourceConfig {
                    id: "b".to_string(),
                    name: "prod".to_string(),
                    engine: DatabaseSourceEngine::Sqlite,
                    sqlite: DatabaseSqliteConfig {
                        file_path: "/tmp/b.sqlite".to_string(),
                        create_if_missing: true,
                    },
                    ..DatabaseSourceConfig::default()
                },
            ],
        };
        assert!(duplicate.normalized_for_save().is_err());
    }
}
