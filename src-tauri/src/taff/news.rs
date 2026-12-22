//! What waits for the user in Taff: a dot on the icon of the app, one bounce when it arrives, and a dot on "Taff" in
//! the window of Claake Code.

use crate::*;

fn waiting() -> bool {
    super::companion::unread() || super::rooms::any_unread()
}

/// Asked from Claake Code too: it only reads, and makes nothing for someone who never opened Taff.
#[tauri::command]
pub(crate) async fn taff_news() -> bool {
    waiting()
}

pub(super) fn update(app: &AppHandle, arrived: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let waiting = waiting();
    if waiting && window.is_focused().unwrap_or(false) {
        return;
    }
    let _ = window.set_badge_count(waiting.then_some(1));
    if waiting && arrived {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}
