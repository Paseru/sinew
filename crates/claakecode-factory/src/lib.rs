//! Juge déterministe de la factory : politique, empreintes, gardes, JUnit.

mod junit;
pub mod machine;
pub mod prompts;
mod oracle;
mod policy;
mod red;
mod runner;
mod verify;

pub use junit::{parse_junit, Case, CaseStatus, Junit};
pub use oracle::{freeze, sha256, watched_diff, FrozenContract};
pub use policy::{Budget, Contract, Ecosystem, Guard, Models, Policy};
pub use red::red;
pub use runner::{CommandResult, CommandRunner, ShellRunner};
pub use verify::{verify, GuardResult, Verdict};
