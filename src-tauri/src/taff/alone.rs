//! A request answered in a conversation of its own, with nobody in front of the screen.

use crate::*;
use claakecode_core::{ChatMessage, Part, Role};
use std::time::Instant;

const POLL_EVERY: Duration = Duration::from_secs(2);

pub(super) struct Alone<'a> {
    pub space: &'a Path,
    pub title: &'a str,
    pub request: &'a str,
    /// Refuse every action that needs an approval, instead of waiting for the user.
    pub refuse_actions: bool,
    /// Claaky tells the answer itself: phones need no other notification for it.
    pub told_by_claaky: bool,
    /// A turn still going after this long is stopped.
    pub at_most: Duration,
}

/// The conversation that was made, and the answer when there is one.
pub(super) async fn ask(app: &AppHandle, alone: Alone<'_>) -> (Option<String>, Option<String>) {
    let state = app.state::<DesktopState>();
    let is_space = super::root()
        .is_ok_and(|root| claakecode_taff::spaces::is_space(&root, alone.space));
    let Some(workspace) = normalize_workspace_root(alone.space).ok().filter(|_| is_space) else {
        return (None, None);
    };
    let workspace_id = workspace.display().to_string();
    let Ok(conversation) =
        state
            .store
            .create_conversation(&workspace_id, &state.default_model, &state.system_prompt)
    else {
        return (None, None);
    };
    let id = conversation.id;
    let _ = state.store.rename_conversation(&workspace_id, &id, alone.title);
    if alone.refuse_actions {
        remote::keep_quiet(&id, remote::Quiet::Always);
    } else if alone.told_by_claaky {
        remote::keep_quiet(&id, remote::Quiet::AtTheEnd);
    }
    announce(app, &workspace_id);

    // The same path as `send_message` for the user.
    let sent = turns::send_message(
        app.clone(),
        app.state::<DesktopState>(),
        SendMessageInput {
            workspace_path: workspace_id.clone(),
            conversation_id: id.clone(),
            text: alone.request.to_string(),
            attachments: Vec::new(),
            model: None,
            thinking: None,
            use_1m_context: None,
            mode: None,
            service_tier: None,
            plan_control: None,
            message_visibility: None,
            verify_command: None,
            rewrite_from_history_index: None,
            revert_workspace_changes: false,
            voice: false,
            unattended: alone.refuse_actions,
        },
    )
    .await;
    if sent.is_err() {
        return (Some(id), None);
    }

    let started = Instant::now();
    while state.active_turns.lock().await.contains_key(&id) {
        if started.elapsed() > alone.at_most {
            let input = ConversationInput {
                workspace_path: workspace_id,
                conversation_id: id.clone(),
            };
            let _ = turns::cancel_turn(app.state::<DesktopState>(), input).await;
            return (Some(id), None);
        }
        tokio::time::sleep(POLL_EVERY).await;
    }
    let saved = state.store.load_conversation(&workspace_id, &id);
    let answer = saved.ok().flatten().and_then(|saved| last_answer(&saved.history));
    (Some(id), answer)
}

/// Tells the windows and the phones that the conversations of a space changed.
pub(super) fn announce(app: &AppHandle, workspace_id: &str) {
    let _ = app.emit(
        remote::CONVERSATIONS_CHANGED_EVENT_NAME,
        json!({ "workspaceId": workspace_id }),
    );
}

/// The last thing said at the end of a turn. `None` when the turn did not end on an answer.
fn last_answer(history: &[ChatMessage]) -> Option<String> {
    let last = history.last().filter(|message| message.role == Role::Assistant)?;
    let text = last.parts.iter().rev().find_map(|part| match part {
        Part::Text { text, .. } if !text.trim().is_empty() => Some(text.trim().to_string()),
        _ => None,
    });
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_end_of_a_finished_turn_is_an_answer() {
        let user = ChatMessage::user_text("question");
        assert_eq!(last_answer(&[]), None);
        assert_eq!(last_answer(std::slice::from_ref(&user)), None);
        let mut answer = ChatMessage::assistant_text("Je regarde.");
        answer.parts.push(Part::Text { text: " Voilà. ".into(), meta: None });
        assert_eq!(last_answer(&[user, answer]).as_deref(), Some("Voilà."));
        assert_eq!(last_answer(&[ChatMessage::assistant_text("  ")]), None);
    }
}
