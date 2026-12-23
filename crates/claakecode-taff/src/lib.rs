//! Claake Taff: everyday work for people who never want to see a file tree or a terminal.
//!
//! One module per feature slice. A slice owns its data, its rules and its tests; the matching
//! Tauri commands live in `src-tauri/src/taff/<slice>.rs` and its screens in `src/taff/<slice>/`.

pub mod apps;
pub mod automations;
pub mod companion;
pub mod documents;
mod files;
pub mod memory;
pub mod methods;
pub mod office;
pub mod pages;
pub mod policy;
pub mod prompt;
pub mod research;
pub mod rooms;
pub mod share;
pub mod spaces;
