//! Limits of the current workspace: `Some` in a Taff space, `None` in Claake Code.

use std::path::Path;

pub use claakecode_taff::policy::SpacePolicy;

/// Every tool asks with its own workspace, so an entry point cannot forget to pass the limits.
pub fn space_policy(workspace: &Path) -> Option<SpacePolicy> {
    let root = claakecode_taff::spaces::root_in(&crate::sensitive::real_home()?);
    claakecode_taff::policy::policy(&root, workspace)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EditFileTool, GlobTool, GrepTool, ReadTool, ToolRunResult, WriteFileTool};
    use serde_json::json;
    use std::{collections::HashMap, path::PathBuf};

    /// Two projects in a temporary Taff folder; the second holds `Documents/notes.txt`.
    struct Projects {
        base: PathBuf,
        a: PathBuf,
        b: PathBuf,
        policy: Option<SpacePolicy>,
    }

    impl Projects {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!("claakecode-space-{}", uuid::Uuid::new_v4()));
            let root = claakecode_taff::spaces::root_in(&base);
            let a = claakecode_taff::spaces::create(&root, "A", "", 1).unwrap().path.canonicalize().unwrap();
            let b = claakecode_taff::spaces::create(&root, "B", "", 2).unwrap().path.canonicalize().unwrap();
            std::fs::write(a.join("Documents/mine.txt"), "needle mine").unwrap();
            std::fs::write(b.join("Documents/notes.txt"), "needle secret").unwrap();
            let policy = claakecode_taff::policy::policy(&root, &a);
            Self { base, a, b, policy }
        }
    }

    impl Drop for Projects {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    fn refused(result: ToolRunResult) -> bool {
        result.is_error && !result.content.contains("needle")
    }

    #[tokio::test]
    async fn file_tools_cannot_reach_another_project() {
        let projects = Projects::new();
        let (a, b) = (&projects.a, &projects.b);
        let policy = &projects.policy;
        let mut escapes = vec![
            b.join("Documents/notes.txt").display().to_string(),
            a.join("../B/Documents/notes.txt").display().to_string(),
            "../B/Documents/notes.txt".to_string(),
        ];
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(b, a.join("link")).unwrap();
            escapes.push("link/Documents/notes.txt".into());
            escapes.push(a.join("link/Documents/notes.txt").display().to_string());
        }
        let ranges = json!([{ "limit": 10 }]);
        for path in &escapes {
            let read = ReadTool::new(a).with_policy(policy.clone()).run(json!({ "path": path, "ranges": ranges })).await;
            assert!(refused(read), "read {path}");
            let grep = GrepTool::new(a).with_policy(policy.clone()).run(json!({ "pattern": "needle", "path": path })).await;
            assert!(refused(grep), "grep {path}");
            let glob = GlobTool::new(a).with_policy(policy.clone()).run(json!({ "pattern": "**/*", "path": path })).await;
            assert!(refused(glob), "glob {path}");
            let write = WriteFileTool::new(a).run(json!({ "path": path, "content": "x" }), &HashMap::new()).await;
            assert!(refused(write), "write {path}");
            let edit = json!({ "files": [{ "path": path, "edits": [{ "oldContent": "needle", "newContent": "x" }] }] });
            assert!(refused(EditFileTool::new(a).run(edit, &HashMap::new()).await), "edit {path}");
        }
        assert_eq!(std::fs::read_to_string(b.join("Documents/notes.txt")).unwrap(), "needle secret");

        for path in ["Documents/mine.txt".to_string(), a.join("Documents/mine.txt").display().to_string()] {
            let read = ReadTool::new(a).with_policy(policy.clone()).run(json!({ "path": path, "ranges": ranges })).await;
            assert!(read.content.contains("needle mine"), "{}", read.content);
        }
    }

    #[test]
    fn claake_code_workspaces_have_no_limits() {
        let projects = Projects::new();
        assert_eq!(space_policy(&projects.a), None);
        assert_eq!(space_policy(Path::new(env!("CARGO_MANIFEST_DIR"))), None);
    }

    #[test]
    fn a_taff_space_keeps_its_own_tools() {
        let projects = Projects::new();
        let policy = projects.policy.as_ref().unwrap();
        let own = [crate::office::descriptors(), crate::research::descriptors(), vec![crate::planning::descriptor()]];
        for tool in own.into_iter().flatten() {
            assert!(policy.allows_tool(&tool.name), "{}", tool.name);
        }
    }
}
