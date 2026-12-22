//! Tauri commands of Claake Taff, one file per feature slice. The rules live in `claakecode-taff`.

use crate::*;
use claakecode_taff::spaces::Kind;

pub(super) mod apps;
pub(super) mod automations;
pub(super) mod documents;
pub(super) mod memory;
pub(super) mod methods;
pub(super) mod pages;
pub(super) mod research;
pub(super) mod safety;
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
    let base = match claakecode_taff::spaces::kind_of(&root, workspace)? {
        Kind::Everyday => claakecode_taff::prompt::SYSTEM_PROMPT,
        Kind::Research => claakecode_taff::research::PROMPT,
    };
    let mut sections = vec![base.to_string()];
    sections.extend(claakecode_taff::methods::prompt_section(&root, workspace));
    sections.push(claakecode_taff::office::PROMPT.to_string());
    sections.push(claakecode_taff::pages::PROMPT.to_string());
    sections.extend(claakecode_taff::memory::personal_prompt(&root));
    Some(sections.join("\n\n"))
}
