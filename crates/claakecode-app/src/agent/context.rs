use std::sync::Arc;

use tokio::sync::mpsc;

use claakecode_core::{ChatMessage, Provider, ServiceTier};

use crate::{
    BashTool, CreateImageTool, DatabaseTool, EditFileTool, GlobTool, GoalWorkflowState, GrepTool,
    McpToolRegistry, PartyTool, PythonTool, QuestionTool, ReadTool, SkillTool, SubAgentTool,
    TeamTool, ToDoListTool, TodoListState, ToolSettings, WebFetchTool, WebSearchTool, WriteFileTool,
};

use super::{
    cancel::{EngineCommand, TurnCancel},
    events::{AgentEvent, AgentEventScope},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AgentMode {
    #[default]
    Act,
    Ask,
    Plan,
    Goal,
}

/// Where the active run of a conversation lives (main chat only).
#[derive(Debug, Clone)]
pub struct RunHandle {
    pub workspace_root: std::path::PathBuf,
    pub conversation_id: String,
    /// Lot E3: command judged after a round that edited files (per-workspace setting).
    pub verify_command: Option<String>,
}

pub struct TurnContext {
    pub provider: Arc<dyn Provider>,
    pub model: claakecode_core::ModelRef,
    pub cache_key: Option<String>,
    pub cache_stable_message_count: usize,
    pub service_tier: Option<ServiceTier>,
    pub auto_compact: bool,
    pub mode: AgentMode,
    pub stop_questions: bool,
    pub system_prompt: String,
    pub history: Vec<ChatMessage>,
    pub todo_list: TodoListState,
    pub goal_workflow: GoalWorkflowState,
    pub bash: Arc<BashTool>,
    pub python: Arc<PythonTool>,
    pub glob: Arc<GlobTool>,
    pub grep: Arc<GrepTool>,
    pub read: Arc<ReadTool>,
    pub edit_file: Arc<EditFileTool>,
    pub write_file: Arc<WriteFileTool>,
    pub create_image: Arc<CreateImageTool>,
    pub todo_list_tool: Option<Arc<ToDoListTool>>,
    pub question: Option<Arc<QuestionTool>>,
    pub web_search: Arc<WebSearchTool>,
    pub web_fetch: Arc<WebFetchTool>,
    pub skill: Arc<SkillTool>,
    pub database: Arc<DatabaseTool>,
    pub mcp: Arc<McpToolRegistry>,
    pub subagents: Option<Arc<SubAgentTool>>,
    pub teams: Option<Arc<TeamTool>>,
    pub party: Option<Arc<PartyTool>>,
    pub tool_settings: ToolSettings,
    /// Limits of a Taff space; `None` in Claake Code.
    pub policy: Option<crate::space_policy::SpacePolicy>,
    pub event_scope: Option<AgentEventScope>,
    pub max_tool_rounds: usize,
    pub event_tx: mpsc::UnboundedSender<AgentEvent>,
    pub cancel: TurnCancel,
    pub cmd_rx: mpsc::UnboundedReceiver<EngineCommand>,
    pub run: Option<RunHandle>,
}

pub struct TurnOutput {
    pub history: Vec<ChatMessage>,
    pub todo_list: TodoListState,
    pub goal_workflow: GoalWorkflowState,
    pub interrupted: bool,
    pub compacted: bool,
}
