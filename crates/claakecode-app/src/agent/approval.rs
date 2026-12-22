use tokio::sync::mpsc;

use super::{
    cancel::{QuestionReply, TurnCancel},
    events::{send_event, AgentEvent, AgentEventScope},
};

/// Bloque jusqu'à la réponse de l'utilisateur. Sans réponse, annulé ou rejeté : refus.
/// `remember` : « pour ce tour » vaut pour les appels suivants. Faux dans Taff, où chaque appel demande.
pub(super) async fn request_approval(
    cancel: &TurnCancel,
    event_tx: &mpsc::UnboundedSender<AgentEvent>,
    scope: Option<&AgentEventScope>,
    tool_call_id: &str,
    name: &str,
    detail: String,
    remember: bool,
) -> bool {
    // A previous decision for the turn must never authorize a new DB statement.
    let one_shot = name == crate::DATABASE_EXECUTE_QUERY_TOOL;
    if !one_shot && remember && cancel.is_tool_approved(name) {
        return true;
    }
    let key = format!("approval:{tool_call_id}");
    let Ok(receiver) = cancel.register_question(key.clone()) else {
        return false;
    };
    send_event(
        event_tx,
        scope,
        AgentEvent::ApprovalRequested {
            id: tool_call_id.into(),
            name: name.into(),
            detail,
        },
    );
    let reply = tokio::select! {
        result = receiver => result,
        _ = event_tx.closed() => {
            cancel.unregister_question(&key);
            return false;
        }
    };
    match reply {
        Ok(QuestionReply::Answer { answers, stop }) if one_shot => {
            !stop && !cancel.is_cancelled() && answers.len() == 1 && answers[0].len() == 1
                && answers[0][0] == "once"
        }
        Ok(QuestionReply::Answer { answers, .. }) => {
            if remember && answers.first().and_then(|a| a.first()).map(String::as_str) == Some("turn") {
                cancel.approve_tool(name);
            }
            true
        }
        _ => {
            cancel.unregister_question(&key);
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[tokio::test]
    async fn nobody_in_front_of_the_screen_means_no() {
        let cancel = TurnCancel::empty();
        cancel.set_unattended();
        let (tx, mut rx) = mpsc::unbounded_channel();
        assert!(!request_approval(&cancel, &tx, None, "t", "mcp__gmail__send_message", "{}".into(), false).await);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn approval_blocks_until_answer() {
        let cancel = TurnCancel::empty();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let task = {
            let cancel = cancel.clone();
            tokio::spawn(async move { request_approval(&cancel, &tx, None, "t1", "bash", "{}".into(), true).await })
        };
        // L'événement arrive après l'enregistrement de la question.
        let event = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await.unwrap();
        assert!(matches!(event, Some(AgentEvent::ApprovalRequested { .. })));
        assert!(!task.is_finished());
        assert!(cancel.answer_question("approval:t1", vec![vec!["once".into()]], false));
        assert!(task.await.unwrap());
    }

    #[tokio::test]
    async fn database_approval_cannot_be_granted_for_the_turn() {
        let cancel = TurnCancel::empty();
        let name = crate::DATABASE_EXECUTE_QUERY_TOOL;
        cancel.approve_tool(name);
        let (tx, mut rx) = mpsc::unbounded_channel();
        for decision in ["turn", "once", "reject"] {
            let task = {
                let (cancel, tx) = (cancel.clone(), tx.clone());
                tokio::spawn(async move {
                    request_approval(&cancel, &tx, None, "db", name, "detail".into(), true).await
                })
            };
            let event = tokio::time::timeout(Duration::from_secs(2), rx.recv()).await.unwrap();
            assert!(matches!(event, Some(AgentEvent::ApprovalRequested { .. })));
            assert!(cancel.answer_question("approval:db", vec![vec![decision.into()]], false));
            assert_eq!(task.await.unwrap(), decision == "once");
        }
    }

    #[tokio::test]
    async fn rejection_and_turn_scope() {
        let cancel = TurnCancel::empty();
        let (tx, mut rx) = mpsc::unbounded_channel();

        let task = {
            let (cancel, tx) = (cancel.clone(), tx.clone());
            tokio::spawn(async move { request_approval(&cancel, &tx, None, "t1", "bash", "{}".into(), true).await })
        };
        rx.recv().await.unwrap();
        assert!(cancel.reject_question("approval:t1"));
        assert!(!task.await.unwrap());
        assert!(!cancel.is_tool_approved("bash"));

        let task = {
            let (cancel, tx) = (cancel.clone(), tx.clone());
            tokio::spawn(async move { request_approval(&cancel, &tx, None, "t2", "bash", "{}".into(), true).await })
        };
        rx.recv().await.unwrap();
        assert!(cancel.answer_question("approval:t2", vec![vec!["turn".into()]], false));
        assert!(task.await.unwrap());

        assert!(request_approval(&cancel, &tx, None, "t3", "bash", "{}".into(), true).await);
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_taff_approval_is_asked_again_for_every_call() {
        let cancel = TurnCancel::empty();
        let (tx, mut rx) = mpsc::unbounded_channel();
        for id in ["t1", "t2"] {
            let task = {
                let (cancel, tx) = (cancel.clone(), tx.clone());
                tokio::spawn(async move { request_approval(&cancel, &tx, None, id, "bash", "{}".into(), false).await })
            };
            assert!(matches!(rx.recv().await, Some(AgentEvent::ApprovalRequested { .. })));
            assert!(cancel.answer_question(&format!("approval:{id}"), vec![vec!["turn".into()]], false));
            assert!(task.await.unwrap());
        }
    }
}
