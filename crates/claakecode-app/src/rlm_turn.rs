//! The messages an RLM turn leaves in the conversation history, built from the events the chat
//! saw. Same shape as a classic turn: an assistant message with text and tool calls, then a user
//! message with the results of those calls, so the existing history reader rebuilds the cards.
use serde_json::{json, Value};

use claakecode_core::{ChatMessage, Part, Role};

use crate::AgentEvent;

/// The warning shown when an Ask or Plan turn changed files, as a history message: it stays in
/// the chat after a restart. `ui_only` keeps it out of every model request.
pub fn mode_notice_message(text: &str) -> ChatMessage {
    ChatMessage {
        role: Role::Assistant,
        parts: vec![Part::Text {
            text: text.to_string(),
            meta: Some(json!({ "mode_change_notice": true, "ui_only": true })),
        }],
    }
}

/// Marks where the user compacted the conversation. The chat keeps every message: only the engine
/// works from the summary.
pub fn compaction_marker(compacted_at_ms: i64) -> ChatMessage {
    ChatMessage {
        role: Role::User,
        parts: vec![Part::Text {
            text: String::new(),
            meta: Some(json!({ "compaction_marker": true, "ui_only": true, "compacted_at_ms": compacted_at_ms })),
        }],
    }
}

#[derive(Default)]
pub struct TurnRecord {
    /// Parts of the assistant message being built.
    calls: Vec<Part>,
    /// Results of the calls above; a text or call after them closes both messages.
    results: Vec<Part>,
    messages: Vec<ChatMessage>,
    text: String,
}

impl TurnRecord {
    pub fn push(&mut self, event: &AgentEvent) {
        match event {
            AgentEvent::TextStarted => self.text.clear(),
            AgentEvent::TextChunk { delta } => self.text.push_str(delta),
            AgentEvent::TextFinished => {
                let text = std::mem::take(&mut self.text);
                if !text.is_empty() {
                    self.open_assistant();
                    self.calls.push(Part::Text { text, meta: None });
                }
            }
            AgentEvent::ToolStarted { id, name } => {
                self.open_assistant();
                self.calls.push(Part::ToolCall { id: id.clone(), name: name.clone(), input: Value::Null, meta: None });
            }
            AgentEvent::ToolReady { id, args_pretty, .. } => {
                let parsed = serde_json::from_str(args_pretty).unwrap_or_else(|_| json!(args_pretty));
                if let Some(Part::ToolCall { input, .. }) =
                    self.calls.iter_mut().find(|part| matches!(part, Part::ToolCall { id: call, .. } if call == id))
                {
                    *input = parsed;
                }
            }
            AgentEvent::ToolFinished { id, output, is_error, meta, .. } => self.results.push(Part::ToolResult {
                tool_call_id: id.clone(), content: output.clone(), images: Vec::new(), is_error: *is_error, meta: meta.clone(),
            }),
            _ => {}
        }
    }

    /// A text or a call after results starts a new round: the previous one is complete.
    fn open_assistant(&mut self) {
        if !self.results.is_empty() { self.close_round(); }
    }

    fn close_round(&mut self) {
        if !self.calls.is_empty() {
            self.messages.push(ChatMessage { role: Role::Assistant, parts: std::mem::take(&mut self.calls) });
        }
        if !self.results.is_empty() {
            self.messages.push(ChatMessage { role: Role::User, parts: std::mem::take(&mut self.results) });
        }
    }

    /// Everything not taken yet, including a text still streaming. Taking twice returns nothing
    /// the second time, so a turn is saved once however it ends.
    pub fn take_messages(&mut self) -> Vec<ChatMessage> {
        self.push(&AgentEvent::TextFinished);
        self.close_round();
        std::mem::take(&mut self.messages)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(record: &mut TurnRecord, events: &[AgentEvent]) {
        events.iter().for_each(|event| record.push(event));
    }
    fn text(delta: &str) -> [AgentEvent; 3] {
        [AgentEvent::TextStarted, AgentEvent::TextChunk { delta: delta.into() }, AgentEvent::TextFinished]
    }
    fn cell(id: &str, code: &str, output: &str, is_error: bool) -> [AgentEvent; 3] {
        [
            AgentEvent::ToolStarted { id: id.into(), name: "ipython".into() },
            AgentEvent::ToolReady { id: id.into(), summary: String::new(), args_pretty: json!({ "code": code }).to_string() },
            AgentEvent::ToolFinished { id: id.into(), output: output.into(), is_error, file_changes: vec![], images: vec![],
                meta: Some(json!({ "kernelRestarted": true })) },
        ]
    }

    #[test]
    fn the_mode_notice_is_a_message_no_model_sees() {
        let message = mode_notice_message("The agent changed files in Ask mode: a.rs.");
        assert_eq!(message.role, Role::Assistant);
        let Part::Text { text, meta: Some(meta) } = &message.parts[0] else { panic!("{message:?}") };
        assert!(text.contains("a.rs"));
        assert_eq!(meta["mode_change_notice"], true);
        assert_eq!(meta["ui_only"], true);
    }

    #[test]
    fn a_turn_is_saved_in_classic_order_and_only_once() {
        let mut record = TurnRecord::default();
        feed(&mut record, &text("Je regarde."));
        feed(&mut record, &cell("c1", "print(1)", "1", false));
        feed(&mut record, &cell("c2", "1/0", "ZeroDivisionError", true));
        feed(&mut record, &text("Fini."));
        let messages = record.take_messages();
        let shape: Vec<_> = messages.iter().map(|m| (m.role, m.parts.len())).collect();
        assert_eq!(shape, vec![
            (Role::Assistant, 2), (Role::User, 1), (Role::Assistant, 1), (Role::User, 1), (Role::Assistant, 1),
        ]);
        assert!(matches!(&messages[0].parts[1], Part::ToolCall { id, name, input, .. } if id == "c1" && name == "ipython" && input["code"] == "print(1)"));
        assert!(matches!(&messages[3].parts[0], Part::ToolResult { tool_call_id, is_error: true, meta: Some(meta), .. }
            if tool_call_id == "c2" && meta["kernelRestarted"] == true));
        assert!(record.take_messages().is_empty());
    }

    #[test]
    fn text_still_streaming_and_unanswered_calls_are_kept_when_the_turn_is_cut() {
        let mut record = TurnRecord::default();
        feed(&mut record, &cell("c1", "x", "", false)[..2]);
        feed(&mut record, &[AgentEvent::TextStarted, AgentEvent::TextChunk { delta: "début".into() }]);
        let messages = record.take_messages();
        assert_eq!(messages.len(), 1);
        assert!(matches!(messages[0].parts.as_slice(), [Part::ToolCall { .. }, Part::Text { text, .. }] if text == "début"));
        assert!(TurnRecord::default().take_messages().is_empty());
    }
}
