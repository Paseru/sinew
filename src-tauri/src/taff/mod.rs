//! Tauri commands of Claake Taff, one file per feature slice. The rules live in `claakecode-taff`.

use crate::*;
use claakecode_taff::spaces::Kind;

pub(super) mod alone;
pub(super) mod apps;
pub(super) mod automations;
pub(super) mod companion;
pub(super) mod documents;
pub(super) mod memory;
pub(super) mod methods;
pub(super) mod news;
pub(super) mod pages;
pub(super) mod research;
pub(super) mod rooms;
pub(super) mod safety;
pub(super) mod spaces;

pub(super) fn root() -> std::result::Result<PathBuf, String> {
    home_dir()
        .map(|home| claakecode_taff::spaces::root_in(&home))
        .ok_or_else(|| "home folder not found".to_string())
}

/// True for a folder of Taff or of the research.
pub(super) fn is_space(workspace: &Path) -> bool {
    root().is_ok_and(|root| claakecode_taff::spaces::is_space(&root, workspace))
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// Base prompt of a Taff conversation, or `None` when `workspace` belongs to Claake Code.
/// A slice that has something to tell the agent adds its section here.
pub(super) fn system_prompt(workspace: &Path) -> Option<String> {
    let root = root().ok()?;
    let kind = claakecode_taff::spaces::kind_of(&root, workspace)?;
    let base = match kind {
        Kind::Everyday | Kind::Companion => claakecode_taff::prompt::SYSTEM_PROMPT,
        Kind::Research => claakecode_taff::research::PROMPT,
    };
    let mut sections = vec![base.to_string()];
    if kind == Kind::Companion {
        sections.push(claakecode_taff::companion::PROMPT.to_string());
    }
    sections.extend(claakecode_taff::methods::prompt_section(&root, workspace));
    sections.push(claakecode_taff::office::PROMPT.to_string());
    sections.push(claakecode_taff::pages::PROMPT.to_string());
    sections.extend(claakecode_taff::memory::personal_prompt(&root));
    // Last, because it changes every day: what comes before stays in the cache of the model.
    sections.push(format!("Today is {}.", chrono::Local::now().format("%A %Y-%m-%d")));
    Some(sections.join("\n\n"))
}
