//! Claake Taff: everyday work for people who never want to see a file tree or a terminal.
//!
//! One module per feature slice. A slice owns its data, its rules and its tests; the matching
//! Tauri commands live in `src-tauri/src/taff/<slice>.rs` and its screens in `src/taff/<slice>/`.

pub mod apps;
pub mod automations;
pub mod methods;
pub mod memory;
pub mod policy;
pub mod prompt;
pub mod spaces;
