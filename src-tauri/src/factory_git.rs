//! Git primitives for the factory: isolated branch, snapshots, diffs, commits and write zones.
//! Everything shells out to `git -C <root>`. Nothing here pushes. `.claake/factory/` is the
//! run's scratch space and never counts as a change.
use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

const SCRATCH: &str = ".claake/factory";
const BRANCH_PREFIX: &str = "factory/";

fn run(root: &Path, args: &[&str], index: Option<&Path>) -> Result<String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(root).args(args);
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    let output = command.output().context("failed to start git")?;
    if !output.status.success() {
        bail!(
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub(super) fn git(root: &Path, args: &[&str]) -> Result<String> {
    Ok(run(root, args, None)?.trim().to_string())
}

fn unique_sibling(root: &Path, label: &str) -> Result<PathBuf> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let root = root.canonicalize().context("repository path")?;
    let parent = root.parent().context("repository has no parent directory")?;
    let name = root.file_name().and_then(|n| n.to_str()).unwrap_or("repo");
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!("{name}-{label}-{}-{n}", std::process::id())))
}

/// Isolated worktree on a new branch `factory/<id>`, from HEAD.
pub(super) fn create(root: &Path, id: &str) -> Result<PathBuf> {
    let branch = format!("{BRANCH_PREFIX}{id}");
    let mut path = unique_sibling(root, &format!("factory-{id}"))?;
    path.set_extension("");
    let path_arg = path.display().to_string();
    git(root, &["worktree", "add", "-b", &branch, &path_arg, "HEAD"])?;
    Ok(path.canonicalize().unwrap_or(path))
}

/// HEAD, current branch and every ref, to detect history rewrites.
pub(super) fn snapshot(root: &Path) -> Result<String> {
    let head = git(root, &["rev-parse", "HEAD"])?;
    let branch = git(root, &["branch", "--show-current"])?;
    let refs = git(root, &["for-each-ref", "--format=%(refname) %(objectname)"])?;
    Ok(format!("HEAD {head}\nbranch {branch}\n{refs}"))
}

/// Runs `f` with a throwaway index holding HEAD plus every working-tree change
/// (untracked included, scratch excluded). The real index is left alone.
fn with_tree_index<T>(root: &Path, f: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let index = unique_sibling(root, "index")?.with_extension("tmp");
    let result = (|| {
        run(root, &["read-tree", "HEAD"], Some(&index))?;
        let exclude = format!(":(exclude){SCRATCH}");
        run(root, &["add", "-A", "--", ".", &exclude], Some(&index))?;
        f(&index)
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// Changes against HEAD as a patch, new files included, scratch excluded.
pub(super) fn diff(root: &Path) -> Result<String> {
    with_tree_index(root, |index| {
        run(root, &["diff", "--cached", "--no-color", "--no-ext-diff", "HEAD"], Some(index))
    })
}

/// Commits everything but the scratch space and returns the new sha.
pub(super) fn commit(root: &Path, message: &str) -> Result<String> {
    let exclude = format!(":(exclude){SCRATCH}");
    git(root, &["add", "-A", "--", ".", &exclude])?;
    git(
        root,
        &[
            "-c", "user.name=Claake Factory",
            "-c", "user.email=factory@claake.local",
            "commit", "--no-verify", "-m", message,
        ],
    )?;
    git(root, &["rev-parse", "HEAD"])
}

/// Detached worktree at `sha`, free of anything ignored by git.
pub(super) fn clean_copy(root: &Path, sha: &str) -> Result<PathBuf> {
    let path = unique_sibling(root, "clean")?;
    let path_arg = path.display().to_string();
    git(root, &["worktree", "add", "--detach", &path_arg, sha])?;
    Ok(path.canonicalize().unwrap_or(path))
}

pub(super) fn remove_copy(root: &Path, copy: &Path) -> Result<()> {
    let copy_arg = copy.display().to_string();
    git(root, &["worktree", "remove", "--force", &copy_arg])?;
    Ok(())
}

/// Soft reset to `sha`; only ever on a `factory/` branch.
pub(super) fn rollback(root: &Path, sha: &str) -> Result<()> {
    let branch = git(root, &["branch", "--show-current"])?;
    if !branch.starts_with(BRANCH_PREFIX) {
        bail!("refusing to roll back branch {branch:?}: not a {BRANCH_PREFIX} branch");
    }
    git(root, &["reset", "--soft", sha])?;
    Ok(())
}

/// Fails if any change from HEAD (untracked included, scratch excluded) is outside `allowed`.
/// Each entry is a file or a directory prefix.
pub(super) fn zone(root: &Path, allowed: &[String]) -> Result<()> {
    let names = with_tree_index(root, |index| {
        run(root, &["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD"], Some(index))
    })?;
    let outside: Vec<&str> = names
        .split('\0')
        .filter(|p| !p.is_empty())
        .filter(|p| {
            !allowed.iter().any(|a| {
                let a = a.trim_end_matches('/');
                *p == a || p.strip_prefix(a).is_some_and(|rest| rest.starts_with('/'))
            })
        })
        .collect();
    if !outside.is_empty() {
        bail!("changes outside the allowed zone: {}", outside.join(", "));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn repo() -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "factory-git-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let root = base.join("repo");
        fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        git(&root, &["init", "-q", "-b", "main"]).unwrap();
        fs::write(root.join("a.txt"), "a\n").unwrap();
        git(&root, &["add", "."]).unwrap();
        git(&root, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]).unwrap();
        root
    }

    fn cleanup(root: &Path) {
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn create_diff_commit_rollback() {
        let root = repo();
        let wt = create(&root, "r1").unwrap();
        assert_eq!(git(&wt, &["branch", "--show-current"]).unwrap(), "factory/r1");
        let first = git(&wt, &["rev-parse", "HEAD"]).unwrap();
        let snap = snapshot(&wt).unwrap();
        assert!(snap.contains(&first) && snap.contains("branch factory/r1"));

        fs::write(wt.join("a.txt"), "a\nb\n").unwrap();
        fs::write(wt.join("new.txt"), "n\n").unwrap();
        fs::create_dir_all(wt.join(".claake/factory/r1")).unwrap();
        fs::write(wt.join(".claake/factory/r1/out.json"), "{}").unwrap();
        let d = diff(&wt).unwrap();
        assert!(d.contains("+b") && d.contains("new.txt") && !d.contains(".claake"));
        assert!(git(&wt, &["diff", "--cached", "--name-only"]).unwrap().is_empty());

        let sha = commit(&wt, "feat: x").unwrap();
        assert_ne!(sha, first);
        assert!(!git(&wt, &["ls-files"]).unwrap().contains(".claake"));
        assert_ne!(snapshot(&wt).unwrap(), snap);

        rollback(&wt, &first).unwrap();
        assert_eq!(git(&wt, &["rev-parse", "HEAD"]).unwrap(), first);
        assert!(diff(&wt).unwrap().contains("new.txt"));
        assert!(rollback(&root, &first).is_err());
        cleanup(&root);
    }

    #[test]
    fn clean_copy_has_no_ignored_files() {
        let root = repo();
        fs::write(root.join(".gitignore"), ".venv\n").unwrap();
        fs::create_dir_all(root.join(".venv")).unwrap();
        fs::write(root.join(".venv/x"), "x").unwrap();
        let sha = commit_on_main(&root);
        let copy = clean_copy(&root, &sha).unwrap();
        assert!(copy.join("a.txt").exists() && !copy.join(".venv").exists());
        remove_copy(&root, &copy).unwrap();
        assert!(!copy.exists());
        cleanup(&root);
    }

    fn commit_on_main(root: &Path) -> String {
        git(root, &["add", "."]).unwrap();
        git(root, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "ignore"]).unwrap();
        git(root, &["rev-parse", "HEAD"]).unwrap()
    }

    #[test]
    fn zone_checks_tracked_untracked_and_scratch() {
        let root = repo();
        let allowed = vec!["tests".to_string(), "a.txt".to_string()];
        zone(&root, &allowed).unwrap();
        fs::create_dir_all(root.join("tests")).unwrap();
        fs::write(root.join("tests/t.py"), "t").unwrap();
        fs::write(root.join("a.txt"), "changed").unwrap();
        fs::create_dir_all(root.join(".claake/factory/r")).unwrap();
        fs::write(root.join(".claake/factory/r/o.json"), "{}").unwrap();
        zone(&root, &allowed).unwrap();
        fs::write(root.join("src.py"), "s").unwrap();
        let err = zone(&root, &allowed).unwrap_err().to_string();
        assert!(err.contains("src.py") && !err.contains("t.py"));
        fs::remove_file(root.join("src.py")).unwrap();
        fs::create_dir_all(root.join("tests2")).unwrap();
        fs::write(root.join("tests2/x"), "x").unwrap();
        assert!(zone(&root, &allowed).is_err());
        cleanup(&root);
    }
}
