//! A dot on the icon of the app while something waits for the user, and one bounce when it arrives.

use crate::*;

pub(super) fn update(app: &AppHandle, arrived: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let waiting = super::companion::unread() || super::rooms::any_unread();
    if waiting && window.is_focused().unwrap_or(false) {
        return;
    }
    let _ = window.set_badge_count(waiting.then_some(1));
    if waiting && arrived {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
}
