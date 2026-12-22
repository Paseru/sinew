use super::root;
use crate::*;
use claakecode_taff::methods::{self, Draft, Method, Overview, PackSummary};

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MethodsView {
    #[serde(flatten)]
    overview: Overview,
    max_method_chars: usize,
    max_prompt_chars: usize,
}

#[tauri::command]
pub(crate) async fn taff_methods(
    project_id: Option<String>,
) -> std::result::Result<MethodsView, String> {
    Ok(MethodsView {
        overview: methods::overview(&root()?, project_id.as_deref()).map_err(error_to_string)?,
        max_method_chars: methods::MAX_METHOD_CHARS,
        max_prompt_chars: methods::MAX_PROMPT_CHARS,
    })
}

#[tauri::command]
pub(crate) async fn taff_save_method(draft: Draft) -> std::result::Result<Method, String> {
    methods::save(&root()?, draft, now_ms()).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_set_method_enabled(
    id: String,
    enabled: bool,
) -> std::result::Result<(), String> {
    methods::set_enabled(&root()?, &id, enabled).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_delete_method(id: String) -> std::result::Result<(), String> {
    methods::delete(&root()?, &id).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_method_packs(
    lang: String,
    project_id: Option<String>,
) -> std::result::Result<Vec<PackSummary>, String> {
    methods::packs(&root()?, &lang, project_id.as_deref()).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_install_pack(
    pack_id: String,
    lang: String,
    project_id: Option<String>,
) -> std::result::Result<(), String> {
    methods::install_pack(&root()?, &pack_id, &lang, project_id.as_deref(), now_ms())
        .map_err(error_to_string)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn taff_method_from_reply(text: String) -> Option<Draft> {
    methods::parse_reply(&text)
}
