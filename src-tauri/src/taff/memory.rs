use super::root;
use crate::*;
use claakecode_taff::memory::{self, ProjectMemory, SaveOutcome};

#[tauri::command]
pub(crate) async fn taff_project_memory(project_id: String) -> std::result::Result<ProjectMemory, String> {
    memory::read_project(&root()?, &project_id).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_save_project_memory(
    project_id: String,
    goal: String,
    items: Vec<String>,
    version: String,
) -> std::result::Result<SaveOutcome, String> {
    memory::save_project(&root()?, &project_id, &goal, &items, &version).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_personal_memory() -> std::result::Result<Vec<String>, String> {
    memory::read_personal(&root()?).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_save_personal_memory(items: Vec<String>) -> std::result::Result<Vec<String>, String> {
    memory::save_personal(&root()?, &items).map_err(error_to_string)
}
