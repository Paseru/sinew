//! Token counts of one benchmark trial. The main session is counted once from its live stream
//! and every RLM descendant once from its own transcript. Data that could not be read is kept
//! as "unmeasured", so a missing total is never shown as zero.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use claakecode_core::Usage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// How much of a trial's model usage was measured. Reports saved before metering are `Unknown`.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UsageCoverage {
    #[default]
    Unknown,
    Partial,
    Complete,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct UsageTally {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// Whole prompt including cache. Anthropic and Prime report `input` without cached tokens,
    /// OpenAI with them, so only this field compares across providers and engines.
    pub prompt: u64,
    /// Model responses that carried usage.
    pub measured: u64,
    /// Responses or sessions whose usage is missing or could not be read.
    pub unmeasured: u64,
}

impl UsageTally {
    pub fn add(&mut self, usage: &Usage) {
        let (input, output) = (u64::from(usage.input_tokens), u64::from(usage.output_tokens));
        let (read, write) = (u64::from(usage.cache_read_tokens), u64::from(usage.cache_creation_tokens));
        let total = u64::from(usage.total_tokens);
        self.input += input;
        self.output += output;
        self.cache_read += read;
        self.cache_write += write;
        self.prompt += if total > output { total - output } else { input + read + write };
        self.measured += 1;
    }

    /// One stored `meta.token_usage` object of the classic engine.
    fn add_stored(&mut self, usage: &Value) {
        let n = |key: &str| usage.get(key).and_then(Value::as_u64).map_or(0, |v| u32::try_from(v).unwrap_or(u32::MAX));
        self.add(&Usage {
            input_tokens: n("input_tokens"),
            output_tokens: n("output_tokens"),
            total_tokens: n("total_tokens"),
            cache_read_tokens: n("cache_read_tokens"),
            cache_creation_tokens: n("cache_creation_tokens"),
            ..Default::default()
        });
    }

    pub fn merge(&mut self, other: &UsageTally) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.prompt += other.prompt;
        self.measured += other.measured;
        self.unmeasured += other.unmeasured;
    }

    /// Usage added since `earlier`, an older reading of the same sessions.
    pub fn since(&self, earlier: &UsageTally) -> Self {
        Self {
            input: self.input.saturating_sub(earlier.input),
            output: self.output.saturating_sub(earlier.output),
            cache_read: self.cache_read.saturating_sub(earlier.cache_read),
            cache_write: self.cache_write.saturating_sub(earlier.cache_write),
            prompt: self.prompt.saturating_sub(earlier.prompt),
            measured: self.measured.saturating_sub(earlier.measured),
            unmeasured: self.unmeasured,
        }
    }

    pub fn coverage(&self) -> UsageCoverage {
        match (self.measured, self.unmeasured) {
            (0, _) => UsageCoverage::Unknown,
            (_, 0) => UsageCoverage::Complete,
            _ => UsageCoverage::Partial,
        }
    }

    /// Classic engine: every assistant message of the history carries its own usage.
    pub fn from_history(history: &[claakecode_core::ChatMessage], compacted: bool) -> Self {
        use claakecode_core::{Part, Role};
        let mut tally = Self::default();
        for message in history.iter().filter(|m| m.role == Role::Assistant) {
            let stored = message.parts.iter().find_map(|part| match part {
                Part::Text { meta, .. } | Part::Thinking { meta, .. } | Part::ToolCall { meta, .. } => {
                    meta.as_ref()?.get("token_usage")
                }
                _ => None,
            });
            match stored {
                Some(usage) => tally.add_stored(usage),
                None => tally.unmeasured += 1,
            }
        }
        // Compaction replaces old messages: their usage is no longer in the history.
        if compacted {
            tally.unmeasured += 1;
        }
        tally
    }

    /// Prime transcript (`get_messages` data). `None` when it has no message list.
    pub fn from_transcript(data: &Value) -> Option<Self> {
        let messages = data["messages"].as_array().or_else(|| data.as_array())?;
        let mut tally = Self::default();
        for message in messages.iter().filter(|m| m["role"] == "assistant") {
            match crate::prime::prime_usage(&message["usage"]) {
                Some(usage) => tally.add(&usage),
                None => tally.unmeasured += 1,
            }
        }
        Some(tally)
    }
}

async fn ask(socket: &Path, session: &str, kind: &str) -> Option<Value> {
    let command = json!({"type": kind, "activeSessionId": session});
    crate::prime::call(socket, command, Duration::from_secs(30), |_| {}).await.ok()
}

async fn transcript(socket: &Path, session: &str) -> Option<UsageTally> {
    UsageTally::from_transcript(&ask(socket, session, "get_messages").await?)
}

/// Usage of `root` plus all its descendants, after the family settled. `streamed` is the root's
/// own usage from its live stream: it stays the root's figure (a transcript can lose messages to
/// compaction) and is only cross-checked against the transcript. Each session is read once.
pub async fn family_usage(socket: &Path, root: &str, streamed: UsageTally) -> UsageTally {
    let mut total = streamed;
    match transcript(socket, root).await {
        Some(read) if read.unmeasured == 0 && (read.output, read.prompt) == (streamed.output, streamed.prompt) => {}
        _ => total.unmeasured += 1,
    }
    total.merge(&descendants_usage(socket, root).await);
    total
}

/// Usage of every descendant of `root` since each one started, without `root` itself.
pub async fn descendants_usage(socket: &Path, root: &str) -> UsageTally {
    let mut total = UsageTally::default();
    let mut seen = HashSet::from([root.to_string()]);
    let mut queue = vec![root.to_string()];
    while let Some(session) = queue.pop() {
        let children = ask(socket, &session, "get_rlm_children").await;
        let Some(children) = children.as_ref().and_then(|data| data["children"].as_array()) else {
            total.unmeasured += 1;
            continue;
        };
        for id in children.iter().filter_map(|child| child["activeSessionId"].as_str()) {
            if !seen.insert(id.to_string()) {
                continue;
            }
            match transcript(socket, id).await {
                Some(read) => total.merge(&read),
                None => total.unmeasured += 1,
            }
            queue.push(id.to_string());
        }
    }
    total
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use claakecode_core::{ChatMessage, Part};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    fn assistant(input: u64, output: u64, cache_read: u64) -> Value {
        json!({"role":"assistant","usage":{"input":input,"output":output,"cacheRead":cache_read,
            "cacheWrite":0,"totalTokens":input + output + cache_read}})
    }

    fn streamed(input: u32, output: u32, cache_read: u32) -> UsageTally {
        let mut tally = UsageTally::default();
        tally.add(&Usage {
            input_tokens: input,
            output_tokens: output,
            cache_read_tokens: cache_read,
            total_tokens: input + output + cache_read,
            ..Default::default()
        });
        tally
    }

    /// Serves any number of connections; `replies` maps "type:session" to data (`None` fails).
    async fn mock_daemon(replies: Vec<(&'static str, Option<Value>)>) -> (std::path::PathBuf, Arc<Mutex<Vec<String>>>) {
        let path = std::env::temp_dir().join(format!("cc-tally-{}.sock", uuid::Uuid::new_v4()));
        let listener = UnixListener::bind(&path).unwrap();
        let replies: HashMap<_, _> = replies.into_iter().collect();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (replies, log) = (replies.clone(), log.clone());
                tokio::spawn(async move {
                    let (reader, mut writer) = stream.into_split();
                    let mut line = String::new();
                    BufReader::new(reader).read_line(&mut line).await.unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    let command = &request["command"];
                    let key = format!("{}:{}", command["type"].as_str().unwrap(), command["activeSessionId"].as_str().unwrap());
                    log.lock().unwrap().push(key.clone());
                    let response = match replies.get(key.as_str()) {
                        Some(Some(data)) => json!({"type":"response","id":request["id"],"success":true,"data":data}),
                        _ => json!({"type":"response","id":request["id"],"success":false,"error":"unavailable"}),
                    };
                    writer.write_all(format!("{response}\n").as_bytes()).await.unwrap();
                });
            }
        });
        (path, seen)
    }

    fn transcript_of(messages: Vec<Value>) -> Option<Value> {
        Some(json!({"messages": messages}))
    }

    fn children(ids: &[&str]) -> Option<Value> {
        Some(json!({"children": ids.iter().map(|id| json!({"activeSessionId": id})).collect::<Vec<_>>()}))
    }

    #[tokio::test]
    async fn main_and_subagents_are_counted_once_with_cache_in_the_prompt() {
        let (socket, seen) = mock_daemon(vec![
            ("get_messages:root", transcript_of(vec![assistant(100, 20, 900)])),
            // The root lists child `a` twice and `a` lists the root again: no double count.
            ("get_rlm_children:root", children(&["a", "a"])),
            ("get_messages:a", transcript_of(vec![assistant(10, 5, 90), assistant(0, 0, 0)])),
            ("get_rlm_children:a", children(&["b", "root"])),
            ("get_messages:b", transcript_of(vec![assistant(1, 2, 3)])),
            ("get_rlm_children:b", children(&[])),
        ])
        .await;
        let total = family_usage(&socket, "root", streamed(100, 20, 900)).await;
        assert_eq!((total.input, total.output, total.cache_read), (111, 27, 993));
        assert_eq!(total.prompt, 1000 + 100 + 4);
        assert_eq!((total.measured, total.unmeasured), (4, 0));
        assert_eq!(total.coverage(), UsageCoverage::Complete);
        let seen = seen.lock().unwrap();
        for key in ["get_messages:root", "get_messages:a", "get_messages:b"] {
            assert_eq!(seen.iter().filter(|k| *k == key).count(), 1, "{key}");
        }
        std::fs::remove_file(socket).unwrap();
    }

    #[tokio::test]
    async fn unreadable_sessions_are_missing_data_not_zero() {
        let (socket, _) = mock_daemon(vec![
            ("get_messages:root", transcript_of(vec![assistant(100, 20, 0)])),
            ("get_rlm_children:root", children(&["a", "b"])),
            ("get_messages:b", transcript_of(vec![json!({"role":"assistant"})])),
            ("get_rlm_children:b", children(&[])),
        ])
        .await;
        // `a` has no readable transcript or children; `b` answered without usage.
        let total = family_usage(&socket, "root", streamed(100, 20, 0)).await;
        assert_eq!((total.input, total.output, total.prompt), (100, 20, 100));
        assert_eq!(total.coverage(), UsageCoverage::Partial);
        assert_eq!(total.unmeasured, 3);
        std::fs::remove_file(socket).unwrap();
    }

    #[tokio::test]
    async fn root_transcript_that_disagrees_with_the_stream_is_partial() {
        let (socket, _) = mock_daemon(vec![
            ("get_messages:root", transcript_of(vec![assistant(50, 10, 0)])),
            ("get_rlm_children:root", children(&[])),
        ])
        .await;
        let total = family_usage(&socket, "root", streamed(100, 20, 0)).await;
        assert_eq!((total.input, total.output), (100, 20));
        assert_eq!(total.coverage(), UsageCoverage::Partial);
        std::fs::remove_file(socket).unwrap();
    }

    #[test]
    fn nothing_measured_is_unknown_and_measured_zero_is_complete() {
        assert_eq!(UsageTally::default().coverage(), UsageCoverage::Unknown);
        let mut unmeasured = UsageTally::default();
        unmeasured.unmeasured = 2;
        assert_eq!(unmeasured.coverage(), UsageCoverage::Unknown);
        assert_eq!(streamed(0, 0, 0).coverage(), UsageCoverage::Complete);
        assert!(UsageTally::from_transcript(&json!({"status":"ok"})).is_none());
    }

    #[test]
    fn classic_history_counts_each_message_once_and_flags_gaps() {
        let with_usage = |input: u64, output: u64, cache: u64| {
            let mut message = ChatMessage::assistant_text("answer");
            if let Part::Text { meta, .. } = &mut message.parts[0] {
                *meta = Some(json!({"token_usage":{"input_tokens":input,"output_tokens":output,
                    "cache_read_tokens":cache,"total_tokens":input + output + cache}}));
            }
            message
        };
        let mut history = vec![ChatMessage::user_text("task"), with_usage(10, 2, 90), with_usage(20, 3, 180)];
        let tally = UsageTally::from_history(&history, false);
        assert_eq!((tally.input, tally.output, tally.cache_read, tally.prompt), (30, 5, 270, 300));
        assert_eq!(tally.coverage(), UsageCoverage::Complete);
        history.push(ChatMessage::assistant_text("no usage recorded"));
        assert_eq!(UsageTally::from_history(&history, false).coverage(), UsageCoverage::Partial);
        assert_eq!(UsageTally::from_history(&history[..3], true).coverage(), UsageCoverage::Partial);
    }
}
