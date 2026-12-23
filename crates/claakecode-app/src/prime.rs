//! Boundary for Prime Agent daemon v7 (pin f24bcccebcfc).
//! No Prime crates are linked; wire identifiers deliberately retain upstream names.
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub const PROTOCOL_VERSION: u32 = 7;
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

const SESSION_ALREADY_OPEN: &str =
    "session already open in another RLM engine process (quit Claake Code completely, including Claaky in the menu bar and the dev version, then reopen it)";
const PROVIDER_SIGN_IN_EXPIRED: &str =
    "provider sign-in expired or was revoked; send the message again, and reconnect the provider in Settings if it persists";

/// Only fixed categories cross the boundary; even short upstream strings can contain secrets.
fn error_category(raw: &str) -> &'static str {
    if raw.starts_with("Model not found:") { "model unavailable" }
    else if raw.starts_with("No API key found for ") { "provider authentication unavailable" }
    else if raw.starts_with("Unknown active session:") || raw.starts_with("Session not found:") { "session unavailable" }
    else if raw == "Session worker timed out" { "session worker timed out" }
    else if matches!(raw, "Supervisor is shutting down" | "supervisor is shutting down" | "Session is shutting down") { "daemon shutting down" }
    else if raw == "Worker authentication failed" { "worker authentication refused" }
    else if raw.starts_with("Invalid create config:") || raw.starts_with("Invalid thinking level") { "invalid session configuration" }
    else if raw.starts_with("Agent name \"") && raw.ends_with("\" is unavailable: an agent of that name already exists at depth 0 under this parent") { "another RLM session already uses this name" }
    else if raw.starts_with("continueRecent is not supported:") { "explicit sessionPath required" }
    else if raw.contains("is already active in") || raw.starts_with("This session is currently open in another") { SESSION_ALREADY_OPEN }
    else if raw.starts_with("Provider authentication failed") || raw.starts_with("Authentication failed for \"") { PROVIDER_SIGN_IN_EXPIRED }
    else { "unclassified failure (upstream details withheld)" }
}

fn response_error(frame: &Value) -> &str {
    frame["error"].as_str().or_else(|| frame["error"]["message"].as_str()).unwrap_or("")
}

/// Waits until the run, its queued follow-ups and its subagents have all settled.
fn completion_barrier(session_id: &str) -> Value {
    json!({"type":"wait_for_headless_completion","activeSessionId":session_id,"waitForRlmQuiescence":true})
}

fn rejection(kind: &str, frame: &Value) -> String {
    // Command names are caller-controlled too: display only known wire tags.
    let kind = match kind {
        "create" | "attach" | "abort" | "set_model" | "set_thinking_level" | "prompt" |
        "prompt_and_wait" | "list" | "shutdown" | "get_messages" | "get_available_models" |
        "wait_for_headless_completion" | "abort_and_clear_queue" | "abort_compaction" | "compact" => kind,
        _ => "unknown",
    };
    if frame["errorInfo"]["code"].as_str() == Some("session_already_active") {
        return format!("RLM engine rejected command `{kind}`: {SESSION_ALREADY_OPEN}");
    }
    format!("RLM engine rejected command `{kind}`: {}", error_category(response_error(frame)))
}

pub fn command_frame(id: &str, command: Value) -> Result<Value> {
    if command.get("type").and_then(Value::as_str).is_none() {
        bail!("RLM command requires a type");
    }
    Ok(json!({"type":"command", "id":id,
        "protocol":{"name":"prime-agent.daemon","version":PROTOCOL_VERSION},
        "command":command}))
}

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
#[cfg(windows)]
type Stream = tokio::net::windows::named_pipe::NamedPipeClient;

/// Opens the daemon endpoint: a socket file on Unix, a named pipe (`\\.\pipe\...`) on Windows.
#[cfg(unix)]
async fn open_stream(endpoint: &std::path::Path) -> std::io::Result<Stream> {
    tokio::net::UnixStream::connect(endpoint).await
}

#[cfg(windows)]
async fn open_stream(endpoint: &std::path::Path) -> std::io::Result<Stream> {
    // Every pipe instance may be serving another client for a moment: wait for a free one.
    const ERROR_PIPE_BUSY: i32 = 231;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint) {
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) && tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            result => return result,
        }
    }
}

pub struct Connection {
    reader: BufReader<tokio::io::ReadHalf<Stream>>,
    writer: tokio::io::WriteHalf<Stream>,
}

impl Connection {
    pub async fn connect(socket: &std::path::Path) -> Result<Self> {
        let stream = open_stream(socket).await.context("connect RLM engine")?;
        let (reader, writer) = tokio::io::split(stream);
        Ok(Self { reader: BufReader::new(reader), writer })
    }

    /// Returns the correlation ID; callers retain ownership of the connection.
    pub async fn send(&mut self, command: Value) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let mut bytes = serde_json::to_vec(&command_frame(&id, command)?)?;
        if bytes.len() >= MAX_FRAME_BYTES { bail!("RLM command exceeds frame limit"); }
        bytes.push(b'\n');
        self.writer.write_all(&bytes).await?;
        Ok(id)
    }

    /// A cancelled read must discard this connection: a partial frame may be consumed.
    /// No implicit reconnection or replay of mutations is performed here.
    pub async fn receive(&mut self) -> Result<Value> {
        loop {
            let mut frame = Vec::new();
            loop {
                let chunk = self.reader.fill_buf().await?;
                if chunk.is_empty() { bail!("RLM engine disconnected before response"); }
                let n = chunk.iter().position(|b| *b == b'\n').map(|n| n + 1).unwrap_or(chunk.len());
                if frame.len() + n > MAX_FRAME_BYTES { bail!("RLM engine frame exceeds limit"); }
                let complete = chunk[n - 1] == b'\n';
                frame.extend_from_slice(&chunk[..n]);
                self.reader.consume(n);
                if complete { break; }
            }
            if frame.iter().all(u8::is_ascii_whitespace) { continue; }
            return serde_json::from_slice(&frame).context("invalid RLM engine JSON");
        }
    }
}

/// A dedicated connection per command keeps abort independent of a running prompt.
/// Notifications received while awaiting a response are delivered to the caller.
/// Timeout/cancellation closes the connection: uncertain mutations must NOT be retried.
pub async fn call(
    socket: &std::path::Path,
    command: Value,
    timeout: Duration,
    mut on_event: impl FnMut(Value),
) -> Result<Value> {
    tokio::time::timeout(timeout, async {
        let mut connection = Connection::connect(socket).await?;
        let kind = command["type"].as_str().unwrap_or("?").to_string();
        let id = connection.send(command).await?;
        loop {
            let value = connection.receive().await?;
            if value["type"] == "response" && value["id"] == id {
                if value["success"] != true {
                    bail!("{}", rejection(&kind, &value));
                }
                return Ok(value.get("data").cloned().unwrap_or(Value::Null));
            }
            on_event(value);
        }
    }).await.context("RLM command timed out; outcome may be unknown, do not retry automatically")?
}

/// Host-neutral view of a Prime `session_event`. The UI never sees raw Prime JSON.
#[derive(Debug, Clone, PartialEq)]
pub enum PrimeEvent {
    TurnStarted,
    /// Cumulative assistant text (Prime sends the whole content on each update).
    AssistantText { text: String },
    /// Final text of one assistant message, with the tokens Prime measured for that model call.
    AssistantEnd { text: String, provider: String, model: String, usage: Option<claakecode_core::Usage> },
    ToolStarted { id: String, name: String, args: Value },
    /// `output` is the text blocks of the tool result; `restarted` is Prime's `kernelRestarted`.
    ToolFinished { id: String, name: String, is_error: bool, output: String, restarted: bool },
    /// Terminal for the run; `error` carries a bounded message when the turn failed.
    TurnEnded { error: Option<String> },
    /// Prime compacted the transcript: earlier prompt text may be gone from the model's context.
    /// `failure` is set when it gave up on an error: the context then keeps growing.
    /// Neither one: there was nothing to compact yet.
    CompactionEnded { compacted: bool, failure: Option<String> },
    /// Valid but unmapped: kept out of the transcript, never shown as success.
    Other(String),
}

/// Ordering metadata; callers drop `sequence <= last_seen` after a resync.
#[derive(Debug, Clone, PartialEq)]
pub struct PrimeEnvelope {
    pub session_id: String,
    pub sequence: Option<u64>,
    pub replayed: bool,
    pub event: PrimeEvent,
}

/// Prime normalises every provider like Anthropic: `input` excludes cache reads and writes,
/// `totalTokens` covers the whole prompt plus output.
pub(crate) fn prime_usage(usage: &Value) -> Option<claakecode_core::Usage> {
    let n = |key: &str| usage[key].as_u64().map(|v| u32::try_from(v).unwrap_or(u32::MAX));
    let (input, output) = (n("input")?, n("output")?);
    let (cache_read, cache_write) = (n("cacheRead").unwrap_or(0), n("cacheWrite").unwrap_or(0));
    let total = n("totalTokens")
        .unwrap_or_else(|| input.saturating_add(output).saturating_add(cache_read).saturating_add(cache_write));
    Some(claakecode_core::Usage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        cache_read_tokens: cache_read,
        cache_creation_tokens: cache_write,
        ..Default::default()
    })
}

/// Text blocks of a Prime tool result, one per line.
fn tool_result_text(result: &Value) -> String {
    let blocks = result["content"].as_array().map(Vec::as_slice).unwrap_or_default();
    blocks.iter().filter(|block| block["type"] == "text").filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>().join("\n")
}

/// Longest text of a Python cell or its output sent to the chat; the middle is dropped.
const TOOL_TEXT_CAP: usize = 20_000;

/// At most `max` characters of `text`, head and tail kept, never splitting a character.
fn cap_text(text: &str, max: usize) -> String {
    let total = text.chars().count();
    if total <= max { return text.to_string(); }
    let (head, tail) = (max / 2, max - max / 2);
    let head_end = text.char_indices().nth(head).map_or(text.len(), |(i, _)| i);
    let tail_start = text.char_indices().nth(total - tail).map_or(text.len(), |(i, _)| i);
    format!("{}\n... {} characters hidden ...\n{}", &text[..head_end], total - max, &text[tail_start..])
}

/// First line of the cell that is neither blank nor a comment, at most 120 characters.
fn cell_summary(code: &str) -> Option<String> {
    code.lines().map(str::trim).find(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| line.chars().take(120).collect())
}

/// Summary line and arguments of a tool card. A Python cell shows its first meaningful line.
fn tool_card(name: &str, args: &Value) -> (String, String) {
    if let Some(code) = args["code"].as_str().filter(|_| name == "ipython") {
        let summary = cell_summary(code).unwrap_or_else(|| name.to_string());
        return (summary, json!({ "code": cap_text(code, TOOL_TEXT_CAP) }).to_string());
    }
    (name.to_string(), cap_text(&serde_json::to_string_pretty(args).unwrap_or_default(), TOOL_TEXT_CAP))
}

fn assistant_text(message: &Value) -> Option<String> {
    if message["role"] != "assistant" { return None; }
    let text: String = message["content"].as_array()?.iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .collect();
    Some(text)
}

/// Returns `None` for frames that are not session events (responses, roster, hello...).
pub fn map_session_event(frame: &Value) -> Option<PrimeEnvelope> {
    if frame["type"] != "session_event" { return None; }
    let event = &frame["event"];
    let kind = event["type"].as_str()?;
    let str_of = |key: &str| event[key].as_str().unwrap_or_default().to_string();
    let mapped = match kind {
        "agent_start" => PrimeEvent::TurnStarted,
        "message_update" => match assistant_text(&event["message"]) {
            Some(text) => PrimeEvent::AssistantText { text },
            None => PrimeEvent::Other(kind.into()),
        },
        "message_end" => {
            let message = &event["message"];
            match assistant_text(message) {
                Some(text) => PrimeEvent::AssistantEnd {
                    text,
                    provider: message["provider"].as_str().unwrap_or_default().to_string(),
                    model: message["model"].as_str().unwrap_or_default().to_string(),
                    usage: prime_usage(&message["usage"]),
                },
                None => PrimeEvent::Other(kind.into()),
            }
        }
        "tool_execution_start" => PrimeEvent::ToolStarted {
            id: str_of("toolCallId"), name: str_of("toolName"), args: event["args"].clone(),
        },
        "tool_execution_end" => {
            // A Python exception comes back as a normal result: only Prime's own status marks it.
            let details = &event["result"]["details"];
            let failed = matches!(details["status"].as_str(), Some("error" | "aborted"));
            PrimeEvent::ToolFinished {
                id: str_of("toolCallId"), name: str_of("toolName"),
                is_error: event["isError"].as_bool().unwrap_or(false) || failed,
                output: tool_result_text(&event["result"]),
                restarted: details["kernelRestarted"].as_bool().unwrap_or(false),
            }
        }
        "agent_end" => {
            // A failed run ends with an assistant message whose stopReason is error/aborted.
            let last = event["messages"].as_array().and_then(|m| m.iter().rev().find(|m| m["role"] == "assistant"));
            let error = last.and_then(stop_error);
            PrimeEvent::TurnEnded { error }
        }
        "compaction_end" | "auto_compaction_end" => PrimeEvent::CompactionEnded {
            compacted: event["result"].is_object(),
            // Automatic failures carry a message without severity; a skip is a "warning". A manual one
            // is reported by the command that asked for it.
            failure: event["errorMessage"].as_str()
                .filter(|_| event["errorSeverity"] != "warning" && event["reason"] != "manual").map(str::to_owned),
        },
        other => PrimeEvent::Other(other.into()),
    };
    Some(PrimeEnvelope {
        session_id: frame["activeSessionId"].as_str().unwrap_or_default().to_string(),
        sequence: frame["meta"]["sequence"].as_u64(),
        replayed: frame["meta"]["replayed"].as_bool().unwrap_or(false),
        event: mapped,
    })
}

/// Direct sub-agents of `parent` (a live session id) in the daemon's `list` answer with `all: true`.
/// Status and activity follow Prime's own agent_observe rules: a session is running when its
/// activity is `working` or it is active; a passivated one has no live id and is completed.
pub fn direct_agents(list: &Value, parent: &str) -> Vec<crate::RlmAgentInfo> {
    let rows = list["sessions"].as_array().map(Vec::as_slice).unwrap_or_default();
    let text = |row: &Value, key: &str| row[key].as_str().unwrap_or_default().to_string();
    rows.iter().filter(|row| row["parentActiveSessionId"] == parent).map(|row| {
        let live = row["activeSessionId"].as_str().is_some();
        let flag = |key: &str| row[key].as_bool().unwrap_or(false);
        let running = live && (row["activity"] == "working" || flag("isSessionActive"));
        let model = &row["model"];
        let model = match (model["provider"].as_str(), model["id"].as_str().or(model["modelId"].as_str())) {
            (Some(provider), Some(id)) => format!("{provider}/{id}"),
            (None, Some(id)) => id.to_string(),
            _ => model.as_str().unwrap_or_default().to_string(),
        };
        crate::RlmAgentInfo {
            id: row["rlmChildId"].as_str().or(row["activeSessionId"].as_str()).unwrap_or_default().to_string(),
            name: text(row, "sessionName"),
            model,
            status: if row["workerState"] == "failed" { "error" } else if running { "running" } else { "completed" },
            activity: live.then(|| {
                if flag("isStreaming") && flag("isRunningTools") { Some("tool") }
                else if flag("isStreaming") { Some("model") }
                else if flag("isCompacting") { Some("compacting") }
                else if flag("isSessionActive") { Some("busy") }
                else { None }
            }).flatten(),
        }
    }).collect()
}

/// Converts Prime events to the existing `AgentEvent` stream so the current chat UI renders RLM turns.
/// Prime sends cumulative text; this emits only the new suffix. Sequences already seen are dropped
/// (replay after reattach), so a resync never duplicates text.
#[derive(Default)]
pub struct RlmStream {
    last_sequence: Option<u64>,
    text: String,
    text_open: bool,
    /// Tools started but not yet finished; closed on a terminal resync so the UI never spins.
    open_tools: Vec<String>,
    compacted: bool,
}

impl RlmStream {
    pub fn last_sequence(&self) -> Option<u64> { self.last_sequence }

    /// Whether a compaction ended since the last call.
    pub fn take_compacted(&mut self) -> bool { std::mem::take(&mut self.compacted) }

    /// A stream for a new turn on a session whose history ends at `sequence`.
    pub fn starting_after(sequence: u64) -> Self {
        Self { last_sequence: Some(sequence), ..Self::default() }
    }

    /// Reconciles after a reattach. With a complete replay nothing was missed. Otherwise the
    /// snapshot fills the gap: missing text suffix, open tools closed, and the turn end when
    /// Prime is no longer streaming. Returns the events and whether the turn is over.
    pub fn resync(&mut self, snapshot: &AttachSnapshot) -> (Vec<crate::AgentEvent>, bool) {
        use crate::AgentEvent as E;
        let mut out = Vec::new();
        if snapshot.replay_complete && snapshot.streaming {
            return (out, false);
        }
        // Events up to the snapshot are accounted for by the snapshot itself.
        self.last_sequence = Some(self.last_sequence.unwrap_or(0).max(snapshot.last_sequence));
        if snapshot.streaming {
            // Mid-run: the next cumulative message_update carries the full text; suffix logic
            // then emits only what is new.
            return (out, false);
        }
        for id in std::mem::take(&mut self.open_tools) {
            out.push(E::ToolFinished { id, output: String::new(), is_error: false,
                file_changes: Vec::new(), images: Vec::new(), meta: None });
        }
        let final_text = snapshot.last_assistant.as_ref().and_then(assistant_text).unwrap_or_default();
        // Only append a strict continuation of what was shown; never re-emit or rewrite.
        if let Some(rest) = final_text.strip_prefix(self.text.as_str()) {
            if !rest.is_empty() {
                if !self.text_open { self.text_open = true; out.push(E::TextStarted); }
                out.push(E::TextChunk { delta: rest.to_string() });
                self.text = final_text.clone();
            }
        }
        if self.text_open { self.text_open = false; out.push(E::TextFinished); }
        match snapshot.last_assistant.as_ref().and_then(stop_error) {
            Some(m) if m == "aborted" => out.push(E::Interrupted),
            Some(message) => out.push(E::Error { message }),
            None => out.push(E::TurnFinished { duration_ms: None }),
        }
        (out, true)
    }

    fn push_text(&mut self, text: String, out: &mut Vec<crate::AgentEvent>) {
        use crate::AgentEvent as E;
        if !self.text_open { self.text_open = true; out.push(E::TextStarted); }
        // A shorter or divergent text means a new assistant message: restart from scratch.
        let delta = match text.strip_prefix(self.text.as_str()) {
            Some(rest) => rest.to_string(),
            None => { out.push(E::TextFinished); out.push(E::TextStarted); text.clone() }
        };
        if !delta.is_empty() { out.push(E::TextChunk { delta }); }
        self.text = text;
    }

    pub fn push(&mut self, envelope: PrimeEnvelope) -> Vec<crate::AgentEvent> {
        use crate::AgentEvent as E;
        if let Some(seq) = envelope.sequence {
            if self.last_sequence.is_some_and(|last| seq <= last) { return Vec::new(); }
            self.last_sequence = Some(seq);
        }
        let mut out = Vec::new();
        match envelope.event {
            PrimeEvent::TurnStarted => { self.text.clear(); self.text_open = false; out.push(E::TurnStarted); }
            PrimeEvent::AssistantText { text } => self.push_text(text, &mut out),
            PrimeEvent::AssistantEnd { text, provider, model, usage } => {
                self.push_text(text, &mut out);
                // Prime owns the context window; the chat lowers the preferred one for a smaller model.
                if let Some(usage) = usage {
                    out.push(E::TokenUsage { provider, model, context_window: 0, preferred_window: COMPACTION_TRIGGER_TOKENS,
                        max_output_tokens: 0, usage });
                }
            }
            PrimeEvent::ToolStarted { id, name, args } => {
                if self.text_open { self.text_open = false; out.push(E::TextFinished); }
                self.text.clear();
                self.open_tools.push(id.clone());
                let (summary, args_pretty) = tool_card(&name, &args);
                out.push(E::ToolStarted { id: id.clone(), name });
                out.push(E::ToolReady { id, summary, args_pretty });
            }
            PrimeEvent::ToolFinished { id, is_error, output, restarted, .. } => {
                self.open_tools.retain(|open| open != &id);
                out.push(E::ToolFinished {
                    id, output: cap_text(&output, TOOL_TEXT_CAP), is_error, file_changes: Vec::new(), images: Vec::new(),
                    meta: restarted.then(|| json!({ "kernelRestarted": true })),
                });
            }
            PrimeEvent::TurnEnded { error } => {
                if self.text_open { self.text_open = false; out.push(E::TextFinished); }
                match error {
                    Some(m) if m == "aborted" => out.push(E::Interrupted),
                    Some(message) => out.push(E::Error { message }),
                    None => out.push(E::TurnFinished { duration_ms: None }),
                }
            }
            PrimeEvent::CompactionEnded { failure: Some(message), .. } => out.push(E::CompactionFailed { message }),
            PrimeEvent::CompactionEnded { compacted, failure: None } => {
                self.compacted = true;
                if compacted { out.push(E::ContextCompacted); }
            }
            PrimeEvent::Other(_) => {}
        }
        out
    }
}

/// Creates a persisted Prime session (persistence is required for RLM children). `cwd` is canonicalised.
pub async fn create_session(socket: &std::path::Path, cwd: &std::path::Path, name: &str, script: Option<&std::path::Path>) -> Result<String> {
    Ok(create_session_with(socket, cwd, name, script, None).await?.0)
}

/// Creates a session, or reopens the persisted one at `session_path` (Prime refuses
/// `continueRecent` by design). Returns the live id and the session file to store for reopening.
pub async fn create_session_with(
    socket: &std::path::Path, cwd: &std::path::Path, name: &str, script: Option<&std::path::Path>,
    session_path: Option<&str>,
) -> Result<(String, Option<String>)> {
    create_session_config(socket, cwd, name, script, session_path, None).await
}

/// Native Prime session: keep the base RLM prompt and append only host policy.
/// `harness` is not a create-config selector in the pinned daemon; do not invent one.
pub async fn create_rlm_session_with(
    socket: &std::path::Path, cwd: &std::path::Path, name: &str,
    session_path: Option<&str>, append_system_prompt: &str,
) -> Result<(String, Option<String>)> {
    let created = create_session_config(socket, cwd, name, None, session_path, Some(append_system_prompt)).await?;
    if created.1.as_deref().is_none_or(|path| path.trim().is_empty()) {
        bail!("RLM engine did not provide persisted RLM session");
    }
    Ok(created)
}

async fn create_session_config(
    socket: &std::path::Path, cwd: &std::path::Path, name: &str,
    script: Option<&std::path::Path>, session_path: Option<&str>, append_system_prompt: Option<&str>,
) -> Result<(String, Option<String>)> {
    let cwd = plain_path(std::fs::canonicalize(cwd).context("canonicalise session cwd")?);
    let mut config = json!({"cwd": cwd});
    if let Some(policy) = append_system_prompt { config["appendSystemPrompt"] = json!([policy]); }
    if let Some(script) = script { config["script"] = json!(plain_path(std::fs::canonicalize(script)?)); }
    let mut command = json!({"type":"create","name":name,"config":config});
    if let Some(path) = session_path { command["sessionPath"] = json!(path); }
    let data = call(socket, command, Duration::from_secs(60), |_| {}).await?;
    let id = data["activeSessionId"].as_str().map(str::to_string).context("RLM engine returned no session id")?;
    Ok((id, data["sessionFile"].as_str().map(str::to_string)))
}

/// Aborts through its own connection so it never waits behind the streaming one.
pub async fn abort_session(socket: &std::path::Path, session_id: &str) -> Result<()> {
    call(socket, json!({"type":"abort","activeSessionId":session_id}), Duration::from_secs(10), |_| {}).await.map(|_| ())
}

/// Selects the session model. Prime refuses unknown or signed-out providers; that refusal is
/// surfaced (never a silent fallback to another model). Returns the context size at which Prime
/// compacts with this model.
pub async fn set_model(socket: &std::path::Path, session_id: &str, provider: &str, model_id: &str) -> Result<u32> {
    call(
        socket,
        json!({"type":"set_model","activeSessionId":session_id,"provider":provider,"modelId":model_id}),
        Duration::from_secs(30),
        |_| {},
    )
    .await
    .map(|model| compacts_at(&model))
}

/// How a compaction asked from the chat ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManualCompaction {
    Done,
    NothingToCompact,
    Stopped,
}

/// Goes between the notes added to a turn and the words of the user. The engine finds the words by
/// this line, to keep them unchanged after a compaction (`USER_WORDS_START` in its `compaction_exec.rs`).
const USER_WORDS_START: &str = "[Claake: what follows is the user's own message.]";

pub fn mark_user_words(prompt: &str, text: &str) -> String {
    match prompt.strip_suffix(text) {
        Some(notes) if !notes.is_empty() => format!("{notes}{USER_WORDS_START}\n\n{text}"),
        _ => prompt.to_string(),
    }
}

/// Compacts the conversation now. Prime interrupts a running turn for it, so call it between turns,
/// then `resume_queue`. The end event is awaited, not the answer: Prime answers only after its own
/// memory review.
pub async fn compact_session(socket: &std::path::Path, session_id: &str, instruction: Option<&str>) -> Result<ManualCompaction> {
    let mut connection = Connection::connect(socket).await?;
    let attach = connection.send(json!({"type":"attach","activeSessionId":session_id})).await?;
    wait_response(&mut connection, &attach).await?;
    let mut command = json!({"type":"compact","activeSessionId":session_id});
    if let Some(instruction) = instruction { command["customInstructions"] = json!(instruction); }
    let command = connection.send(command).await?;
    let mut refused: Option<String> = None;
    loop {
        // Prime also answers "nothing to compact" and "stopped" with a refusal, sometimes before the
        // event that says which one it is.
        let frame = match &refused {
            None => connection.receive().await?,
            Some(reason) => match tokio::time::timeout(Duration::from_secs(5), connection.receive()).await {
                Ok(Ok(frame)) => frame,
                _ => bail!("{reason}"),
            },
        };
        if frame["type"] == "response" && frame["id"] == command {
            if frame["success"] == true { return Ok(ManualCompaction::Done); }
            refused = Some(rejection("compact", &frame));
            continue;
        }
        let event = &frame["event"];
        if event["type"] != "compaction_end" || frame["activeSessionId"] != session_id || frame["meta"]["replayed"] == true { continue; }
        if event["result"].is_object() { return Ok(ManualCompaction::Done); }
        if event["aborted"] == true { return Ok(ManualCompaction::Stopped); }
        if event["errorSeverity"] == "warning" { return Ok(ManualCompaction::NothingToCompact); }
        bail!("{}", event["errorMessage"].as_str().unwrap_or("Compaction failed"));
    }
}

/// Prime holds its queue back after a manual compaction, whatever its outcome: a finished program or
/// a sub-agent's message would no longer wake the chat. It answers with an error on an empty queue.
pub async fn resume_queue(socket: &std::path::Path, session_id: &str) {
    let _ = call(socket, json!({"type":"resume_queue","activeSessionId":session_id}), Duration::from_secs(10), |_| {}).await;
}

/// Stops the turn, what waits behind it, and a compaction: an aborted turn leaves that one running,
/// for minutes on a large chat.
pub async fn stop_session(socket: &std::path::Path, session_id: &str) -> Result<()> {
    for command in ["abort_and_clear_queue", "abort_compaction"] {
        call(socket, json!({"type":command,"activeSessionId":session_id}), Duration::from_secs(10), |_| {}).await?;
    }
    Ok(())
}

/// True when Prime refused a model because it is not in its catalog (as opposed to a missing
/// sign-in or a dead session). Only this refusal is fixed by declaring the model.
pub fn is_model_unavailable(error: &anyhow::Error) -> bool {
    error.to_string().ends_with(": model unavailable")
}

/// Applies a thinking level (Prime wire names: off, minimal, low, medium, high, xhigh, max).
/// Prime clamps it to what the session model supports.
pub async fn set_thinking_level(socket: &std::path::Path, session_id: &str, level: &str) -> Result<()> {
    call(
        socket,
        json!({"type":"set_thinking_level","activeSessionId":session_id,"level":level}),
        Duration::from_secs(30),
        |_| {},
    )
    .await
    .map(|_| ())
}

/// A Claake Code model Prime's offline catalog does not know yet. The daemon runs with
/// `PI_OFFLINE=1`, so its catalog stays at the pinned build: newer models are declared through
/// Prime's own `models.json` under the built-in provider, which supplies the API and base URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelDeclaration {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub reasoning: bool,
    /// Wire value sent for `max` (some providers only accept up to `xhigh`).
    pub max_effort: String,
    pub images: bool,
    pub context_window: u64,
    pub max_tokens: u64,
}

fn declaration_json(model: &ModelDeclaration) -> Value {
    let mut value = json!({
        "id": model.id,
        "name": model.name,
        "reasoning": model.reasoning,
        "input": if model.images { json!(["text", "image"]) } else { json!(["text"]) },
        "contextWindow": model.context_window.max(1),
        "maxTokens": model.max_tokens.max(1),
    });
    if model.reasoning {
        // `off` stays unmapped: each provider sends its own "no reasoning" value.
        // xhigh/max must be mapped explicitly or Prime treats them as unsupported.
        value["thinkingLevelMap"] = json!({
            "minimal": "low", "low": "low", "medium": "medium", "high": "high",
            "xhigh": "xhigh", "max": model.max_effort,
        });
    }
    value
}

/// Adds or replaces one model in Prime's `models.json`, keeping every other entry (other RLM
/// chats and Prime's remembered default model may rely on them). Unreadable content is replaced.
/// Prime rebuilds its registry on every model resolution, so a running daemon picks it up.
pub fn declare_model(agent_dir: &std::path::Path, model: &ModelDeclaration) -> Result<()> {
    std::fs::create_dir_all(agent_dir).context("create RLM agent dir")?;
    let target = agent_dir.join("models.json");
    let mut document = std::fs::read(&target)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .filter(|doc| doc["providers"].is_object())
        .unwrap_or_else(|| json!({"providers": {}}));
    let provider = &mut document["providers"][model.provider.as_str()];
    if !provider["models"].is_array() {
        provider["models"] = json!([]);
    }
    let list = provider["models"].as_array_mut().expect("models is an array");
    list.retain(|entry| entry["id"] != model.id.as_str());
    list.push(declaration_json(model));
    let temp = agent_dir.join(".models.json.tmp");
    std::fs::write(&temp, serde_json::to_vec_pretty(&document)?).context("write RLM models file")?;
    std::fs::rename(&temp, &target).context("install RLM models file")?;
    Ok(())
}

/// Context size at which Prime compacts by itself, even when the model window is larger.
const COMPACTION_TRIGGER_TOKENS: u32 = 900_000;
/// What Prime keeps free below the model window: the next reply and a safety margin.
const COMPACTION_ROOM: (u64, u64) = (32_000, 16_384);

/// Context size at which Prime compacts with this model (its wire description): the trigger, or
/// sooner when the window is smaller. Same rule as Prime's `compaction_threshold`.
fn compacts_at(model: &Value) -> u32 {
    let window = model["contextWindow"].as_u64().unwrap_or(0);
    let (reply, margin) = COMPACTION_ROOM;
    let reply = model["maxTokens"].as_u64().unwrap_or(0).min(reply);
    let ceiling = (window * 95 / 100).min(window.saturating_sub(reply + margin));
    u32::try_from(ceiling).ok().filter(|size| *size > 0).map_or(COMPACTION_TRIGGER_TOKENS, |size| size.min(COMPACTION_TRIGGER_TOKENS))
}
/// Bench-only early compaction: bench tasks are far shorter than the standard trigger.
const EARLY_TRIGGER_TOKENS: u64 = 30_000;
const EARLY_KEEP_RECENT_TOKENS: u64 = 6_000;

/// How the engine compacts. Only benchmarks use the early profiles, in their own data dir; the
/// two differ only by `compaction.dropKeptThinking`, which an older engine ignores.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CompactionProfile {
    #[default]
    Standard,
    EarlyKeepReasoning,
    EarlyDropReasoning,
}

/// Reads Prime's `settings.json`, applies `edit`, and writes it back atomically. Every other key
/// is kept (Prime stores its own preferences there). A missing file is created; content that is
/// not a JSON object is left untouched.
fn edit_prime_settings(agent_dir: &std::path::Path, edit: impl FnOnce(&mut Value)) -> Result<()> {
    std::fs::create_dir_all(agent_dir).context("create RLM agent dir")?;
    let target = agent_dir.join("settings.json");
    let mut document = match std::fs::read(&target) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes) {
            Ok(document) if document.is_object() => document,
            _ => {
                tracing::warn!(path = %target.display(), "Prime settings.json is not a JSON object; left untouched");
                return Ok(());
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(error) => return Err(error).context("read RLM settings file"),
    };
    edit(&mut document);
    let temp = agent_dir.join(".settings.json.tmp");
    std::fs::write(&temp, serde_json::to_vec_pretty(&document)?).context("write RLM settings file")?;
    std::fs::rename(&temp, &target).context("install RLM settings file")?;
    Ok(())
}

fn apply_prime_settings(agent_dir: &std::path::Path, profile: CompactionProfile) -> Result<()> {
    edit_prime_settings(agent_dir, |document| {
        if !document["compaction"].is_object() {
            document["compaction"] = json!({});
        }
        let compaction = &mut document["compaction"];
        match profile {
            CompactionProfile::Standard => compaction["triggerTokens"] = json!(COMPACTION_TRIGGER_TOKENS),
            CompactionProfile::EarlyKeepReasoning | CompactionProfile::EarlyDropReasoning => {
                compaction["triggerTokens"] = json!(EARLY_TRIGGER_TOKENS);
                compaction["keepRecentTokens"] = json!(EARLY_KEEP_RECENT_TOKENS);
                compaction["dropKeptThinking"] = json!(profile == CompactionProfile::EarlyDropReasoning);
            }
        }
    })
}

/// What happens to the reasoning of the messages kept across a compaction. `Default` leaves the
/// engine's own behaviour: the key is absent from `settings.json`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReasoningAfterCompaction {
    #[default]
    Default,
    Keep,
    Drop,
}

/// The user's choice, stored as `compaction.dropKeptThinking` in the real chat's `settings.json`.
/// Standard compaction never touches that key, so the choice survives engine restarts.
pub fn read_reasoning_after_compaction(agent_dir: &std::path::Path) -> ReasoningAfterCompaction {
    let document = std::fs::read(agent_dir.join("settings.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    match document.as_ref().and_then(|d| d["compaction"]["dropKeptThinking"].as_bool()) {
        Some(true) => ReasoningAfterCompaction::Drop,
        Some(false) => ReasoningAfterCompaction::Keep,
        None => ReasoningAfterCompaction::Default,
    }
}

pub fn write_reasoning_after_compaction(agent_dir: &std::path::Path, choice: ReasoningAfterCompaction) -> Result<()> {
    edit_prime_settings(agent_dir, |document| {
        if !document["compaction"].is_object() {
            document["compaction"] = json!({});
        }
        let compaction = document["compaction"].as_object_mut().expect("compaction is an object");
        match choice {
            ReasoningAfterCompaction::Default => { compaction.remove("dropKeptThinking"); }
            ReasoningAfterCompaction::Keep => { compaction.insert("dropKeptThinking".into(), json!(false)); }
            ReasoningAfterCompaction::Drop => { compaction.insert("dropKeptThinking".into(), json!(true)); }
        }
    })
}

/// Returns the response `data`. Session events arriving before the response are dropped:
/// the attach snapshot already covers them.
async fn wait_response(connection: &mut Connection, id: &str) -> Result<Value> {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(30), connection.receive())
            .await.context("RLM attach timed out")??;
        if frame["type"] == "response" && frame["id"] == id {
            if frame["success"] != true { bail!("{}", rejection("attach", &frame)); }
            return Ok(frame["data"].clone());
        }
    }
}

/// What an attach response says about the session (daemon protocol v7).
#[derive(Debug, Clone, PartialEq)]
pub struct AttachSnapshot {
    pub generation: Option<String>,
    pub last_sequence: u64,
    /// Prime never replays missed events: `false` means events were lost and the
    /// snapshot is the only source of truth for the gap.
    pub replay_complete: bool,
    pub streaming: bool,
    /// Last message of the transcript, when it is an assistant message.
    pub last_assistant: Option<Value>,
}

pub fn parse_attach(data: &Value) -> AttachSnapshot {
    let snapshot = &data["snapshot"];
    let last_sequence = snapshot["lastEventSequence"].as_u64()
        .or_else(|| data["lastEventSequence"].as_u64()).unwrap_or(0);
    let cursor = if snapshot["lastEventCursor"].is_object() { &snapshot["lastEventCursor"] } else { &data["lastEventCursor"] };
    let messages = snapshot["messages"].as_array().or_else(|| data["messages"].as_array());
    AttachSnapshot {
        generation: cursor["generation"].as_str().map(str::to_string),
        last_sequence,
        replay_complete: data["replay"]["status"] == "complete",
        streaming: snapshot["state"]["isStreaming"].as_bool().unwrap_or(false),
        last_assistant: messages.and_then(|m| m.last()).filter(|m| m["role"] == "assistant").cloned(),
    }
}

fn stop_error(message: &Value) -> Option<String> {
    match message["stopReason"].as_str().unwrap_or_default() {
        "aborted" => Some("aborted".into()),
        "error" => Some(format!("RLM run failed: {}", error_category(message["errorMessage"].as_str().unwrap_or("")))),
        _ => None,
    }
}

const MAX_RECONNECTS: u32 = 3;

/// Sends one prompt and streams `AgentEvent`s until the run ends. Replayed (historic) events are dropped.
/// Send a prompt and wait for the daemon's settled queue, not an intermediate agent_end.
pub async fn run_prompt(
    socket: &std::path::Path, session_id: &str, text: &str, max_idle: Duration,
    on_event: impl FnMut(crate::AgentEvent),
) -> Result<()> {
    run_prompt_with_compaction(socket, session_id, text, max_idle, on_event, || {}).await
}

/// Like `run_prompt`, and calls `on_compaction` for each compaction Prime finished during the run.
pub async fn run_prompt_with_compaction(
    socket: &std::path::Path, session_id: &str, text: &str, max_idle: Duration,
    on_event: impl FnMut(crate::AgentEvent), on_compaction: impl FnMut(),
) -> Result<()> {
    drive_session(socket, session_id, Some(text), max_idle, None, on_event, on_compaction).await
}

/// Retain the attach while idle so background completions and continuations stay visible.
pub async fn observe_session(
    socket: &std::path::Path, session_id: &str,
    ready: tokio::sync::oneshot::Sender<()>,
    on_event: impl FnMut(crate::AgentEvent),
) -> Result<()> {
    observe_session_with_compaction(socket, session_id, ready, on_event, || {}).await
}

/// Like `observe_session`, and calls `on_compaction` when Prime finished compacting the transcript.
pub async fn observe_session_with_compaction(
    socket: &std::path::Path, session_id: &str,
    ready: tokio::sync::oneshot::Sender<()>,
    on_event: impl FnMut(crate::AgentEvent),
    on_compaction: impl FnMut(),
) -> Result<()> {
    drive_session(socket, session_id, None, Duration::from_secs(30 * 60), Some(ready), on_event, on_compaction).await
}

async fn drive_session(
    socket: &std::path::Path, session_id: &str, text: Option<&str>, max_idle: Duration,
    mut ready: Option<tokio::sync::oneshot::Sender<()>>,
    mut on_event: impl FnMut(crate::AgentEvent),
    mut on_compaction: impl FnMut(),
) -> Result<()> {
    let retained = text.is_none();
    let mut connection = Connection::connect(socket).await?;
    let attach = connection.send(json!({"type":"attach","activeSessionId":session_id})).await?;
    let initial = parse_attach(&wait_response(&mut connection, &attach).await?);
    let mut generation = initial.generation;
    let mut prompt = if let Some(text) = text {
        Some(connection.send(json!({"type":"prompt","activeSessionId":session_id,"message":text})).await?)
    } else { None };
    let mut stream = RlmStream::starting_after(initial.last_sequence);
    let mut active = initial.streaming;
    if active { on_event(crate::AgentEvent::TurnStarted); }
    let mut settlement: Option<String> = if active {
        Some(connection.send(completion_barrier(session_id)).await?)
    } else { None };
    let mut terminal = None;
    let mut reconnects = 0;
    if let Some(ready) = ready.take() { let _ = ready.send(()); }
    loop {
        let received = if retained && !active { Ok(connection.receive().await) }
            else { tokio::time::timeout(max_idle, connection.receive()).await };
        let frame = match received {
            Err(_) => bail!("RLM run stalled; outcome unknown"),
            Ok(Ok(frame)) => frame,
            Ok(Err(err)) => {
                reconnects += 1;
                if reconnects > MAX_RECONNECTS {
                    return Err(err.context("RLM engine connection lost; outcome unknown"));
                }
                tokio::time::sleep(Duration::from_millis(200 * u64::from(reconnects))).await;
                let Ok(mut fresh) = Connection::connect(socket).await else { continue };
                let cursor = json!({"activeSessionId":session_id,"generation":generation,
                    "sequence":stream.last_sequence().unwrap_or(initial.last_sequence)});
                let Ok(id) = fresh.send(json!({"type":"attach","activeSessionId":session_id,"resumeCursor":cursor})).await else { continue };
                let snapshot = match wait_response(&mut fresh, &id).await {
                    Ok(data) => parse_attach(&data), Err(_) => continue,
                };
                if snapshot.generation.is_some() && generation.is_some() && snapshot.generation != generation {
                    bail!("RLM engine restarted during the run; outcome unknown");
                }
                generation = snapshot.generation.clone().or(generation);
                connection = fresh;
                settlement = None;
                let (events, ended) = stream.resync(&snapshot);
                for event in events { on_event(event); }
                if ended {
                    active = false;
                    if !retained { return Ok(()); }
                } else {
                    active = true;
                    settlement = Some(connection.send(completion_barrier(session_id)).await?);
                }
                continue;
            }
        };
        if frame["type"] == "response" {
            let id = frame["id"].as_str();
            if prompt.as_deref() == id && prompt.is_some() {
                if frame["success"] != true { bail!("{}", rejection("prompt", &frame)); }
                prompt = None;
                continue;
            }
            if settlement.as_deref() == id && settlement.is_some() {
                if frame["success"] != true {
                    // Prime answers one barrier within 10 minutes, but a run with subagents can last
                    // longer: it is still going, so only the barrier is sent again, never the prompt.
                    if response_error(&frame) == "Session worker timed out" {
                        settlement = Some(connection.send(completion_barrier(session_id)).await?);
                        continue;
                    }
                    bail!("{}", rejection("wait_for_headless_completion", &frame));
                }
                settlement = None;
                if active {
                    for event in stream.push(PrimeEnvelope { session_id: session_id.to_string(),
                        sequence: None, replayed: false, event: PrimeEvent::TurnEnded { error: terminal.take() } }) {
                        on_event(event);
                    }
                    active = false;
                }
                if !retained { return Ok(()); }
                continue;
            }
        }
        let Some(envelope) = map_session_event(&frame) else { continue };
        if envelope.replayed || envelope.session_id != session_id { continue; }
        if envelope.sequence.is_some_and(|seq| stream.last_sequence().is_some_and(|last| seq <= last)) { continue; }
        match &envelope.event {
            PrimeEvent::TurnStarted => {
                terminal = None;
                if active { continue; }
                active = true;
            }
            PrimeEvent::TurnEnded { error } => {
                terminal = error.clone();
                // Consume the boundary sequence without publishing a false terminal to Claake.
                stream.last_sequence = envelope.sequence.or(stream.last_sequence);
                if settlement.is_none() {
                    settlement = Some(connection.send(completion_barrier(session_id)).await?);
                }
                continue;
            }
            _ => {}
        }
        for event in stream.push(envelope) { on_event(event); }
        if stream.take_compacted() { on_compaction(); }
    }
}

/// Read-only view of Prime's persistent Python environment (the kernel venv), for Settings.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonEnvStatus {
    pub venv_path: String,
    /// False until Prime boots its first kernel (the venv is created lazily).
    pub installed: bool,
    pub python_version: Option<String>,
    pub packages: Vec<PythonPackage>,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
pub struct PythonPackage {
    pub name: String,
    pub version: String,
}

/// Inspects a standard venv on disk (`pyvenv.cfg` + `*.dist-info`). Never runs Python.
pub fn inspect_python_env(venv: &std::path::Path) -> PythonEnvStatus {
    let cfg = std::fs::read_to_string(venv.join("pyvenv.cfg")).ok();
    let python_version = cfg.as_deref().and_then(|cfg| {
        cfg.lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            matches!(key.trim(), "version" | "version_info").then(|| value.trim().to_string())
        })
    });
    // Unix: lib/pythonX.Y/site-packages ; Windows: Lib/site-packages.
    let mut sites = vec![venv.join("Lib").join("site-packages")];
    if let Ok(entries) = std::fs::read_dir(venv.join("lib")) {
        sites.extend(entries.flatten().map(|e| e.path().join("site-packages")));
    }
    let mut packages = Vec::new();
    for site in sites {
        let Ok(items) = std::fs::read_dir(&site) else { continue };
        for item in items.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if let Some((pkg, version)) = name.strip_suffix(".dist-info").and_then(|stem| stem.rsplit_once('-')) {
                packages.push(PythonPackage { name: pkg.replace('_', "-"), version: version.to_string() });
            }
        }
    }
    packages.sort();
    packages.dedup();
    PythonEnvStatus {
        venv_path: venv.display().to_string(),
        installed: cfg.is_some(),
        python_version,
        packages,
        size_bytes: dir_size(venv),
    }
}

fn dir_size(path: &std::path::Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return 0 };
    if !meta.is_dir() { return meta.len(); }
    std::fs::read_dir(path).map(|entries| entries.flatten().map(|e| dir_size(&e.path())).sum()).unwrap_or(0)
}

/// One credential handed to Prime through `agentDir/auth.json`.
#[derive(Debug, Clone, PartialEq)]
pub enum PrimeCredential {
    ApiKey(String),
    /// Access token only: the refresh token stays with Claake Code, which refreshes ahead of the
    /// expiry and rewrites auth.json (`sync_auth_file`). Giving Prime the refresh token would let
    /// it rotate it behind Claake's back.
    OAuth { access: String, expires_ms: i64, account_id: Option<String> },
}

/// Where the Party loopback bridge address and token are published for the RLM kernel. It lives in
/// Prime's private root, which the kernel can read (only credential files are hidden), and not in
/// the prompt or the session log.
pub fn party_bridge_file(prime_dir: &std::path::Path) -> std::path::PathBuf {
    prime_dir.join("party-bridge.json")
}

/// The per-message write and the background sync share one temp file: one writer at a time.
static AUTH_FILE_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Writes Prime's credential store atomically with 0600 permissions. Prime re-reads this file
/// before each model attempt and when a cached OAuth credential expires, so a rewrite takes
/// effect without a restart.
pub fn write_auth_file(agent_dir: &std::path::Path, credentials: &[(String, PrimeCredential)]) -> Result<()> {
    let _writing = AUTH_FILE_WRITE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    std::fs::create_dir_all(agent_dir).context("create RLM agent dir")?;
    let mut document = serde_json::Map::new();
    for (provider, credential) in credentials {
        let value = match credential {
            PrimeCredential::ApiKey(key) => json!({"type":"api_key","key":key}),
            PrimeCredential::OAuth { access, expires_ms, account_id } => {
                let mut value = json!({"type":"oauth","access":access,"refresh":null,"expires":expires_ms});
                if let Some(account) = account_id { value["accountId"] = json!(account); }
                value
            }
        };
        document.insert(provider.clone(), value);
    }
    let target = agent_dir.join("auth.json");
    let temp = agent_dir.join(".auth.json.tmp");
    {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
        let mut file = options.open(&temp).context("open RLM auth file")?;
        file.write_all(serde_json::to_vec_pretty(&Value::Object(document))?.as_slice())?;
        file.sync_all()?;
    }
    std::fs::rename(&temp, &target).context("install RLM auth file")?;
    Ok(())
}

/// Brings Prime's auth.json up to date with `credentials` and returns whether it was rewritten.
/// `written` is what the last write carried; an unchanged set leaves the file alone. A provider
/// missing from `credentials` (its token refresh failed) keeps its entry instead of being
/// signed out.
pub fn sync_auth_file(
    agent_dir: &std::path::Path,
    credentials: &[(String, PrimeCredential)],
    written: &mut Vec<(String, PrimeCredential)>,
) -> Result<bool> {
    let mut merged = written.clone();
    for (provider, credential) in credentials {
        match merged.iter_mut().find(|(id, _)| id == provider) {
            Some((_, current)) => *current = credential.clone(),
            None => merged.push((provider.clone(), credential.clone())),
        }
    }
    if merged == *written {
        return Ok(false);
    }
    write_auth_file(agent_dir, &merged)?;
    *written = merged;
    Ok(true)
}

/// Launch parameters. Credentials are injected explicitly; nothing else is inherited.
pub struct SidecarConfig {
    pub binary: std::path::PathBuf,
    /// Private data root (agent dir, socket, kernel venv). Canonicalised on start.
    pub data_dir: std::path::PathBuf,
    pub uv_dir: Option<std::path::PathBuf>,
    pub credentials: Vec<(String, String)>,
    pub compaction: CompactionProfile,
}

pub struct Sidecar {
    child: tokio::process::Child,
    pub socket: std::path::PathBuf,
    /// Unix: group created for the supervisor. Windows: the supervisor's pid, root of its tree.
    pgid: Option<u32>,
    /// Workers may detach (Unix), so their identities are snapshotted on stop.
    #[cfg(unix)]
    children: Vec<PrimeProcess>,
}

#[cfg(unix)]
impl Drop for Sidecar {
    fn drop(&mut self) {
        // Workers are separate processes: killing the supervisor alone leaves them holding
        // session leases, and every later `create` is refused. Take the whole group down.
        if let Some(pgid) = self.pgid {
            if matches!(self.child.try_wait(), Ok(None)) {
                self.children.extend(direct_children(pgid));
            }
            if group_runs_prime(pgid, "prime-agent") { kill_group(pgid, "KILL"); }
            kill_recorded_children(&self.children, pgid);
        }
        if let Some(dir) = self.socket.parent() { let _ = std::fs::remove_dir_all(dir); }
    }
}

#[cfg(windows)]
impl Drop for Sidecar {
    fn drop(&mut self) {
        // Workers are children of the supervisor: take the whole tree down while it is alive.
        if let (Some(pid), Ok(None)) = (self.pgid, self.child.try_wait()) { kill_tree(pid); }
    }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `taskkill /T /F`: the supervisor and every process it started (no Win32 dependency).
#[cfg(windows)]
fn kill_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    let system = std::env::var_os("SystemRoot").map_or_else(|| "C:\\Windows".into(), std::path::PathBuf::from);
    let _ = std::process::Command::new(system.join("System32").join("taskkill.exe"))
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

/// Signals every process of group `pgid` (no libc dependency). Errors (group gone) are ignored.
#[cfg(unix)]
fn kill_group(pgid: u32, signal: &str) {
    if pgid <= 1 { return; }
    let _ = std::process::Command::new("/bin/kill")
        .args(["-s", signal, "--", &format!("-{pgid}")])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
}

/// True when group `pgid` still holds a `prime-agent` process (guards against pgid reuse).
#[cfg(unix)]
fn group_runs_prime(pgid: u32, pattern: &str) -> bool {
    pgid > 1
        && std::process::Command::new("/usr/bin/pgrep")
            .args(["-g", &pgid.to_string(), "-f", pattern])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
}

#[cfg(unix)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct PrimeProcess {
    pid: u32,
    ppid: u32,
    pgid: u32,
    uid: u32,
    identity: String,
    command: String,
}

#[cfg(unix)]
fn process_info(pid: u32) -> Option<PrimeProcess> {
    let output = std::process::Command::new("/bin/ps")
        .args(["-ww", "-o", "pid=,ppid=,pgid=,uid=,lstart=,command=", "-p", &pid.to_string()])
        .output().ok()?;
    if !output.status.success() { return None; }
    parse_process(&String::from_utf8(output.stdout).ok()?)
}

#[cfg(unix)]
fn parse_process(line: &str) -> Option<PrimeProcess> {
    let mut fields = line.split_whitespace();
    let pid = fields.next()?.parse().ok()?;
    let ppid = fields.next()?.parse().ok()?;
    let pgid = fields.next()?.parse().ok()?;
    let uid = fields.next()?.parse().ok()?;
    let mut date = Vec::new();
    for _ in 0..5 { date.push(fields.next()?); }
    let command = fields.collect::<Vec<_>>().join(" ");
    if command.is_empty() { return None; }
    Some(PrimeProcess { pid, ppid, pgid, uid, identity: date.join(" "), command })
}

#[cfg(unix)]
fn matching_pids(args: &[&str]) -> Vec<u32> {
    let Ok(output) = std::process::Command::new("/usr/bin/pgrep").args(args).output() else { return Vec::new(); };
    if !output.status.success() { return Vec::new(); }
    String::from_utf8_lossy(&output.stdout).split_whitespace()
        .filter_map(|s| s.parse::<u32>().ok()).filter(|p| *p > 1).collect()
}

#[cfg(unix)]
fn direct_children(pid: u32) -> Vec<PrimeProcess> {
    matching_pids(&["-P", &pid.to_string()]).into_iter()
        .filter_map(process_info).filter(|p| p.ppid == pid).collect()
}

#[cfg(unix)]
fn kill_recorded_children(children: &[PrimeProcess], supervisor: u32) {
    for saved in children {
        let Some(current) = process_info(saved.pid) else { continue; };
        // Check start time, owner and command again: never signal a reused PID.
        if current.identity == saved.identity && current.uid == saved.uid
            && current.command == saved.command && (current.ppid == supervisor || current.ppid == 1)
        {
            let _ = std::process::Command::new("/bin/kill")
                .args(["-s", "KILL", "--", &current.pid.to_string()]).status();
        }
    }
}

/// Only Claake's supervisor command can authorize orphan cleanup, not a detached worker.
#[cfg(unix)]
fn orphan_socket(process: &PrimeProcess, uid: u32) -> Option<std::path::PathBuf> {
    if process.ppid != 1 || process.pid != process.pgid || process.pgid <= 1 || process.uid != uid {
        return None;
    }
    // The executable path may contain spaces (e.g. Claake Code.app).
    let (executable, arguments) = process.command.split_once(" --mode ")?;
    if std::path::Path::new(executable).file_name()? != "prime-agent" { return None; }
    let args: Vec<_> = arguments.split_whitespace().collect();
    if args.first().copied() != Some("daemon") { return None; }
    let index = args.iter().position(|a| *a == "--daemon-socket")?;
    let socket = std::path::PathBuf::from(*args.get(index + 1)?);
    let dir = socket.parent()?;
    let name = dir.file_name()?.to_str()?.strip_prefix("ccp-")?;
    if socket.file_name()? != "d.sock" || name.len() != 12 || !name.bytes().all(|b| b.is_ascii_hexdigit())
        || !matches!(dir.parent()?.to_str()?, "/tmp" | "/private/tmp")
    { return None; }
    Some(socket)
}

#[cfg(unix)]
fn cleanup_orphans(root: &std::path::Path) {
    use std::os::unix::fs::MetadataExt;
    let Ok(metadata) = std::fs::metadata(root) else { return; };
    for pid in matching_pids(&["-P", "1", "-f", "prime-agent"]) {
        let Some(process) = process_info(pid) else { continue; };
        let Some(socket) = orphan_socket(&process, metadata.uid()) else { continue; };
        let Some(dir) = socket.parent() else { continue; };
        let Ok(dir_metadata) = std::fs::symlink_metadata(dir) else { continue; };
        if !dir_metadata.is_dir() || dir_metadata.uid() != metadata.uid() || dir_metadata.mode() & 0o077 != 0 { continue; }
        let children = direct_children(pid);
        // Recheck immediately before signaling; errors and changed ownership fail closed.
        if process_info(pid).as_ref() != Some(&process) { continue; }
        if !group_runs_prime(process.pgid, "prime-agent") { continue; }
        tracing::warn!(pgid = process.pgid, "killing orphaned Claake Prime group");
        kill_group(process.pgid, "KILL");
        kill_recorded_children(&children, pid);
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Minimal environment: telemetry off, private HOME-independent state, no ambient secrets.
pub fn sidecar_env(config: &SidecarConfig, root: &std::path::Path) -> Result<Vec<(String, String)>> {
    let mut path: Vec<String> = config.uv_dir.iter().map(|uv| uv.display().to_string()).collect();
    path.extend(system_path());
    let separator = if cfg!(windows) { ";" } else { ":" };
    let mut env = vec![
        ("PATH".into(), path.join(separator)),
        ("HOME".into(), root.display().to_string()),
        ("PRIME_AGENT_CODING_AGENT_DIR".into(), root.join("agent").display().to_string()),
        ("PRIME_AGENT_KERNEL_VENV".into(), root.join("kernel-venv").display().to_string()),
        ("PRIME_AGENT_TELEMETRY".into(), "0".into()),
        ("DO_NOT_TRACK".into(), "1".into()),
        ("PI_OFFLINE".into(), "1".into()),
    ];
    #[cfg(windows)]
    env.extend(windows_env(root));
    if let Some(dir) = package_dir(&config.binary) {
        env.push(("PI_PACKAGE_DIR".into(), dir.display().to_string()));
    }
    #[cfg(not(windows))]
    if let Some(guard) = crate::browser_guard::source_line() {
        env.push(("PRIME_AGENT_BASH_COMMAND_PREFIX".into(), guard.into()));
    }
    #[cfg(unix)]
    env.push(("PRIME_AGENT_KERNEL_WRAPPER".into(), kernel_wrapper(root)?));
    env.extend(config.credentials.iter().cloned());
    Ok(env)
}

/// Command prefix (JSON array) Prime puts in front of every Python kernel: the desktop binary's
/// `sandbox-exec`, which applies the user's sandbox setting when the kernel starts. The kernel's
/// `$HOME` is Prime's private root, so the real home and data directories are passed explicitly.
#[cfg(unix)]
fn kernel_wrapper(root: &std::path::Path) -> Result<String> {
    let exe = std::env::current_exe().context("cannot locate the Claake executable for the kernel sandbox")?;
    let home = crate::sensitive::real_home().context("cannot find the home directory for the kernel sandbox")?;
    let data = crate::sensitive::real_data_dir().context("cannot find the data directory for the kernel sandbox")?;
    let text = |path: &std::path::Path| {
        path.to_str().map(String::from).context("a path for the kernel sandbox is not valid UTF-8")
    };
    let prefix = vec![
        text(&exe)?, crate::sandbox_exec::SUBCOMMAND.to_string(),
        "--home".into(), text(&home)?, "--data".into(), text(&data)?,
        "--writable".into(), text(root)?, "--".into(),
    ];
    Ok(serde_json::to_string(&prefix)?)
}

#[cfg(unix)]
fn system_path() -> Vec<String> {
    ["/usr/bin", "/bin", "/usr/local/bin"].map(String::from).to_vec()
}

#[cfg(windows)]
fn system_path() -> Vec<String> {
    let system = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    vec![format!(r"{system}\System32"), system.clone(), format!(r"{system}\System32\Wbem")]
}

/// Windows needs a few system variables (Python's Winsock init reads SystemRoot; Prime finds
/// Git Bash under ProgramFiles). Profile and temp folders point into the private root, like HOME:
/// Python's `Path.home()` reads USERPROFILE, uv keeps its cache and Pythons under LOCALAPPDATA.
#[cfg(windows)]
fn windows_env(root: &std::path::Path) -> Vec<(String, String)> {
    const PASSTHROUGH: [&str; 12] = [
        "SystemRoot", "windir", "SystemDrive", "ComSpec", "PATHEXT", "ProgramFiles",
        "ProgramFiles(x86)", "ProgramW6432", "ProgramData", "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE", "USERNAME",
    ];
    let mut env: Vec<(String, String)> = PASSTHROUGH
        .iter()
        .filter_map(|name| std::env::var(name).ok().map(|value| (name.to_string(), value)))
        .collect();
    let temp = root.join("tmp");
    let _ = std::fs::create_dir_all(&temp);
    for (name, dir) in [
        ("USERPROFILE", root.to_path_buf()),
        ("LOCALAPPDATA", root.join("AppData").join("Local")),
        ("APPDATA", root.join("AppData").join("Roaming")),
        ("TEMP", temp.clone()),
        ("TMP", temp),
    ] {
        env.push((name.into(), dir.display().to_string()));
    }
    env
}

/// Where Prime finds `prime-agent-runtime` (the Python sources of its kernel) when it is not
/// next to the binary: the bundle ships it as a resource. `None` keeps Prime's own lookup
/// (next to its executable).
fn package_dir(binary: &std::path::Path) -> Option<std::path::PathBuf> {
    let has_runtime = |dir: &std::path::Path| dir.join("prime-agent-runtime").join("pyproject.toml").is_file();
    let exe_dir = binary.parent()?;
    if has_runtime(exe_dir) {
        return None;
    }
    // macOS: Contents/Resources/prime. Windows installs the resources next to the executable.
    let mut candidates = vec![exe_dir.join("prime")];
    if let Some(contents) = exe_dir.parent() { candidates.insert(0, contents.join("Resources").join("prime")); }
    candidates.into_iter().find(|dir| has_runtime(dir))
}

/// Private data root as Prime sees it. Prime canonicalises paths: /tmp -> /private/tmp on macOS
/// breaks lease ownership otherwise.
fn data_root(dir: &std::path::Path) -> Result<std::path::PathBuf> {
    std::fs::create_dir_all(dir)?;
    Ok(plain_path(std::fs::canonicalize(dir)?))
}

/// Windows canonical paths are verbatim (`\\?\C:\...`), which Python, uv and git handle badly
/// (`git worktree add` fails with "Invalid argument"): keep the ordinary drive form.
/// Other paths are returned unchanged.
pub fn plain_path(path: std::path::PathBuf) -> std::path::PathBuf {
    #[cfg(windows)]
    if let Some(rest) = path.to_str().and_then(|p| p.strip_prefix(r"\\?\")) {
        if rest.as_bytes().get(1) == Some(&b':') { return rest.into(); }
    }
    path
}

/// A fresh daemon endpoint for this run.
/// Unix: AF_UNIX paths are capped (~104 bytes) and app data dirs exceed it on macOS, so a short
/// per-run directory owned by the user (0700). Windows: a named pipe with a random name.
#[cfg(unix)]
fn new_endpoint() -> Result<std::path::PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let socket_dir = std::path::PathBuf::from("/tmp").join(format!("ccp-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
    std::fs::DirBuilder::new().mode(0o700).create(&socket_dir)?;
    let socket = std::fs::canonicalize(socket_dir)?.join("d.sock");
    if socket.as_os_str().len() > 100 { bail!("RLM socket path too long"); }
    Ok(socket)
}

#[cfg(windows)]
fn new_endpoint() -> Result<std::path::PathBuf> {
    Ok(format!(r"\\.\pipe\claake-prime-{}", uuid::Uuid::new_v4().simple()).into())
}

/// Kills the supervisor's family after a failed start.
fn kill_family(id: u32) {
    #[cfg(unix)]
    kill_group(id, "KILL");
    #[cfg(windows)]
    kill_tree(id);
}

impl Sidecar {
    pub async fn start(config: &SidecarConfig) -> Result<Self> {
        let root = data_root(&config.data_dir)?;
        if let Err(error) = apply_prime_settings(&root.join("agent"), config.compaction) {
            tracing::warn!(%error, "could not apply Prime settings");
        }
        let socket = new_endpoint()?;
        // Never contact the shared legacy marker: it may name another live app's daemon.
        let _ = std::fs::remove_file(root.join("daemon.socket"));
        #[cfg(unix)]
        cleanup_orphans(&root);
        // Supervisor output may echo prompts: keep it private to the data dir (0600 on unix).
        let log_path = root.join("supervisor.log");
        let log = std::fs::OpenOptions::new().create(true).append(true).open(&log_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&log_path, std::fs::Permissions::from_mode(0o600))?;
        }
        let mut command = tokio::process::Command::new(&config.binary);
        command
            .args(["--mode", "daemon", "--daemon-socket"])
            .arg(&socket)
            .env_clear()
            .envs(sidecar_env(config, &root)?)
            .current_dir(&root)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::from(log.try_clone()?))
            .stderr(std::process::Stdio::from(log))
            .kill_on_drop(true);
        // Own process group so a hard stop can target the whole family.
        #[cfg(unix)]
        command.process_group(0);
        // A hidden console, inherited by the workers, Python and uv: no window flashes.
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        let mut child = command.spawn().context("spawn RLM engine")?;
        let pgid = child.id();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            if open_stream(&socket).await.is_ok() {
                #[cfg(unix)]
                return Ok(Self { child, socket, pgid, children: Vec::new() });
                #[cfg(windows)]
                return Ok(Self { child, socket, pgid });
            }
            if child.try_wait()?.is_some() { bail!("RLM engine exited during startup"); }
            if tokio::time::Instant::now() > deadline {
                if let Some(id) = pgid { kill_family(id); }
                let _ = child.kill().await;
                bail!("RLM engine socket unavailable");
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// One total grace period for both the shutdown request and supervisor exit.
    pub async fn stop(mut self) -> Result<()> {
        #[cfg(unix)]
        if let Some(pid) = self.pgid { self.children = direct_children(pid); }
        let graceful = async {
            let _ = call(&self.socket, json!({"type":"shutdown"}), Duration::from_secs(3), |_| {}).await;
            let _ = self.child.wait().await;
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), graceful).await;
        // Do not await another unbounded drain. Drop guards the group and detached children.
        #[cfg(windows)]
        if let (Some(pid), Ok(None)) = (self.pgid, self.child.try_wait()) { kill_tree(pid); }
        let _ = self.child.start_kill();
        Ok(())
    }
}

/// True when a daemon answers on `socket` (liveness probe, no command sent).
pub async fn daemon_alive(socket: &std::path::Path) -> bool {
    open_stream(socket).await.is_ok()
}


#[cfg(all(test, unix))]
#[path = "prime_lifecycle_tests.rs"]
mod lifecycle_tests;

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    #[test]
    fn orphan_cleanup_rejects_live_apps_workers_and_unrelated_paths() {
        let original = parse_process("123 1 123 501 Mon Nov 17 12:00:00 2025 /Applications/Claake Code.app/Contents/MacOS/prime-agent --mode daemon --daemon-socket /private/tmp/ccp-abcdef012345/d.sock").unwrap();
        assert!(orphan_socket(&original, 501).is_some());
        for (ppid, pgid, uid) in [(42, 123, 501), (1, 99, 501), (1, 1, 501), (1, 123, 502)] {
            let p = PrimeProcess { ppid, pgid, uid, ..original.clone() };
            assert!(orphan_socket(&p, 501).is_none());
        }
        for path in ["/tmp/other/d.sock", "/tmp/ccp-abcdef012345/../d.sock", "/home/ccp-abcdef012345/d.sock"] {
            let p = PrimeProcess { command: format!("prime-agent --mode daemon --daemon-socket {path}"), ..original.clone() };
            assert!(orphan_socket(&p, 501).is_none());
        }
        assert!(parse_process("invalid").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn kill_group_stops_supervisor_and_children() {
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "sleep 30 & sleep 30"]).process_group(0).spawn().unwrap();
        let pgid = child.id();
        // A guard also cleans up when an assertion fails.
        struct Guard(u32);
        impl Drop for Guard { fn drop(&mut self) { kill_group(self.0, "KILL"); } }
        let _guard = Guard(pgid);
        std::thread::sleep(Duration::from_millis(100));
        assert!(group_runs_prime(pgid, "sleep 30"));
        kill_group(pgid, "KILL");
        child.wait().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(3);
        while group_runs_prime(pgid, ".") && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!group_runs_prime(pgid, "."));
        assert!(!group_runs_prime(0, "."));
        assert!(!group_runs_prime(1, "."));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_is_bounded_when_shutdown_does_not_reply() {
        let dir = std::path::PathBuf::from("/tmp").join(format!("ccp-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]));
        std::fs::create_dir(&dir).unwrap();
        let socket = dir.join("d.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(30)).await;
        });
        let mut command = tokio::process::Command::new("/bin/sleep");
        command.arg("30").process_group(0).kill_on_drop(true);
        let child = command.spawn().unwrap();
        let pgid = child.id();
        let sidecar = Sidecar { child, socket, pgid, children: Vec::new() };
        let started = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(5), sidecar.stop()).await.unwrap().unwrap();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!dir.exists());
        server.abort();
    }

    #[test]
    fn package_dir_points_to_bundled_runtime() {
        let app = std::env::temp_dir().join(format!("cc-prime-pkg-{}", uuid::Uuid::new_v4()));
        let binary = app.join("MacOS").join("prime-agent");
        std::fs::create_dir_all(app.join("MacOS")).unwrap();
        assert_eq!(package_dir(&binary), None);
        let resources = app.join("Resources").join("prime");
        std::fs::create_dir_all(resources.join("prime-agent-runtime")).unwrap();
        std::fs::write(resources.join("prime-agent-runtime").join("pyproject.toml"), "").unwrap();
        assert_eq!(package_dir(&binary), Some(resources));
        // Next to the binary (dev build): Prime finds it alone.
        std::fs::create_dir_all(app.join("MacOS").join("prime-agent-runtime")).unwrap();
        std::fs::write(app.join("MacOS").join("prime-agent-runtime").join("pyproject.toml"), "").unwrap();
        assert_eq!(package_dir(&binary), None);
        let _ = std::fs::remove_dir_all(app);
    }

    #[test]
    fn sidecar_env_is_minimal_and_private() {
        let config = SidecarConfig {
            binary: "prime-agent".into(), data_dir: "/data".into(),
            uv_dir: Some("/opt/uv".into()),
            credentials: vec![("ANTHROPIC_API_KEY".into(), "k".into())],
            compaction: CompactionProfile::Standard,
        };
        let env = sidecar_env(&config, std::path::Path::new("/data")).unwrap();
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("PRIME_AGENT_TELEMETRY"), Some("0"));
        assert_eq!(get("DO_NOT_TRACK"), Some("1"));
        assert_eq!(get("HOME"), Some("/data"));
        assert!(get("PATH").unwrap().starts_with("/opt/uv:"));
        assert_eq!(get("ANTHROPIC_API_KEY"), Some("k"));
        assert!(get("SSH_AUTH_SOCK").is_none());
        assert!(get("PI_PACKAGE_DIR").is_none());
        #[cfg(not(windows))]
        assert!(get("PRIME_AGENT_BASH_COMMAND_PREFIX").is_some_and(|p| p.ends_with("browser-guard.sh'")));
        #[cfg(unix)]
        {
            let wrapper: Vec<String> = serde_json::from_str(get("PRIME_AGENT_KERNEL_WRAPPER").unwrap()).unwrap();
            assert_eq!(wrapper[1], "sandbox-exec");
            assert_eq!(wrapper.last().unwrap(), "--");
            let value_of = |flag: &str| &wrapper[wrapper.iter().position(|part| part == flag).unwrap() + 1];
            assert_eq!(value_of("--writable"), "/data");
            assert_eq!(value_of("--home"), &crate::sensitive::real_home().unwrap().display().to_string());
            assert_eq!(value_of("--data"), &crate::sensitive::real_data_dir().unwrap().display().to_string());
        }
    }
    fn session_event(event: Value) -> Value {
        json!({"type":"session_event","activeSessionId":"s1","meta":{"sequence":7,"replayed":true},"event":event})
    }
    #[test]
    fn a_compaction_end_tells_the_chat_that_its_context_size_changed() {
        for kind in ["compaction_end", "auto_compaction_end"] {
            let done = json!({"type": kind, "reason": "threshold", "result": {"summary": "s", "tokensBefore": 130_000}});
            let envelope = map_session_event(&session_event(done)).unwrap();
            let mut stream = RlmStream::default();
            let events = stream.push(PrimeEnvelope { sequence: Some(1), replayed: false, ..envelope });
            assert_eq!(serde_json::to_value(events).unwrap(), json!([{"type": "context_compacted"}]));
            assert!(stream.take_compacted() && !stream.take_compacted());
        }
    }
    #[test]
    fn a_failed_compaction_reaches_the_chat_and_a_skipped_one_does_not() {
        let end = |severity: Option<&str>| {
            let event = json!({"type":"compaction_end","reason":"threshold","errorMessage":"Summarization failed","errorSeverity":severity});
            let envelope = map_session_event(&session_event(event)).unwrap();
            let mut stream = RlmStream::default();
            let events = stream.push(PrimeEnvelope { sequence: Some(1), replayed: false, ..envelope });
            (serde_json::to_value(events).unwrap(), stream.take_compacted())
        };
        assert_eq!(end(None), (json!([{"type":"compaction_failed","message":"Summarization failed"}]), false));
        assert_eq!(end(Some("warning")).0, json!([]));
    }
    #[test]
    fn maps_captured_turn_events() {
        let reply = json!({"role":"assistant","content":[{"type":"text","text":"Bonjour monde"}]});
        let update = map_session_event(&session_event(json!({"type":"message_update","message":reply}))).unwrap();
        assert_eq!(update.event, PrimeEvent::AssistantText { text: "Bonjour monde".into() });
        assert_eq!((update.session_id.as_str(), update.sequence, update.replayed), ("s1", Some(7), true));
        // User echoes must not be rendered as assistant output.
        let user = json!({"role":"user","content":[{"type":"text","text":"salut"}]});
        assert_eq!(map_session_event(&session_event(json!({"type":"message_end","message":user}))).unwrap().event,
            PrimeEvent::Other("message_end".into()));
        let end = json!({"type":"agent_end","messages":[{"role":"assistant","stopReason":"stop"}]});
        assert_eq!(map_session_event(&session_event(end)).unwrap().event, PrimeEvent::TurnEnded { error: None });
    }
    #[test]
    fn message_end_carries_prime_usage_into_token_usage() {
        use crate::AgentEvent as E;
        let reply = json!({"role":"assistant","provider":"openai-codex","model":"gpt-6.3-astra",
            "content":[{"type":"text","text":"OK"}],
            "usage":{"input":1200,"output":30,"cacheRead":8800,"cacheWrite":0,"totalTokens":10030,"cost":{"total":0}}});
        let mapped = map_session_event(&session_event(json!({"type":"message_end","message":reply}))).unwrap();
        let mut stream = RlmStream::default();
        let events = stream.push(PrimeEnvelope { replayed: false, ..mapped });
        let usage = events.iter().find_map(|e| match e { E::TokenUsage { usage, model, .. } if model == "gpt-6.3-astra" => Some(*usage), _ => None })
            .expect("token usage event");
        assert_eq!((usage.input_tokens, usage.output_tokens, usage.cache_read_tokens, usage.total_tokens), (1200, 30, 8800, 10030));
        assert!(events.iter().any(|e| matches!(e, E::TokenUsage { context_window: 0, preferred_window: 900_000, .. })));
        // A message without usage still renders its text and reports nothing.
        let bare = json!({"role":"assistant","content":[{"type":"text","text":"OK"}]});
        let mapped = map_session_event(&session_event(json!({"type":"message_end","message":bare}))).unwrap();
        assert!(!RlmStream::default().push(mapped).iter().any(|e| matches!(e, E::TokenUsage { .. })));
    }
    #[test]
    fn failed_or_aborted_run_is_not_success() {
        let end = json!({"type":"agent_end","messages":[{"role":"assistant","stopReason":"aborted"}]});
        assert_eq!(map_session_event(&session_event(end)).unwrap().event,
            PrimeEvent::TurnEnded { error: Some("aborted".into()) });
        assert!(map_session_event(&json!({"type":"response"})).is_none());
    }
    fn env(sequence: u64, event: PrimeEvent) -> PrimeEnvelope {
        PrimeEnvelope { session_id: "s".into(), sequence: Some(sequence), replayed: false, event }
    }
    #[test]
    fn stream_emits_deltas_and_drops_replayed_sequences() {
        use crate::AgentEvent as E;
        let mut stream = RlmStream::default();
        let text = |t: &str| PrimeEvent::AssistantText { text: t.into() };
        assert!(matches!(stream.push(env(1, PrimeEvent::TurnStarted)).as_slice(), [E::TurnStarted]));
        let first = stream.push(env(2, text("Bon")));
        assert!(matches!(first.as_slice(), [E::TextStarted, E::TextChunk { delta }] if delta == "Bon"));
        assert!(matches!(stream.push(env(3, text("Bonjour"))).as_slice(), [E::TextChunk { delta }] if delta == "jour"));
        // Replay after resync, and the identical final message_end text, add nothing.
        assert!(stream.push(env(3, text("Bonjour"))).is_empty());
        assert!(stream.push(env(4, text("Bonjour"))).is_empty());
        assert!(matches!(stream.push(env(5, PrimeEvent::TurnEnded { error: None })).as_slice(),
            [E::TextFinished, E::TurnFinished { .. }]));
    }
    fn tool_frames() -> (PrimeEnvelope, PrimeEnvelope) {
        let start = json!({"type":"tool_execution_start","toolCallId":"c1","toolName":"ipython",
            "args":{"code":"# load\n\nprint('é')\nx = 1"}});
        let end = json!({"type":"tool_execution_end","toolCallId":"c1","toolName":"ipython","isError":false,
            "result":{"content":[{"type":"text","text":"Traceback...\nValueError: x"},{"type":"image"}],
                "details":{"status":"error","kernelRestarted":true}}});
        (map_session_event(&session_event(start)).unwrap(), map_session_event(&session_event(end)).unwrap())
    }
    #[test]
    fn python_cell_events_follow_the_chat_contract() {
        use crate::AgentEvent as E;
        let (start, end) = tool_frames();
        let mut stream = RlmStream::default();
        let events = stream.push(PrimeEnvelope { replayed: false, sequence: Some(1), ..start });
        match events.as_slice() {
            [E::ToolStarted { id, name }, E::ToolReady { summary, args_pretty, .. }] => {
                assert_eq!((id.as_str(), name.as_str(), summary.as_str()), ("c1", "ipython", "print('é')"));
                assert_eq!(serde_json::from_str::<Value>(args_pretty).unwrap()["code"], "# load\n\nprint('é')\nx = 1");
            }
            other => panic!("unexpected events {other:?}"),
        }
        let events = stream.push(PrimeEnvelope { replayed: false, sequence: Some(2), ..end });
        match events.as_slice() {
            [E::ToolFinished { output, is_error, meta, images, file_changes, .. }] => {
                // Prime's status says error even though isError is false.
                assert!(*is_error && output == "Traceback...\nValueError: x");
                assert_eq!(meta.as_ref().unwrap()["kernelRestarted"], true);
                assert!(images.is_empty() && file_changes.is_empty());
            }
            other => panic!("unexpected events {other:?}"),
        }
    }
    #[test]
    fn a_python_exception_with_ok_status_is_not_an_error() {
        let end = json!({"type":"tool_execution_end","toolCallId":"c","toolName":"ipython","isError":false,
            "result":{"content":[{"type":"text","text":"ValueError: x"}],"details":{"status":"ok","kernelRestarted":false}}});
        match map_session_event(&session_event(end)).unwrap().event {
            PrimeEvent::ToolFinished { is_error, restarted, .. } => assert!(!is_error && !restarted),
            other => panic!("unexpected event {other:?}"),
        }
    }
    #[test]
    fn long_text_keeps_head_and_tail_without_splitting_characters() {
        assert_eq!(cap_text("short", 10), "short");
        let text: String = "é".repeat(30);
        let capped = cap_text(&text, 10);
        assert_eq!(capped, format!("{}\n... 20 characters hidden ...\n{}", "é".repeat(5), "é".repeat(5)));
        assert_eq!(cell_summary("\n# only\n   \n  y = 2  \n").as_deref(), Some("y = 2"));
        assert_eq!(cell_summary("# nothing"), None);
        assert_eq!(cell_summary(&"a".repeat(300)).unwrap().chars().count(), 120);
    }
    #[test]
    fn direct_agents_lists_only_children_of_this_session() {
        let list = json!({"sessions":[
            {"activeSessionId":"root","sessionName":"main","isSessionActive":true},
            {"activeSessionId":"a1","rlmChildId":"worker","sessionName":"worker","parentActiveSessionId":"root",
             "model":{"provider":"anthropic","id":"claude-x"},"activity":"working","isSessionActive":true,
             "isStreaming":true,"isRunningTools":true},
            {"id":"p1","rlmChildId":"old","sessionName":"old","parentActiveSessionId":"root","isSessionActive":false},
            {"activeSessionId":"a2","sessionName":"grandchild","parentActiveSessionId":"a1","activity":"working"},
            {"activeSessionId":"a3","sessionName":"broken","parentActiveSessionId":"root","workerState":"failed"}]});
        let agents = direct_agents(&list, "root");
        let summary: Vec<_> = agents.iter().map(|a| (a.id.as_str(), a.status, a.activity, a.model.as_str())).collect();
        assert_eq!(summary, vec![
            ("worker", "running", Some("tool"), "anthropic/claude-x"),
            ("old", "completed", None, ""),
            ("a3", "error", None, ""),
        ]);
        assert!(direct_agents(&json!({}), "root").is_empty());
    }
    #[test]
    fn stream_maps_abort_and_error_to_non_success() {
        use crate::AgentEvent as E;
        let mut stream = RlmStream::default();
        assert!(matches!(stream.push(env(1, PrimeEvent::TurnEnded { error: Some("aborted".into()) })).as_slice(), [E::Interrupted]));
        assert!(matches!(stream.push(env(2, PrimeEvent::TurnEnded { error: Some("boom".into()) })).as_slice(),
            [E::Error { message }] if message == "boom"));
    }
    #[test]
    fn envelope_matches_v7() {
        let frame = command_frame("test", json!({"type":"abort","activeSessionId":"root"})).unwrap();
        assert_eq!(frame["protocol"]["version"], 7);
        assert_eq!(frame["command"]["activeSessionId"], "root");
        assert!(command_frame("test", json!({})).is_err());
    }
    #[cfg(unix)]
    async fn mock_response(payload: Vec<u8>) -> String {
        use tokio::net::UnixListener;
        let path = std::env::temp_dir().join(format!("cc-prime-{}.sock", uuid::Uuid::new_v4()));
        let listener = UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut line = String::new();
            BufReader::new(reader).read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            let payload = String::from_utf8(payload).unwrap().replace("REQUEST_ID", request["id"].as_str().unwrap());
            let _ = writer.write_all(payload.as_bytes()).await;
        });
        let error = call(&path, json!({"type":"list"}), Duration::from_secs(2), |_| {}).await.unwrap_err().to_string();
        server.await.unwrap();
        std::fs::remove_file(path).unwrap();
        error
    }

    #[test]
    fn diagnostics_never_echo_arbitrary_upstream_content() {
        for secret in ["k", "SECRET_API_KEY", "private words", "/private/path", "é秘密"] {
            let error = rejection(secret, &json!({"error":{"message":secret}}));
            assert_eq!(error, "RLM engine rejected command `unknown`: unclassified failure (upstream details withheld)");
            let message = json!({"stopReason":"error","errorMessage":secret});
            assert_eq!(stop_error(&message).as_deref(), Some("RLM run failed: unclassified failure (upstream details withheld)"));
            assert_eq!(stop_error(&json!({"stopReason":"aborted","errorMessage":secret})).as_deref(), Some("aborted"));
        }
        assert_eq!(rejection("set_model", &json!({"error":"Model not found: SECRET"})),
            "RLM engine rejected command `set_model`: model unavailable");
        assert_eq!(error_category("No API key found for SECRET"), "provider authentication unavailable");
        assert_eq!(error_category("Unknown active session: SECRET"), "session unavailable");
        let revoked = "Provider authentication failed (authentication_error, 401): OAuth access token has been revoked. [request_id: req_SECRET]";
        assert_eq!(stop_error(&json!({"stopReason":"error","errorMessage":revoked})), Some(format!("RLM run failed: {PROVIDER_SIGN_IN_EXPIRED}")));
        assert_eq!(error_category("Authentication failed for \"anthropic\". Credentials may have expired.\n\nRun /login to update credentials."), PROVIDER_SIGN_IN_EXPIRED);
        assert!(error_category("Session file /SECRET.jsonl is already active in abc — open elsewhere").starts_with("session already open"));
        assert!(!error_category("Session file /SECRET.jsonl is already active in abc").contains("SECRET"));
        let duplicate = rejection("create", &json!({"error": "Agent name \"SECRET\" is unavailable: an agent of that name already exists at depth 0 under this parent"}));
        assert_eq!(duplicate, "RLM engine rejected command `create`: another RLM session already uses this name");
        assert!(!duplicate.contains("SECRET"));
        let refused = rejection("create", &json!({
            "error": "This session is currently open in another process (active in x) SECRET",
            "errorInfo": {"code": "session_already_active", "sessionPath": "/SECRET"}
        }));
        assert!(refused.contains("session already open") && !refused.contains("SECRET"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_failure_without_leaking_error_content() {
        let error = mock_response(b"{\"type\":\"response\",\"id\":\"REQUEST_ID\",\"success\":false,\"error\":\"SECRET_API_KEY\"}\n".to_vec()).await;
        assert_eq!(error, "RLM engine rejected command `list`: unclassified failure (upstream details withheld)");
        assert!(!error.contains("SECRET"));
    }

    fn snapshot(streaming: bool, complete: bool, seq: u64, text: &str, stop: &str) -> AttachSnapshot {
        parse_attach(&json!({
            "replay": {"status": if complete { "complete" } else { "unavailable" }},
            "snapshot": {"lastEventSequence": seq, "lastEventCursor": {"generation":"g1","sequence":seq},
                "state": {"isStreaming": streaming},
                "messages": [{"role":"user","content":"q"},
                    {"role":"assistant","stopReason":stop,"content":[{"type":"text","text":text}]}]}
        }))
    }

    #[test]
    fn parses_attach_snapshot() {
        let s = snapshot(true, false, 9, "hi", "stop");
        assert_eq!((s.generation.as_deref(), s.last_sequence, s.replay_complete, s.streaming), (Some("g1"), 9, false, true));
        assert!(s.last_assistant.is_some());
    }

    #[test]
    fn resync_finishes_turn_with_missing_suffix_only() {
        use crate::AgentEvent as E;
        let mut stream = RlmStream::starting_after(3);
        let mut shown = Vec::new();
        shown.extend(stream.push(env(4, PrimeEvent::AssistantText { text: "Hel".into() })));
        shown.extend(stream.push(env(5, PrimeEvent::ToolStarted { id: "t".into(), name: "python".into(), args: Value::Null })));
        let (events, ended) = stream.resync(&snapshot(false, false, 12, "Hello", "stop"));
        assert!(ended);
        // Text after a tool is a new message: the snapshot's "Hello" is a continuation of "".
        assert!(matches!(events[0], E::ToolFinished { ref id, .. } if id == "t"));
        assert!(events.iter().any(|e| matches!(e, E::TurnFinished { .. })));
        // Events from before the snapshot cursor are dropped afterwards.
        assert!(stream.push(env(12, PrimeEvent::AssistantText { text: "x".into() })).is_empty());
    }

    #[test]
    fn resync_never_duplicates_and_reports_errors() {
        use crate::AgentEvent as E;
        let mut stream = RlmStream::starting_after(0);
        stream.push(env(1, PrimeEvent::AssistantText { text: "Hel".into() }));
        let (events, ended) = stream.resync(&snapshot(false, false, 4, "Hello", "stop"));
        assert!(ended);
        let text: String = events.iter().filter_map(|e| match e { E::TextChunk { delta } => Some(delta.as_str()), _ => None }).collect();
        assert_eq!(text, "lo");
        let mut failed = RlmStream::starting_after(0);
        let (events, _) = failed.resync(&snapshot(false, false, 2, "", "error"));
        assert!(matches!(events.last(), Some(E::Error { .. })));
        // Still running and nothing missed: keep streaming, emit nothing.
        let mut live = RlmStream::starting_after(0);
        let (events, ended) = live.resync(&snapshot(true, true, 0, "", "stop"));
        assert!(events.is_empty() && !ended);
    }

    #[test]
    fn a_smaller_model_compacts_before_its_window_is_full() {
        let size = |window: u64, reply: u64| compacts_at(&json!({"contextWindow":window,"maxTokens":reply}));
        assert_eq!(size(1_000_000, 128_000), 900_000);
        assert_eq!(size(272_000, 128_000), 223_616);
        assert_eq!(size(200_000, 8_192), 175_424);
        assert_eq!(compacts_at(&Value::Null), 900_000);
    }

    /// A daemon that sends the end event of `compact`, with Prime's refusal before it or no answer yet:
    /// a success is answered only after the memory review.
    #[cfg(unix)]
    async fn compact_with(end: Value, refusal_first: bool) -> (Result<ManualCompaction>, Vec<Value>) {
        use tokio::net::UnixListener;
        let path = std::env::temp_dir().join(format!("cc-prime-{}.sock", uuid::Uuid::new_v4()));
        let listener = UnixListener::bind(&path).unwrap();
        let (seen, mut commands) = tokio::sync::mpsc::unbounded_channel();
        let server = tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (seen, end) = (seen.clone(), end.clone());
                tokio::spawn(async move {
                    let (reader, mut writer) = stream.into_split();
                    let mut lines = BufReader::new(reader).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let frame: Value = serde_json::from_str(&line).unwrap();
                        let command = frame["command"].clone();
                        let answer = if command["type"] == "compact" {
                            let event = |session: &str, event: &Value| json!({"type":"session_event","activeSessionId":session,"event":event});
                            let done = json!({"type":"compaction_end","reason":"manual","result":{"summary":"other"}});
                            let refusal = json!({"type":"response","id":frame["id"],"success":false,"error":"Already compacted"});
                            let refusal = if refusal_first { format!("{refusal}\n") } else { String::new() };
                            format!("{refusal}{}\n{}\n{}\n", event("other", &done), event("s", &json!({"type":"compaction_start"})), event("s", &end))
                        } else {
                            format!("{}\n", json!({"type":"response","id":frame["id"],"success":command["type"] == "attach","data":{}}))
                        };
                        seen.send(command).unwrap();
                        writer.write_all(answer.as_bytes()).await.unwrap();
                    }
                });
            }
        });
        let outcome = compact_session(&path, "s", Some("keep the names")).await;
        server.abort();
        std::fs::remove_file(path).unwrap();
        let mut sent = Vec::new();
        while let Ok(command) = commands.try_recv() { sent.push(command); }
        (outcome, sent)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_manual_compaction_ends_with_its_event() {
        let (outcome, sent) = compact_with(json!({"type":"compaction_end","reason":"manual","aborted":false,"result":{"summary":"s"}}), false).await;
        assert_eq!(outcome.unwrap(), ManualCompaction::Done);
        assert_eq!(sent.iter().map(|command| command["type"].as_str().unwrap()).collect::<Vec<_>>(), ["attach", "compact"]);
        assert_eq!(sent[1]["customInstructions"], "keep the names");

        let skipped = json!({"type":"compaction_end","reason":"manual","aborted":false,"errorMessage":"Nothing to compact","errorSeverity":"warning"});
        let stopped = json!({"type":"compaction_end","reason":"manual","aborted":true,"errorSeverity":"error"});
        let failed = json!({"type":"compaction_end","reason":"manual","aborted":false,"errorMessage":"Compaction failed: 400","errorSeverity":"error"});
        for refusal_first in [false, true] {
            assert_eq!(compact_with(skipped.clone(), refusal_first).await.0.unwrap(), ManualCompaction::NothingToCompact);
            assert_eq!(compact_with(stopped.clone(), refusal_first).await.0.unwrap(), ManualCompaction::Stopped);
            assert_eq!(compact_with(failed.clone(), refusal_first).await.0.unwrap_err().to_string(), "Compaction failed: 400");
        }
        let shown = map_session_event(&json!({"type":"session_event","activeSessionId":"s","event":failed})).unwrap();
        assert_eq!(shown.event, PrimeEvent::CompactionEnded { compacted: false, failure: None }, "the command already reports it");
    }

    /// Daemon drops the stream mid-turn; the client reattaches with a resume cursor,
    /// never resends the prompt, and completes the turn from the snapshot.
    #[cfg(unix)]
    #[tokio::test]
    async fn run_prompt_resyncs_after_connection_loss() {
        use tokio::net::UnixListener;
        let path = std::env::temp_dir().join(format!("cc-prime-{}.sock", uuid::Uuid::new_v4()));
        let listener = UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let attach_data = |seq: u64, status: &str, streaming: bool, text: &str| json!({
                "replay":{"status":status},
                "snapshot":{"lastEventSequence":seq,"lastEventCursor":{"generation":"g1","sequence":seq},
                    "state":{"isStreaming":streaming},
                    "messages":[{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":text}]}]}});
            // First connection: attach, prompt, one partial event, then drop.
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = BufReader::new(reader);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let attach: Value = serde_json::from_str(&line).unwrap();
            let response = json!({"type":"response","id":attach["id"],"success":true,"data":attach_data(2,"complete",false,"old")});
            writer.write_all(format!("{response}\n").as_bytes()).await.unwrap();
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let prompt: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(prompt["command"]["type"], "prompt");
            let ok = json!({"type":"response","id":prompt["id"],"success":true});
            let partial = json!({"type":"session_event","activeSessionId":"s","meta":{"sequence":3},
                "event":{"type":"message_update","message":{"role":"assistant","content":[{"type":"text","text":"Hel"}]}}});
            writer.write_all(format!("{ok}\n{partial}\n").as_bytes()).await.unwrap();
            drop(writer);
            drop(reader);
            // Second connection: resume attach only, never a second prompt.
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut reader = BufReader::new(reader);
            line.clear();
            reader.read_line(&mut line).await.unwrap();
            let resume: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(resume["command"]["type"], "attach");
            assert_eq!(resume["command"]["resumeCursor"]["sequence"], 3);
            assert_eq!(resume["command"]["resumeCursor"]["generation"], "g1");
            let response = json!({"type":"response","id":resume["id"],"success":true,"data":attach_data(9,"unavailable",false,"Hello")});
            writer.write_all(format!("{response}\n").as_bytes()).await.unwrap();
            line.clear();
            // Client must close without sending anything else.
            assert_eq!(reader.read_line(&mut line).await.unwrap(), 0, "unexpected command: {line}");
        });
        let mut events = Vec::new();
        run_prompt(&path, "s", "hi", Duration::from_secs(5), |e| events.push(e)).await.unwrap();
        server.await.unwrap();
        std::fs::remove_file(path).unwrap();
        let text: String = events.iter().filter_map(|e| match e { crate::AgentEvent::TextChunk { delta } => Some(delta.as_str()), _ => None }).collect();
        assert_eq!(text, "Hello");
        assert!(matches!(events.last(), Some(crate::AgentEvent::TurnFinished { .. })));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rlm_create_uses_native_policy_and_requires_persistence() {
        use tokio::net::UnixListener;
        for session_file in [json!("saved.jsonl"), Value::Null, json!("")] {
            let path = std::env::temp_dir().join(format!("cc-prime-{}.sock", uuid::Uuid::new_v4()));
            let listener = UnixListener::bind(&path).unwrap();
            let persisted = session_file == "saved.jsonl";
            let server = tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let (reader, mut writer) = stream.into_split();
                let mut line = String::new();
                BufReader::new(reader).read_line(&mut line).await.unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                let command = &request["command"];
                assert_eq!(command["sessionPath"], "reopen.jsonl");
                assert_eq!(command["config"]["appendSystemPrompt"], json!(["native memory policy"]));
                assert!(command["config"].get("harness").is_none());
                assert!(command["config"].get("script").is_none());
                assert!(command["config"].get("systemPrompt").is_none());
                let response = json!({"type":"response","id":request["id"],"success":true,
                    "data":{"activeSessionId":"s","sessionFile":session_file}});
                writer.write_all(format!("{response}\n").as_bytes()).await.unwrap();
            });
            let result = create_rlm_session_with(&path, &std::env::temp_dir(), "memory", Some("reopen.jsonl"), "native memory policy").await;
            assert_eq!(result.is_ok(), persisted);
            if !persisted { assert_eq!(result.unwrap_err().to_string(), "RLM engine did not provide persisted RLM session"); }
            server.await.unwrap();
            std::fs::remove_file(path).unwrap();
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_eof_and_oversized_unterminated_frame() {
        assert!(mock_response(Vec::new()).await.contains("disconnected"));
        assert!(mock_response(vec![b'x'; MAX_FRAME_BYTES + 1]).await.contains("frame exceeds limit"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn connection_receives_events_after_attach_response() {
        use tokio::net::UnixListener;
        let path = std::env::temp_dir().join(format!("cc-prime-{}.sock", uuid::Uuid::new_v4()));
        let listener = UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut line = String::new();
            BufReader::new(reader).read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["command"]["type"], "attach");
            let response = json!({"type":"response","id":request["id"],"success":true});
            // Two frames in one write: the reader must preserve the second frame.
            writer.write_all(format!("{response}\n{{\"type\":\"event\",\"sequence\":2}}\n").as_bytes()).await.unwrap();
        });
        let mut connection = Connection::connect(&path).await.unwrap();
        let id = connection.send(json!({"type":"attach","activeSessionId":"root"})).await.unwrap();
        assert_eq!(connection.receive().await.unwrap()["id"], id);
        assert_eq!(connection.receive().await.unwrap()["sequence"], 2);
        server.await.unwrap();
        std::fs::remove_file(path).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn routes_event_and_correlates_response() {
        use tokio::net::UnixListener;
        let path = std::env::temp_dir().join(format!("cc-prime-{}.sock", uuid::Uuid::new_v4()));
        let listener = UnixListener::bind(&path).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, mut writer) = stream.into_split();
            let mut line = String::new();
            BufReader::new(reader).read_line(&mut line).await.unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            writer.write_all(b"{\"type\":\"event\",\"sequence\":1}\n").await.unwrap();
            let response = json!({"type":"response","id":request["id"],"success":true,"data":{"ok":true}});
            writer.write_all(format!("{response}\n").as_bytes()).await.unwrap();
        });
        let mut events = Vec::new();
        let result = call(&path, json!({"type":"list"}), Duration::from_secs(2), |event| events.push(event)).await.unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(events.len(), 1);
        server.await.unwrap();
        std::fs::remove_file(path).unwrap();
    }

    /// Real-binary check: `PRIME_AGENT_BIN=/path/prime-agent cargo test -p claakecode-app prime -- --ignored`
    #[test]
    fn inspects_venv_without_running_python() {
        let venv = std::env::temp_dir().join(format!("cc-venv-{}", uuid::Uuid::new_v4()));
        let missing = inspect_python_env(&venv);
        assert!(!missing.installed && missing.packages.is_empty());
        let site = venv.join("lib/python3.12/site-packages");
        std::fs::create_dir_all(site.join("numpy-2.1.0.dist-info")).unwrap();
        std::fs::create_dir_all(site.join("typing_extensions-4.12.2.dist-info")).unwrap();
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\nversion_info = 3.12.4\n").unwrap();
        let status = inspect_python_env(&venv);
        assert!(status.installed);
        assert_eq!(status.python_version.as_deref(), Some("3.12.4"));
        assert_eq!(status.packages, vec![
            PythonPackage { name: "numpy".into(), version: "2.1.0".into() },
            PythonPackage { name: "typing-extensions".into(), version: "4.12.2".into() },
        ]);
        let _ = std::fs::remove_dir_all(venv);
    }

    #[test]
    fn prime_settings_merge_keeps_other_keys() {
        let dir = std::env::temp_dir().join(format!("cc-prime-settings-{}", uuid::Uuid::new_v4()));
        apply_prime_settings(&dir, CompactionProfile::Standard).unwrap();
        let read = || serde_json::from_slice::<Value>(&std::fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(read(), json!({"compaction": {"triggerTokens": 900000}}));
        std::fs::write(dir.join("settings.json"), r#"{"defaultThinkingLevel":"high","compaction":{"enabled":false,"triggerTokens":1}}"#).unwrap();
        apply_prime_settings(&dir, CompactionProfile::Standard).unwrap();
        assert_eq!(read(), json!({"defaultThinkingLevel":"high","compaction":{"enabled":false,"triggerTokens":900000}}));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reasoning_choice_is_stored_with_the_compaction_settings_and_survives_a_start() {
        let dir = std::env::temp_dir().join(format!("cc-prime-reasoning-{}", uuid::Uuid::new_v4()));
        assert_eq!(read_reasoning_after_compaction(&dir), ReasoningAfterCompaction::Default);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("settings.json"), r#"{"defaultThinkingLevel":"high"}"#).unwrap();
        write_reasoning_after_compaction(&dir, ReasoningAfterCompaction::Drop).unwrap();
        assert_eq!(read_reasoning_after_compaction(&dir), ReasoningAfterCompaction::Drop);
        apply_prime_settings(&dir, CompactionProfile::Standard).unwrap();
        assert_eq!(read_reasoning_after_compaction(&dir), ReasoningAfterCompaction::Drop);
        write_reasoning_after_compaction(&dir, ReasoningAfterCompaction::Keep).unwrap();
        assert_eq!(read_reasoning_after_compaction(&dir), ReasoningAfterCompaction::Keep);
        write_reasoning_after_compaction(&dir, ReasoningAfterCompaction::Default).unwrap();
        let read: Value = serde_json::from_slice(&std::fs::read(dir.join("settings.json")).unwrap()).unwrap();
        assert_eq!(read, json!({"defaultThinkingLevel":"high","compaction":{"triggerTokens":900000}}));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn early_profiles_differ_only_by_drop_kept_thinking_and_leave_the_user_dir_alone() {
        let root = std::env::temp_dir().join(format!("cc-prime-profiles-{}", uuid::Uuid::new_v4()));
        let (user, keep, drop) = (root.join("user"), root.join("keep"), root.join("drop"));
        apply_prime_settings(&user, CompactionProfile::Standard).unwrap();
        let before = std::fs::read(user.join("settings.json")).unwrap();
        apply_prime_settings(&keep, CompactionProfile::EarlyKeepReasoning).unwrap();
        apply_prime_settings(&drop, CompactionProfile::EarlyDropReasoning).unwrap();
        let read = |dir: &std::path::Path| -> Value { serde_json::from_slice(&std::fs::read(dir.join("settings.json")).unwrap()).unwrap() };
        assert_eq!(read(&keep), json!({"compaction": {"triggerTokens": 30000, "keepRecentTokens": 6000, "dropKeptThinking": false}}));
        assert_eq!(read(&drop), json!({"compaction": {"triggerTokens": 30000, "keepRecentTokens": 6000, "dropKeptThinking": true}}));
        assert_eq!(read(&user), json!({"compaction": {"triggerTokens": 900000}}));
        assert_eq!(std::fs::read(user.join("settings.json")).unwrap(), before);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn prime_settings_merge_leaves_invalid_json_untouched() {
        let dir = std::env::temp_dir().join(format!("cc-prime-settings-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        for content in ["{not json", "[1]"] {
            std::fs::write(dir.join("settings.json"), content).unwrap();
            apply_prime_settings(&dir, CompactionProfile::Standard).unwrap();
            assert_eq!(std::fs::read_to_string(dir.join("settings.json")).unwrap(), content);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn auth_file_is_private_and_never_carries_refresh_tokens() {
        let dir = std::env::temp_dir().join(format!("cc-prime-auth-{}", uuid::Uuid::new_v4()));
        write_auth_file(&dir, &[
            ("openrouter".into(), PrimeCredential::ApiKey("sk-or".into())),
            ("openai-codex".into(), PrimeCredential::OAuth { access: "at".into(), expires_ms: 42, account_id: Some("acc".into()) }),
        ]).unwrap();
        let path = dir.join("auth.json");
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["openrouter"], json!({"type":"api_key","key":"sk-or"}));
        assert_eq!(doc["openai-codex"], json!({"type":"oauth","access":"at","refresh":null,"expires":42,"accountId":"acc"}));
        #[cfg(unix)]
        { use std::os::unix::fs::PermissionsExt;
          assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600); }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn auth_sync_writes_only_changed_credentials_and_never_drops_a_provider() {
        let dir = std::env::temp_dir().join(format!("cc-prime-auth-sync-{}", uuid::Uuid::new_v4()));
        let oauth = |access: &str| PrimeCredential::OAuth { access: access.into(), expires_ms: 42, account_id: None };
        let path = dir.join("auth.json");
        let mut written = Vec::new();
        let first = vec![
            ("anthropic".to_string(), oauth("old")),
            ("openrouter".to_string(), PrimeCredential::ApiKey("sk-or".into())),
        ];
        assert!(sync_auth_file(&dir, &first, &mut written).unwrap());
        // The same credentials never touch the file again: a marker in it survives.
        std::fs::write(&path, "marker").unwrap();
        assert!(!sync_auth_file(&dir, &first, &mut written).unwrap());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "marker");
        // A rotated token is written; the provider whose refresh failed stays signed in.
        assert!(sync_auth_file(&dir, &[("anthropic".to_string(), oauth("rotated"))], &mut written).unwrap());
        let doc: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["anthropic"]["access"], "rotated");
        assert_eq!(doc["openrouter"], json!({"type":"api_key","key":"sk-or"}));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn declaration(provider: &str, id: &str, reasoning: bool) -> ModelDeclaration {
        ModelDeclaration {
            provider: provider.into(), id: id.into(), name: id.into(), reasoning,
            max_effort: "max".into(), images: true, context_window: 200_000, max_tokens: 64_000,
        }
    }

    #[test]
    fn models_file_declares_unknown_models_under_built_in_providers() {
        let dir = std::env::temp_dir().join(format!("cc-prime-models-{}", uuid::Uuid::new_v4()));
        let mut luna = declaration("openai-codex", "gpt-6-luna", true);
        luna.max_effort = "xhigh".into();
        // Unreadable leftovers are replaced, existing entries are kept, same id is replaced.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("models.json"), "not json").unwrap();
        declare_model(&dir, &declaration("anthropic", "claude-haiku-5-5", false)).unwrap();
        declare_model(&dir, &luna).unwrap();
        declare_model(&dir, &declaration("mistral", "devstral-2", false)).unwrap();
        declare_model(&dir, &declaration("anthropic", "claude-haiku-5-5", true)).unwrap();
        let doc: Value = serde_json::from_slice(&std::fs::read(dir.join("models.json")).unwrap()).unwrap();
        assert_eq!(doc["providers"]["anthropic"]["models"].as_array().unwrap().len(), 1);
        let haiku = &doc["providers"]["anthropic"]["models"][0];
        assert_eq!(haiku["id"], "claude-haiku-5-5");
        assert_eq!(haiku["input"], json!(["text", "image"]));
        assert_eq!(haiku["contextWindow"], 200_000);
        // No api/baseUrl: Prime inherits them from the built-in provider.
        assert!(haiku.get("api").is_none() && haiku.get("baseUrl").is_none());
        assert_eq!(haiku["thinkingLevelMap"]["max"], "max");
        // `off` is left to each provider's own "no reasoning" value.
        assert!(haiku["thinkingLevelMap"].get("off").is_none());
        assert_eq!(doc["providers"]["openai-codex"]["models"][0]["thinkingLevelMap"]["max"], "xhigh");
        let devstral = &doc["providers"]["mistral"]["models"][0];
        assert_eq!(devstral["reasoning"], false);
        assert!(devstral.get("thinkingLevelMap").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn only_catalog_refusals_count_as_unavailable_models() {
        let refused = |raw: &str| anyhow::anyhow!("{}", rejection("set_model", &json!({"error": raw})));
        assert!(is_model_unavailable(&refused("Model not found: anthropic/claude-haiku-5-5")));
        assert!(!is_model_unavailable(&refused("Provider \"anthropic\" is not signed in.")));
        assert!(!is_model_unavailable(&refused("Unknown active session: s1")));
        assert_eq!(
            rejection("set_thinking_level", &json!({"error": "Invalid thinking level \"x\""})),
            "RLM engine rejected command `set_thinking_level`: invalid session configuration"
        );
    }

    /// Prime must see the providers written to auth.json (API key and OAuth access token alike).
    #[tokio::test]
    #[ignore]
    async fn real_sidecar_reads_auth_file_credentials() {
        let Ok(binary) = std::env::var("PRIME_AGENT_BIN") else { return };
        let dir = std::env::temp_dir().join(format!("cc-prime-auth-it-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap();
        let far = 4_102_444_800_000_i64; // 2100
        write_auth_file(&root.join("agent"), &[
            ("openrouter".into(), PrimeCredential::ApiKey("sk-or-test".into())),
            ("anthropic".into(), PrimeCredential::OAuth { access: "sk-ant-oat-test".into(), expires_ms: far, account_id: None }),
            ("google".into(), PrimeCredential::ApiKey("gemini-test".into())),
            ("groq".into(), PrimeCredential::ApiKey("gsk-test".into())),
        ]).unwrap();
        let sidecar = Sidecar::start(&SidecarConfig {
            binary: binary.into(), data_dir: root.clone(), uv_dir: None, credentials: vec![], compaction: CompactionProfile::Standard,
        }).await.unwrap();
        let sid = create_session(&sidecar.socket, &root, "auth", None).await.unwrap();
        let refused = set_model(&sidecar.socket, &sid, "anthropic", "SECRET-short").await.unwrap_err().to_string();
        assert_eq!(refused, "RLM engine rejected command `set_model`: model unavailable");
        assert!(!refused.contains("SECRET"));
        set_model(&sidecar.socket, &sid, "google", "gemini-4-neon").await.unwrap();
        let small = set_model(&sidecar.socket, &sid, "groq", "llama-3.1-8b-instant").await.unwrap();
        assert_eq!(small, 82_688, "a 131K model compacts before its window is full");
        let (native, file) = create_rlm_session_with(&sidecar.socket, &root, "native-memory", None,
            "Use native rlm.harness memory mechanisms; do not claim model-weight training.").await.unwrap();
        assert!(!native.is_empty());
        assert!(file.is_some());
        let models = call(&sidecar.socket, json!({"type":"get_available_models","activeSessionId":sid}),
            Duration::from_secs(30), |_| {}).await.unwrap();
        let text = models.to_string();
        sidecar.stop().await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
        assert!(text.contains("\"openrouter\""), "openrouter missing: {}", &text[..text.len().min(400)]);
        assert!(text.contains("\"anthropic\""), "anthropic missing: {}", &text[..text.len().min(400)]);
    }

    #[tokio::test]
    #[ignore]
    async fn real_sidecar_round_trip_with_faux_provider() {
        let Ok(binary) = std::env::var("PRIME_AGENT_BIN") else { return };
        let dir = std::env::temp_dir().join(format!("cc-prime-it-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap();
        let script = root.join("script.json");
        std::fs::write(&script, r#"{"engine":"faux","responses":[{"text":"FINAL-TEXT"},{"text":"SECOND"}]}"#).unwrap();
        let sidecar = Sidecar::start(&SidecarConfig {
            binary: binary.into(), data_dir: root.clone(), uv_dir: None, credentials: vec![], compaction: CompactionProfile::Standard,
        }).await.unwrap();
        let created = call(&sidecar.socket, json!({"type":"create","name":"it",
            "config":{"cwd":root,"script":script}}), Duration::from_secs(60), |_| {}).await.unwrap();
        let sid = created["activeSessionId"].as_str().unwrap().to_string();
        call(&sidecar.socket, json!({"type":"prompt_and_wait","activeSessionId":sid,"message":"hi"}),
            Duration::from_secs(120), |_| {}).await.unwrap();
        let mut events = Vec::new();
        run_prompt(&sidecar.socket, &sid, "encore", Duration::from_secs(60), |e| events.push(e)).await.unwrap();
        assert!(events.iter().any(|e| matches!(e, crate::AgentEvent::TurnFinished { .. })), "{events:?}");
        let streamed: String = events.iter().filter_map(|e| match e { crate::AgentEvent::TextChunk { delta } => Some(delta.as_str()), _ => None }).collect();
        // Only the new turn: the first turn's replayed text must not leak in.
        assert_eq!(streamed, "SECOND");
        let messages = call(&sidecar.socket, json!({"type":"get_messages","activeSessionId":sid}),
            Duration::from_secs(30), |_| {}).await.unwrap();
        assert!(messages.to_string().contains("FINAL-TEXT"));
        let socket = sidecar.socket.clone();
        sidecar.stop().await.unwrap();
        assert!(call(&socket, json!({"type":"list"}), Duration::from_secs(2), |_| {}).await.is_err());
        // App restart: a new daemon must reopen the same transcript via continueRecent.
        let sidecar = Sidecar::start(&SidecarConfig {
            binary: std::env::var("PRIME_AGENT_BIN").unwrap().into(), data_dir: root.clone(), uv_dir: None, credentials: vec![], compaction: CompactionProfile::Standard,
        }).await.unwrap();
        let file = created["sessionFile"].as_str().expect("create returns sessionFile").to_string();
        let (resumed, _) = create_session_with(&sidecar.socket, &root, "it", Some(&script), Some(&file)).await.unwrap();
        let messages = call(&sidecar.socket, json!({"type":"get_messages","activeSessionId":resumed}),
            Duration::from_secs(30), |_| {}).await.unwrap();
        assert!(messages.to_string().contains("FINAL-TEXT"), "resumed session lost history: {messages}");
        sidecar.stop().await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_words_of_the_user_are_marked_after_the_notes() {
        assert_eq!(
            mark_user_words("[Claake mode: Ask.]\n\ncorrige", "corrige"),
            format!("[Claake mode: Ask.]\n\n{USER_WORDS_START}\n\ncorrige")
        );
        assert_eq!(mark_user_words("corrige", "corrige"), "corrige");
    }

    /// The Compact button against a live engine: nothing to do, done, then stopped; the chat answers
    /// after each of them.
    #[tokio::test]
    #[ignore]
    async fn real_sidecar_compacts_on_request() {
        let Ok(binary) = std::env::var("PRIME_AGENT_BIN") else { return };
        let dir = std::path::PathBuf::from(format!("/tmp/cc-compact-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap();
        let sidecar = Sidecar::start(&SidecarConfig {
            binary: binary.into(), data_dir: root.clone(), uv_dir: None, credentials: vec![], compaction: CompactionProfile::Standard,
        }).await.unwrap();
        let socket = sidecar.socket.clone();
        let long = "a long message ".repeat(12_000);
        let session = |name: &'static str, summary: Value| {
            let script = root.join(format!("{name}.json"));
            // Prime's memory review after a compaction also asks the model: the last answer repeats.
            std::fs::write(&script, json!({"engine":"faux","repeatLastResponse":true,
                "responses":["SHORT", "LONG", summary, "AFTER"]}).to_string()).unwrap();
            let (socket, root) = (socket.clone(), root.clone());
            async move { create_session_with(&socket, &root, name, Some(&script), None).await.unwrap().0 }
        };
        // Sent like the chat does: Prime refuses a prompt without `streamingBehavior` after a compaction.
        let ask = |session: String, text: String| {
            let socket = socket.clone();
            async move {
                let (ready, attached) = tokio::sync::oneshot::channel();
                let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
                let watch = tokio::spawn({
                    let (socket, session) = (socket.clone(), session.clone());
                    async move { observe_session(&socket, &session, ready, |event| { let _ = tx.send(event); }).await }
                });
                attached.await.unwrap();
                call(&socket, json!({"type":"prompt","activeSessionId":session,"message":text,"streamingBehavior":"followUp"}),
                    Duration::from_secs(30), |_| {}).await.unwrap();
                let mut said = String::new();
                while let Some(event) = tokio::time::timeout(Duration::from_secs(60), events.recv()).await.unwrap() {
                    match event {
                        crate::AgentEvent::TextChunk { delta } => said.push_str(&delta),
                        crate::AgentEvent::TurnFinished { .. } => break,
                        _ => {}
                    }
                }
                watch.abort();
                said
            }
        };

        let done = session("done", json!("THE-SUMMARY")).await;
        assert_eq!(ask(done.clone(), "hi".into()).await, "SHORT");
        assert_eq!(compact_session(&socket, &done, None).await.unwrap(), ManualCompaction::NothingToCompact);
        let noted = mark_user_words(&format!("[Claake mode: Ask.]\n\n{long}"), &long);
        assert_eq!(ask(done.clone(), noted).await, "LONG");
        assert_eq!(compact_session(&socket, &done, Some("keep the names")).await.unwrap(), ManualCompaction::Done);
        resume_queue(&socket, &done).await;
        assert_eq!(ask(done.clone(), "and now?".into()).await, "AFTER");
        let messages = call(&socket, json!({"type":"get_messages","activeSessionId":done}), Duration::from_secs(30), |_| {}).await.unwrap();
        let messages = messages.to_string();
        assert!(messages.contains("THE-SUMMARY"), "{}", &messages[..600]);
        let words = messages.split("<user-messages>").nth(1).and_then(|rest| rest.split("</user-messages>").next());
        let words = words.expect("the words of the user follow the summary");
        assert!(words.contains("- hi") && words.contains("- a long message"), "{}", &words[..200]);
        assert!(!words.contains("[Claake"), "{}", &words[..200]);

        let stopped = session("stopped", json!({"text":"TOO-LATE","delayMs":60_000})).await;
        ask(stopped.clone(), "hi".into()).await;
        ask(stopped.clone(), long).await;
        let started = std::time::Instant::now();
        let (outcome, stop) = tokio::join!(compact_session(&socket, &stopped, None), async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            stop_session(&socket, &stopped).await
        });
        stop.unwrap();
        assert_eq!(outcome.unwrap(), ManualCompaction::Stopped);
        assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
        assert_eq!(ask(stopped, "still there?".into()).await, "AFTER");
        sidecar.stop().await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Checks the fields read from a live engine: the code and output of a cell, and the row of a
    /// sub-agent in `list`. The binary needs `prime-agent-runtime` beside it and `uv` in PRIME_UV_DIR.
    #[tokio::test]
    #[ignore]
    async fn real_sidecar_reports_cells_and_sub_agents() {
        let Ok(binary) = std::env::var("PRIME_AGENT_BIN") else { return };
        // Short path: the daemon socket lives below it.
        let dir = std::path::PathBuf::from(format!("/tmp/cc-cells-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap();
        let script = root.join("script.json");
        let code = "try:\n    helper = await rlm.spawn('say hi', name='helper')\n    print('CELL-OUTPUT', helper.name)\nexcept Exception as error:\n    print('CELL-OUTPUT', error)";
        std::fs::write(&script, json!({"engine":"faux","repeatLastResponse":true,"responses":[
            {"content":[{"type":"toolCall","name":"ipython","arguments":{"code":code}}]}, "DONE"]}).to_string()).unwrap();
        let sidecar = Sidecar::start(&SidecarConfig {
            binary: binary.into(), data_dir: root.clone(), uv_dir: std::env::var("PRIME_UV_DIR").ok().map(Into::into),
            credentials: vec![], compaction: CompactionProfile::Standard,
        }).await.unwrap();
        let (session, _) = create_session_with(&sidecar.socket, &root, "cells", Some(&script), None).await.unwrap();
        let mut events = Vec::new();
        let run = run_prompt(&sidecar.socket, &session, "go", Duration::from_secs(280), |e| events.push(e)).await;
        let list = call(&sidecar.socket, json!({"type":"list","all":true}), Duration::from_secs(10), |_| {}).await.unwrap();
        sidecar.stop().await.unwrap();
        let _ = std::fs::remove_dir_all(dir);
        run.unwrap();
        let ready = events.iter().find_map(|e| match e { crate::AgentEvent::ToolReady { args_pretty, .. } => Some(args_pretty.clone()), _ => None });
        assert!(ready.is_some_and(|args| args.contains("rlm.spawn")), "{events:?}");
        let output = events.iter().find_map(|e| match e { crate::AgentEvent::ToolFinished { output, .. } => Some(output.clone()), _ => None });
        assert!(output.as_deref().is_some_and(|text| text.contains("CELL-OUTPUT helper")), "{output:?}");
        let agents = direct_agents(&list, &session);
        assert_eq!(agents.iter().map(|agent| agent.name.as_str()).collect::<Vec<_>>(), ["helper"], "{list}");
        assert!(!agents[0].id.is_empty() && !agents[0].model.is_empty(), "{list}");
    }
}
