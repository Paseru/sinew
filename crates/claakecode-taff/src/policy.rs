//! Limits of the agent in a Taff space. This public cannot judge a command, so the app decides.
//!
//! [`policy`] is the only place that says whether a workspace is limited. `None` means Claake Code:
//! nothing changes there.

use std::fs;
use std::path::{Component, Path, PathBuf};

use anyhow::{bail, Context, Result};
use serde_json::Value;

use crate::spaces;

/// Tools of a Taff space, besides the connected applications. Any other tool, now or later, stays in
/// Claake Code: databases, agent teams and Party are for developers, and `skill` opens files for the
/// agent without the limits below.
const TOOLS: [&str; 20] = [
    "bash",
    "bash_input",
    "python",
    "read",
    "glob",
    "grep",
    "edit_file",
    "write_file",
    "read_document",
    "create_document",
    "create_image",
    "web_search",
    "web_fetch",
    "search_papers",
    "read_paper",
    "plan_request",
    "question",
    "todo_list",
    "clean_context",
    "load_mcp_tool",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpacePolicy {
    /// Canonical folder of the space.
    space: PathBuf,
}

/// Limits of `workspace`, or `None` when it is not a Taff space.
pub fn policy(root: &Path, workspace: &Path) -> Option<SpacePolicy> {
    spaces::is_space(root, workspace).then(|| SpacePolicy {
        space: spaces::real_path(workspace),
    })
}

impl SpacePolicy {
    /// Fails when `path` leaves the space once symlinks and `..` are resolved. A path that does not
    /// exist yet is judged by its closest existing parent, and may not go back up after it.
    pub fn ensure_inside(&self, path: &Path) -> Result<()> {
        let mut existing = path;
        while existing.symlink_metadata().is_err() {
            existing = existing.parent().context("invalid path")?;
        }
        let climbs = path
            .strip_prefix(existing)?
            .components()
            .any(|part| part == Component::ParentDir);
        if climbs
            || !existing
                .canonicalize()
                .is_ok_and(|real| real.starts_with(&self.space))
        {
            bail!(
                "{} is outside this project: only its own files can be used",
                path.display()
            );
        }
        Ok(())
    }

    pub fn allows_tool(&self, name: &str) -> bool {
        name.starts_with("mcp__") || TOOLS.contains(&name)
    }

    /// Whether the user must accept this call. `unsafe_app_action`: a tool of a connected app that is
    /// not declared read-only. `sandboxed`: commands cannot leave the space on this computer.
    pub fn needs_approval(
        &self,
        tool: &str,
        input: &Value,
        unsafe_app_action: bool,
        sandboxed: bool,
    ) -> bool {
        let runs_code = match tool {
            "bash" | "python" => true,
            // Without text, the call only reads the output of a command already accepted.
            "bash_input" => input["input"].as_str().is_some_and(|text| !text.is_empty()),
            _ => false,
        };
        // A planned request will use the subscription without the user in front of the screen.
        unsafe_app_action || tool == "plan_request" || (runs_code && !sandboxed)
    }

    /// A document picked by the user elsewhere on the computer is copied to the project, because the
    /// agent cannot open it where it is. Returns the path to give to the agent.
    pub fn adopt_document(&self, picked: &Path) -> Result<PathBuf> {
        if !picked.is_file() || self.ensure_inside(picked).is_ok() {
            return Ok(picked.to_path_buf());
        }
        let documents = self.space.join(spaces::DOCUMENTS_DIR);
        self.ensure_inside(&documents)?;
        let name = Path::new(picked.file_name().context("invalid path")?);
        let stem = name.file_stem().unwrap_or_default().to_string_lossy();
        let extension = name
            .extension()
            .map(|ext| format!(".{}", ext.to_string_lossy()))
            .unwrap_or_default();
        let content = fs::read(picked).context("unable to read the attached document")?;
        let mut target = documents.join(name);
        let mut n = 2;
        while target.symlink_metadata().is_ok() {
            if self.ensure_inside(&target).is_ok()
                && fs::read(&target).is_ok_and(|same| same == content)
            {
                return Ok(target);
            }
            target = documents.join(format!("{stem} {n}{extension}"));
            n += 1;
        }
        fs::write(&target, content)
            .context("unable to copy the attached document into the project")?;
        Ok(target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `<temp>/Claake Taff` with the projects A and B.
    fn two_projects() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let home = tempfile::tempdir().unwrap();
        let root = spaces::root_in(&home.path().canonicalize().unwrap());
        let a = spaces::create(&root, "A", "", 1).unwrap().path;
        let b = spaces::create(&root, "B", "", 2).unwrap().path;
        fs::write(b.join("Documents/notes.txt"), "secret").unwrap();
        (home, root, a, b)
    }

    #[test]
    fn only_taff_spaces_have_limits() {
        let (home, root, a, _) = two_projects();
        assert!(policy(&root, &a).is_some());
        assert!(policy(&root, &spaces::free_space(&root).unwrap()).is_some());
        for code in [home.path(), &root, &a.join("Documents")] {
            assert_eq!(policy(&root, code), None);
        }
    }

    #[test]
    fn the_limits_survive_the_archiving_of_the_project_during_a_turn() {
        let (_home, root, a, b) = two_projects();
        let id = spaces::list(&root)
            .unwrap()
            .into_iter()
            .find(|project| project.path == a)
            .unwrap()
            .id;
        spaces::archive(&root, &id).unwrap();
        assert!(policy(&root, &a).unwrap().ensure_inside(&b).is_err());
    }

    #[test]
    fn a_path_cannot_leave_the_space() {
        let (_home, root, a, b) = two_projects();
        let policy = policy(&root, &a).unwrap();
        assert!(policy.ensure_inside(&a.join("AGENTS.md")).is_ok());
        assert!(policy
            .ensure_inside(&a.join("Creations/new/report.txt"))
            .is_ok());
        assert!(policy
            .ensure_inside(&b.join("Documents/notes.txt"))
            .is_err());
        assert!(policy
            .ensure_inside(&a.join("../B/Documents/notes.txt"))
            .is_err());
        assert!(policy
            .ensure_inside(&a.join("Creations/missing/../../../B/new.txt"))
            .is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&b, a.join("link")).unwrap();
            std::os::unix::fs::symlink(b.join("missing"), a.join("dangling")).unwrap();
            assert!(policy
                .ensure_inside(&a.join("link/Documents/notes.txt"))
                .is_err());
            assert!(policy.ensure_inside(&a.join("link/new.txt")).is_err());
            assert!(policy.ensure_inside(&a.join("dangling")).is_err());
        }
    }

    #[test]
    fn developer_tools_are_removed_and_everyday_tools_stay() {
        let (_home, root, a, _) = two_projects();
        let policy = policy(&root, &a).unwrap();
        for name in [
            "database_execute_query",
            "team_run",
            "agent",
            "party_post",
            "skill",
            "a_tool_of_tomorrow",
        ] {
            assert!(!policy.allows_tool(name), "{name}");
        }
        for name in [
            "read",
            "write_file",
            "bash",
            "python",
            "web_search",
            "question",
            "todo_list",
            "mcp__gmail__send",
        ] {
            assert!(policy.allows_tool(name), "{name}");
        }
    }

    #[test]
    fn commands_need_an_approval_only_without_a_sandbox() {
        let (_home, root, a, _) = two_projects();
        let policy = policy(&root, &a).unwrap();
        for (tool, input) in [
            ("bash", json!({})),
            ("python", json!({})),
            ("bash_input", json!({ "input": "y\n" })),
        ] {
            assert!(policy.needs_approval(tool, &input, false, false), "{tool}");
            assert!(!policy.needs_approval(tool, &input, false, true), "{tool}");
        }
        assert!(!policy.needs_approval("bash_input", &json!({ "session_id": 1 }), false, false));
        assert!(!policy.needs_approval("read", &json!({}), false, false));
        assert!(policy.needs_approval("mcp__gmail__send", &json!({}), true, true));
    }

    #[test]
    fn a_picked_document_is_copied_once_and_never_replaces_another() {
        let (home, root, a, _) = two_projects();
        let policy = policy(&root, &a).unwrap();
        let picked = home.path().join("budget.xlsx");
        fs::write(&picked, "v1").unwrap();
        let copy = policy.adopt_document(&picked).unwrap();
        assert_eq!(copy, a.join("Documents/budget.xlsx"));
        assert_eq!(policy.adopt_document(&picked).unwrap(), copy);
        fs::write(&picked, "v2").unwrap();
        assert_eq!(
            policy.adopt_document(&picked).unwrap(),
            a.join("Documents/budget 2.xlsx")
        );
        assert_eq!(fs::read_to_string(copy).unwrap(), "v1");
    }
}
