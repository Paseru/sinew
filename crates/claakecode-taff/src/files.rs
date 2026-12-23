//! Files the app keeps for Taff: lists, memories, projects.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::Path;

/// Replaces `path` in one step: after a crash or a power cut, it holds the old content or the new one,
/// never a half. A link planted at `path` is replaced too, and the file it points to is left alone.
pub(crate) fn save(path: &Path, content: impl AsRef<[u8]>) -> io::Result<()> {
    let temporary = path.with_file_name(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let saved = File::create(&temporary)
        .and_then(|mut file| {
            file.write_all(content.as_ref())?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temporary, path));
    if saved.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    saved
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_save_replaces_the_whole_file_and_leaves_nothing_behind() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("list.json");
        save(&file, "a long first content").unwrap();
        save(&file, "short").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "short");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert!(save(&dir.path().join("missing/list.json"), "x").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_save_never_writes_through_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let (outside, link) = (dir.path().join("outside.txt"), dir.path().join("AGENTS.md"));
        fs::write(&outside, "personal").unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        save(&link, "memory").unwrap();
        assert_eq!(fs::read_to_string(&outside).unwrap(), "personal");
        assert_eq!(fs::read_to_string(&link).unwrap(), "memory");
    }
}
