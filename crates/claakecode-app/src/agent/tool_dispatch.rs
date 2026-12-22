use std::{collections::HashMap, sync::Arc};

use serde_json::Value;
use tokio::sync::mpsc;

use crate::{
    tool_names, BashTool, CreateImageTool, DatabaseTool, EditFileTool, GlobTool, GrepTool,
    space_policy::SpacePolicy, McpToolRegistry, PartyTool, PythonTool, QuestionTool, ReadFingerprint, ReadTool, SkillTool,
    SubAgentTool, TeamTool, ToDoListTool, TodoListState, ToolRunResult, ToolSettings, WebFetchTool,
    WebSearchTool, WriteFileTool,
};

use super::{
    approval::request_approval,
    cancel::TurnCancel,
    context::AgentMode,
    events::{AgentEvent, AgentEventScope},
};

pub(super) fn should_wait_for_cooperative_cancel(
    name: &str,
    subagents: Option<&Arc<SubAgentTool>>,
    teams: Option<&Arc<TeamTool>>,
) -> bool {
    name.starts_with("subagent_")
        || teams
            .and_then(|tool| tool.summary_for_tool_name(name))
            .is_some()
        || subagents
            .and_then(|tool| tool.summary_for_tool_name(name))
            .is_some()
}

pub(super) async fn run_tool(
    bash: &BashTool,
    python: &PythonTool,
    glob: &GlobTool,
    grep: &GrepTool,
    read: &ReadTool,
    edit_file: &EditFileTool,
    write_file: &WriteFileTool,
    create_image: &CreateImageTool,
    todo_list_tool: Option<&ToDoListTool>,
    question: Option<&QuestionTool>,
    web_search: &WebSearchTool,
    web_fetch: &WebFetchTool,
    skill: &SkillTool,
    database: &DatabaseTool,
    mcp: &McpToolRegistry,
    subagents: Option<&SubAgentTool>,
    teams: Option<&TeamTool>,
    party: Option<&PartyTool>,
    tool_settings: &ToolSettings,
    policy: Option<&SpacePolicy>,
    read_fingerprints: &HashMap<String, ReadFingerprint>,
    todo_list: &mut TodoListState,
    mode: AgentMode,
    event_tx: &mpsc::UnboundedSender<AgentEvent>,
    event_scope: Option<&AgentEventScope>,
    cancel: &TurnCancel,
    tool_call_id: &str,
    name: &str,
    input: Value,
) -> ToolRunResult {
    let canonical_name = tool_names::canonical_tool_name(name);
    if mode == AgentMode::Ask && !ask_mode_tool_allowed(canonical_name) {
        return ToolRunResult::err(
            format!("{canonical_name} is unavailable in Ask mode"),
            Vec::new(),
        );
    }
    if !tool_settings.is_enabled(canonical_name) {
        return ToolRunResult::err(
            format!("{canonical_name} is disabled in Settings"),
            Vec::new(),
        );
    }
    if policy.is_some_and(|policy| !policy.allows_tool(canonical_name)) {
        return ToolRunResult::err(format!("{canonical_name} is unavailable in this project"), Vec::new());
    }
    if cancel.is_unattended() && !reads_only_here(canonical_name) && !mcp.reads_only(name).await {
        return ToolRunResult::err(format!("{canonical_name} is unavailable while the user is away"), Vec::new());
    }
    let needs_approval = tool_settings.requires_approval(canonical_name)
        || match policy {
            Some(policy) => policy.needs_approval(
                canonical_name,
                &input,
                mcp.may_change_things(name).await,
                crate::sandbox::is_available(),
            ),
            None => false,
        };
    if canonical_name == crate::DATABASE_EXECUTE_QUERY_TOOL {
        return database.run_execute_query(input, mode, needs_approval, |detail| async move {
            question.is_some() && request_approval(
                cancel, event_tx, event_scope, tool_call_id, crate::DATABASE_EXECUTE_QUERY_TOOL, detail, true,
            ).await
        }).await;
    }
    if mode != AgentMode::Ask && needs_approval {
        let detail = super::tool_summary::pretty_json(&input)
            .chars()
            .take(2_000)
            .collect();
        if !request_approval(cancel, event_tx, event_scope, tool_call_id, canonical_name, detail, policy.is_none())
            .await
        {
            return ToolRunResult::err(
                format!("{canonical_name} was not approved by the user"),
                Vec::new(),
            );
        }
    }
    if canonical_name == tool_names::BASH {
        bash.run(input).await
    } else if canonical_name == tool_names::BASH_INPUT {
        bash.run_input(input).await
    } else if canonical_name == tool_names::PYTHON {
        python.run(input).await
    } else if canonical_name == tool_names::GLOB {
        glob.run(input).await
    } else if canonical_name == tool_names::GREP {
        grep.run(input).await
    } else if canonical_name == "mgrep" {
        grep.run_mgrep(input).await
    } else if canonical_name == tool_names::READ {
        read.run(input).await
    } else if canonical_name == tool_names::EDIT_FILE {
        if mode == AgentMode::Plan {
            return ToolRunResult::err("edit_file is unavailable in Plan mode", Vec::new());
        }
        edit_file.run(input, read_fingerprints).await
    } else if canonical_name == tool_names::WRITE_FILE {
        if mode == AgentMode::Plan {
            return ToolRunResult::err("write_file is unavailable in Plan mode", Vec::new());
        }
        write_file.run(input, read_fingerprints).await
    } else if canonical_name == tool_names::CREATE_IMAGE {
        if mode == AgentMode::Plan {
            return ToolRunResult::err("create_image is unavailable in Plan mode", Vec::new());
        }
        create_image.run(input).await
    } else if crate::office::is_office_tool(canonical_name) {
        if policy.is_none() || (mode == AgentMode::Plan && canonical_name == tool_names::CREATE_DOCUMENT) {
            return ToolRunResult::err(format!("{canonical_name} is unavailable here"), Vec::new());
        }
        crate::office::run(read.workspace_root(), canonical_name, input).await
    } else if canonical_name == tool_names::PLAN_REQUEST {
        if policy.is_none() || mode == AgentMode::Plan {
            return ToolRunResult::err("plan_request is unavailable here", Vec::new());
        }
        crate::planning::run(read.workspace_root(), input)
    } else if crate::research::is_research_tool(canonical_name) {
        if !crate::research::is_research_space(read.workspace_root()) {
            return ToolRunResult::err(format!("{canonical_name} is unavailable here"), Vec::new());
        }
        crate::research::run(read.workspace_root(), canonical_name, input).await
    } else if canonical_name == tool_names::TODO_LIST {
        let Some(todo_list_tool) = todo_list_tool else {
            return ToolRunResult::err("todo_list is unavailable in this context", Vec::new());
        };
        todo_list_tool.run(input, todo_list).await
    } else if canonical_name == tool_names::QUESTION {
        let Some(question) = question else {
            return ToolRunResult::err("question is unavailable in this context", Vec::new());
        };
        question.run(tool_call_id, input, cancel).await
    } else if canonical_name == tool_names::WEB_SEARCH {
        web_search.run(input).await
    } else if canonical_name == tool_names::WEB_FETCH {
        web_fetch.run(input).await
    } else if canonical_name == tool_names::SKILL {
        skill.run(input).await
    } else if canonical_name == tool_names::PARTY_POST || canonical_name == tool_names::PARTY_READ {
        let Some(party) = party else {
            return ToolRunResult::err(
                "Aucun outil Party n'est connecté dans ce contexte. Connecte un outil permettant d'envoyer et de lire des messages dans /party.",
                Vec::new(),
            );
        };
        party
            .run(canonical_name, input)
            .unwrap_or_else(|| ToolRunResult::err(format!("unknown tool: {name}"), Vec::new()))
    } else if let Some(result) = database.run_metadata(canonical_name, input.clone()).await {
        result
    } else if name.starts_with("subagent_") {
        let Some(subagents) = subagents else {
            return ToolRunResult::err(format!("unknown tool: {name}"), Vec::new());
        };
        subagents
            .run(tool_call_id, name, input, mode, event_tx.clone())
            .await
            .unwrap_or_else(|| ToolRunResult::err(format!("unknown tool: {name}"), Vec::new()))
    } else if let Some(teams) = teams {
        if let Some(result) = teams
            .run(tool_call_id, name, input.clone(), mode, event_tx.clone())
            .await
        {
            result
        } else if let Some(result) = mcp.run_tool(name, input).await {
            result
        } else {
            ToolRunResult::err(format!("unknown tool: {name}"), Vec::new())
        }
    } else if let Some(result) = mcp.run_tool(name, input).await {
        result
    } else {
        ToolRunResult::err(format!("unknown tool: {name}"), Vec::new())
    }
}

/// Lecture seule, sans état partagé : peut tourner en même temps que ses voisines.
pub(super) fn is_parallel_safe(name: &str) -> bool {
    matches!(
        tool_names::canonical_tool_name(name),
        tool_names::READ
            | tool_names::GLOB
            | tool_names::GREP
            | tool_names::WEB_FETCH
            | tool_names::WEB_SEARCH
    )
}

/// Même dispatch que `run_tool` pour les outils de `is_parallel_safe`, sans porte (déjà passées au calcul du lot).
pub(super) async fn run_parallel_safe_tool(
    glob: &GlobTool,
    grep: &GrepTool,
    read: &ReadTool,
    web_search: &WebSearchTool,
    web_fetch: &WebFetchTool,
    name: &str,
    input: Value,
) -> ToolRunResult {
    match tool_names::canonical_tool_name(name) {
        tool_names::GLOB => glob.run(input).await,
        tool_names::GREP => grep.run(input).await,
        tool_names::READ => read.run(input).await,
        tool_names::WEB_SEARCH => web_search.run(input).await,
        tool_names::WEB_FETCH => web_fetch.run(input).await,
        _ => ToolRunResult::err(format!("unknown tool: {name}"), Vec::new()),
    }
}

/// Tools for a turn that nobody watches. No web and no command: a message read in an application could ask to
/// open an address that carries private data away.
fn reads_only_here(name: &str) -> bool {
    matches!(
        name,
        tool_names::READ | tool_names::GLOB | tool_names::GREP | tool_names::READ_DOCUMENT | tool_names::LOAD_MCP_TOOL
    )
}

fn ask_mode_tool_allowed(name: &str) -> bool {
    matches!(
        name,
        tool_names::GLOB
            | "mgrep"
            | tool_names::GREP
            | tool_names::READ
            | tool_names::READ_DOCUMENT
            | tool_names::SEARCH_PAPERS
            | tool_names::READ_PAPER
            | tool_names::WEB_SEARCH
            | tool_names::WEB_FETCH
            | crate::DATABASE_LIST_SOURCES_TOOL
            | crate::DATABASE_DESCRIBE_SCHEMA_TOOL
            | crate::DATABASE_EXECUTE_QUERY_TOOL
            | tool_names::PARTY_READ
            | tool_names::CLEAN_CONTEXT
    )
}

#[cfg(test)]
mod tests {
    use super::{ask_mode_tool_allowed, is_parallel_safe};
    use crate::tool_names;

    #[test]
    fn is_parallel_safe_only_for_read_only_tools() {
        for name in ["read", "glob", "grep", "web_fetch", "web_search"] {
            assert!(is_parallel_safe(name), "{name} should be parallel safe");
        }
        for name in ["bash", "edit_file", "write_file", "mgrep"] {
            assert!(!is_parallel_safe(name), "{name} should not be parallel safe");
        }
    }

    #[test]
    fn ask_mode_allows_only_read_and_research_tools() {
        for name in [
            tool_names::GLOB,
            tool_names::GREP,
            tool_names::READ,
            tool_names::WEB_SEARCH,
            tool_names::WEB_FETCH,
            tool_names::CLEAN_CONTEXT,
            crate::DATABASE_LIST_SOURCES_TOOL,
            crate::DATABASE_DESCRIBE_SCHEMA_TOOL,
            crate::DATABASE_EXECUTE_QUERY_TOOL,
        ] {
            assert!(ask_mode_tool_allowed(name), "{name} should be allowed");
        }
        for name in [
            tool_names::BASH,
            tool_names::PYTHON,
            tool_names::EDIT_FILE,
            tool_names::WRITE_FILE,
            tool_names::CREATE_IMAGE,
            tool_names::TODO_LIST,
        ] {
            assert!(!ask_mode_tool_allowed(name), "{name} should be blocked");
        }
    }
}
