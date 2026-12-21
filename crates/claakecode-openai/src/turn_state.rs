//! Sticky routing of ChatGPT subscription requests.
//!
//! The server names the machine that holds a turn's prompt cache in the
//! `x-codex-turn-state` header. Sending it back on the next requests of the
//! same turn keeps them on that machine; without it each request may land on
//! one with an empty cache. The token must not reach the following turn.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, PoisonError},
};

use claakecode_core::{Part, ProviderRequest, Role};
use serde_json::Value;

pub(crate) const TURN_STATE_HEADER: &str = "x-codex-turn-state";

/// Tokens of the current turns, by conversation cache key.
#[derive(Clone, Default)]
pub(crate) struct TurnStates(Arc<Mutex<HashMap<String, String>>>);

/// The token slot of one request.
#[derive(Clone)]
pub(crate) struct TurnState {
    states: TurnStates,
    key: Option<String>,
}

impl TurnStates {
    pub(crate) fn for_request(&self, request: &ProviderRequest) -> TurnState {
        let slot = TurnState {
            states: self.clone(),
            key: request.cache_key.clone(),
        };
        if !continues_turn(request) {
            if let Some(key) = &slot.key {
                self.0
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .remove(key);
            }
        }
        slot
    }
}

impl TurnState {
    pub(crate) fn get(&self) -> Option<String> {
        let states = self.states.0.lock().unwrap_or_else(PoisonError::into_inner);
        states.get(self.key.as_ref()?).cloned()
    }

    /// Keeps the first token of the turn; later ones are ignored.
    pub(crate) fn record(&self, token: Option<&str>) {
        if let (Some(key), Some(token)) = (&self.key, token) {
            let mut states = self.states.0.lock().unwrap_or_else(PoisonError::into_inner);
            states
                .entry(key.clone())
                .or_insert_with(|| token.to_string());
        }
    }

    /// Reads the token a server sends inside the WebSocket stream.
    pub(crate) fn record_event(&self, event: &Value) {
        if event["type"] == "response.metadata" {
            let headers = event["headers"].as_object();
            let token = headers.and_then(|headers| {
                headers
                    .iter()
                    .find(|(name, _)| name.eq_ignore_ascii_case(TURN_STATE_HEADER))
            });
            self.record(token.and_then(|(_, value)| value.as_str()));
        }
    }
}

/// The last assistant message still waits for its tool results.
fn continues_turn(request: &ProviderRequest) -> bool {
    let last = request
        .transcript
        .iter()
        .rev()
        .find(|message| message.role == Role::Assistant);
    last.is_some_and(|message| {
        message
            .parts
            .iter()
            .any(|part| matches!(part, Part::ToolCall { .. }))
    })
}

#[cfg(test)]
mod tests {
    use claakecode_core::{ChatMessage, ModelRef, Part, Provider, ProviderRequest, Role};
    use futures::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio_tungstenite::tungstenite::Message;

    use super::TURN_STATE_HEADER;
    use crate::{Credential, OpenAiConfig, OpenAiProvider};

    /// Three requests of one turn, then one of the next turn, against a local
    /// WebSocket server that names a machine on every answer.
    #[tokio::test]
    async fn token_is_replayed_within_a_turn_only() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut sent = Vec::new();
            for number in 1..=4 {
                let (socket, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(socket).await.unwrap();
                let frame = socket.next().await.unwrap().unwrap();
                let body: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                sent.push(
                    body["client_metadata"][TURN_STATE_HEADER]
                        .as_str()
                        .map(str::to_string),
                );
                for event in [
                    json!({"type": "response.metadata", "headers": {"X-Codex-Turn-State": format!("ts-{number}")}}),
                    json!({"type": "response.completed", "response": {"id": "resp", "output": []}}),
                ] {
                    socket
                        .send(Message::Text(event.to_string().into()))
                        .await
                        .unwrap();
                }
            }
            sent
        });

        let mut config = OpenAiConfig::new(Credential::from_api_key("test"));
        config.api_base_url = format!("http://{address}");
        let provider = OpenAiProvider::new(config).unwrap();
        let message = |role, part| ChatMessage {
            role,
            parts: vec![part],
        };
        let text = |text: &str| Part::Text {
            text: text.into(),
            meta: None,
        };
        let call = Part::ToolCall {
            id: "call".into(),
            name: "bash".into(),
            input: json!({}),
            meta: None,
        };
        let start = vec![message(Role::User, text("Go"))];
        let mut waiting = start.clone();
        waiting.push(message(Role::Assistant, call));
        waiting.push(message(Role::User, text("steered while the tool runs")));
        let mut next_turn = waiting.clone();
        next_turn.push(message(Role::Assistant, text("Done")));
        next_turn.push(message(Role::User, text("Next")));
        for transcript in [start, waiting.clone(), waiting, next_turn] {
            let model = ModelRef::new("openai", "gpt-6");
            let request = ProviderRequest::new(model, transcript).with_cache_key("conversation");
            provider
                .stream(request)
                .await
                .unwrap()
                .collect::<Vec<_>>()
                .await;
        }

        let first = Some("ts-1".to_string());
        assert_eq!(server.await.unwrap(), [None, first.clone(), first, None]);
    }
}
