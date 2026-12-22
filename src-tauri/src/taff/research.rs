use super::root;
use crate::*;
use claakecode_taff::research::{self, Source};
use claakecode_taff::spaces;

fn topic(space: &str) -> std::result::Result<PathBuf, String> {
    let space = PathBuf::from(space);
    if !spaces::is_space(&root()?, &space) {
        return Err("this is not a topic".into());
    }
    Ok(space)
}

/// What the agent opened in this topic, newest first.
#[tauri::command]
pub(crate) async fn taff_sources(space: String) -> std::result::Result<Vec<Source>, String> {
    research::sources(&topic(&space)?).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_remove_source(
    space: String,
    id: String,
) -> std::result::Result<(), String> {
    research::remove_source(&topic(&space)?, &id).map_err(error_to_string)
}
