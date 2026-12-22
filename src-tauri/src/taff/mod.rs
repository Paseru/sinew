//! Tauri commands of Claake Taff, one file per feature slice. The rules live in `claakecode-taff`.

use crate::*;

pub(super) mod automations;
pub(super) mod spaces;

pub(super) fn root() -> std::result::Result<PathBuf, String> {
    home_dir()
        .map(|home| claakecode_taff::spaces::root_in(&home))
        .ok_or_else(|| "home folder not found".to_string())
}

/// Base prompt of a Taff conversation, or `None` when `workspace` belongs to Claake Code.
/// A slice that has something to tell the agent adds its section here.
pub(super) fn system_prompt(workspace: &Path) -> Option<String> {
    let root = root().ok()?;
    if !claakecode_taff::spaces::is_space(&root, workspace) {
        return None;
    }
    let sections = [claakecode_taff::prompt::SYSTEM_PROMPT.to_string()];
    Some(sections.join("\n\n"))
}
