//! Documents of a space: what the user gave (`Documents/`) and what Claaky made (`Creations/`).
//!
//! Files are named by their path inside the space (`Creations/Fiche.docx`). Every function checks
//! that the path stays in one of the two folders, so a path sent by the screen is never trusted.

use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{bail, Context, Result};
use serde::Serialize;

use crate::share;
use crate::spaces::{self, CREATIONS_DIR, DOCUMENTS_DIR};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Document,
    Sheet,
    Slides,
    Pdf,
    Image,
    Text,
    Page,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    /// Path inside the space, with `/`. This is what the commands take back.
    pub path: String,
    pub name: String,
    pub kind: Kind,
    pub size: u64,
    pub modified_ms: u64,
    /// Absolute path, only for the preview.
    pub full_path: PathBuf,
}

/// Files of `Documents/` or `Creations/`, newest first, hidden files skipped.
/// With `since_ms`, only the files changed at or after that time.
pub fn list(
    root: &Path,
    space: &Path,
    folder: &str,
    since_ms: Option<u64>,
) -> Result<Vec<Document>> {
    let space = space_dir(root, space)?;
    let dir = known_folder(folder)?;
    let mut found = Vec::new();
    let mut pending = vec![space.join(dir)];
    while let Some(current) = pending.pop() {
        let entries = match fs::read_dir(&current) {
            Ok(entries) => entries,
            Err(err) if err.kind() == ErrorKind::NotFound => continue,
            Err(err) => return Err(err).context("unable to list the documents"),
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            if file_type.is_dir() {
                pending.push(entry.path());
            } else if file_type.is_file() {
                found.extend(
                    describe(&space, entry.path())
                        .filter(|doc| since_ms.map_or(true, |since| doc.modified_ms >= since)),
                );
            }
        }
    }
    found.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(found)
}

/// Copies files into `Documents/`. A name that is taken gets a number; nothing is overwritten.
pub fn import(root: &Path, space: &Path, sources: &[PathBuf]) -> Result<Vec<Document>> {
    let target = space_dir(root, space)?.join(DOCUMENTS_DIR);
    fs::create_dir_all(&target).context("unable to create the documents folder")?;
    let space = space_dir(root, space)?;
    let mut added = Vec::new();
    for source in sources {
        let name = source
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|_| source.is_file());
        let Some(name) = name else {
            bail!("only files can be added")
        };
        let mut input = fs::File::open(source).context("unable to read the file")?;
        let (mut output, copy) = claim_file(&target, name)?;
        if let Err(err) = io::copy(&mut input, &mut output) {
            let _ = fs::remove_file(&copy);
            return Err(err).context("unable to copy the file");
        }
        added.extend(describe(&space, copy));
    }
    Ok(added)
}

/// Renames a file and keeps its extension. Fails when the name is taken.
pub fn rename(root: &Path, space: &Path, path: &str, new_name: &str) -> Result<()> {
    let file = locate(root, space, path)?;
    let name = new_name.trim();
    if name.is_empty()
        || name.starts_with('.')
        || name
            .chars()
            .any(|c| c.is_control() || r#"/\:*?"<>|"#.contains(c))
    {
        bail!("this name is not allowed");
    }
    let target = match file.extension() {
        Some(extension) => file.with_file_name(format!("{name}.{}", extension.to_string_lossy())),
        None => file.with_file_name(name),
    };
    if target.symlink_metadata().is_ok() && target.canonicalize()? != file {
        bail!("a file with this name already exists");
    }
    fs::rename(&file, &target).context("unable to rename the file")?;
    share::renamed(root, &file, &target)
}

pub(crate) fn modified_ms(file: &Path) -> Result<u64> {
    let modified = fs::metadata(file)?.modified()?;
    Ok(modified.duration_since(UNIX_EPOCH)?.as_millis() as u64)
}

/// Absolute path of a file of `Documents/` or `Creations/`, from a path relative to the space
/// (or absolute). Fails for anything else.
pub fn locate(root: &Path, space: &Path, path: &str) -> Result<PathBuf> {
    let space = space_dir(root, space)?;
    let file = space
        .join(path)
        .canonicalize()
        .context("the file does not exist")?;
    let inside = [DOCUMENTS_DIR, CREATIONS_DIR]
        .iter()
        .any(|dir| file.starts_with(space.join(dir)));
    if !inside || !file.is_file() {
        bail!("this is not one of the documents");
    }
    Ok(file)
}

/// Files that may open from a card: documents and media. Claaky may create files, so anything the
/// system could run, even without an extension, is refused.
pub fn can_open(file: &Path) -> bool {
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let extension = file.extension().unwrap_or_default().to_string_lossy();
    kind_of(&name) != Kind::Other
        || matches!(
            extension.to_lowercase().as_str(),
            "docm"
                | "xlsm"
                | "pptm"
                | "epub"
                | "ics"
                | "vcf"
                | "zip"
                | "mp3"
                | "m4a"
                | "wav"
                | "mp4"
                | "mov"
        )
}

fn describe(space: &Path, path: PathBuf) -> Option<Document> {
    let meta = fs::metadata(&path).ok()?;
    let name = path.file_name()?.to_string_lossy().into_owned();
    let modified_ms = modified_ms(&path).ok()?;
    let relative: Vec<_> = path
        .strip_prefix(space)
        .ok()?
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect();
    Some(Document {
        path: relative.join("/"),
        kind: kind_of(&name),
        name,
        size: meta.len(),
        modified_ms,
        full_path: path,
    })
}

fn space_dir(root: &Path, space: &Path) -> Result<PathBuf> {
    if !spaces::is_space(root, space) {
        bail!("this is not a project folder");
    }
    Ok(space.canonicalize()?)
}

fn known_folder(folder: &str) -> Result<&'static str> {
    [DOCUMENTS_DIR, CREATIONS_DIR]
        .into_iter()
        .find(|dir| *dir == folder)
        .context("unknown folder")
}

/// Creates `<dir>/<name>`, or `<stem> 2.<ext>`, `<stem> 3.<ext>`… when it is taken.
fn claim_file(dir: &Path, name: &str) -> Result<(fs::File, PathBuf)> {
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name, String::new()),
    };
    for n in 1.. {
        let path = dir.join(if n == 1 {
            name.to_string()
        } else {
            format!("{stem} {n}{extension}")
        });
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((file, path)),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err).context("unable to create the file"),
        }
    }
    unreachable!()
}

pub(crate) fn kind_of(name: &str) -> Kind {
    let extension = name
        .rsplit_once('.')
        .map_or(String::new(), |(_, extension)| extension.to_lowercase());
    match extension.as_str() {
        "doc" | "docx" | "odt" | "rtf" | "pages" => Kind::Document,
        "xls" | "xlsx" | "ods" | "csv" | "numbers" => Kind::Sheet,
        "ppt" | "pptx" | "odp" | "key" => Kind::Slides,
        "pdf" => Kind::Pdf,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" => Kind::Image,
        "txt" | "md" => Kind::Text,
        "html" | "htm" => Kind::Page,
        _ => Kind::Other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> (tempfile::TempDir, PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let space = spaces::create(root.path(), "Classe", "", 1).unwrap().path;
        (root, space)
    }

    #[test]
    fn lists_both_folders_newest_first_without_hidden_files() {
        let (root, space) = project();
        let old = space.join("Documents/notes.txt");
        fs::write(&old, "a").unwrap();
        fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1000))
            .unwrap();
        fs::create_dir(space.join("Documents/Cours")).unwrap();
        fs::write(space.join("Documents/Cours/leçon.PDF"), "b").unwrap();
        fs::write(space.join("Documents/.DS_Store"), "x").unwrap();
        fs::write(space.join("Creations/Fiche.docx"), "c").unwrap();

        let documents = list(root.path(), &space, "Documents", None).unwrap();
        let seen: Vec<_> = documents
            .iter()
            .map(|doc| (doc.path.as_str(), doc.kind))
            .collect();
        assert_eq!(
            seen,
            [
                ("Documents/Cours/leçon.PDF", Kind::Pdf),
                ("Documents/notes.txt", Kind::Text)
            ]
        );
        let creations = list(root.path(), &space, "Creations", None).unwrap();
        assert_eq!(
            (creations[0].name.as_str(), creations[0].kind),
            ("Fiche.docx", Kind::Document)
        );
        assert!(list(
            root.path(),
            &space,
            "Creations",
            Some(creations[0].modified_ms + 1)
        )
        .unwrap()
        .is_empty());
        assert!(list(root.path(), &space, "..", None).is_err());
    }

    #[test]
    fn importing_never_overwrites_a_document() {
        let (root, space) = project();
        let source = tempfile::tempdir().unwrap();
        fs::write(source.path().join("Budget.xlsx"), "nouveau").unwrap();
        fs::write(space.join("Documents/Budget.xlsx"), "ancien").unwrap();
        let added = import(root.path(), &space, &[source.path().join("Budget.xlsx")]).unwrap();
        assert_eq!(added[0].path, "Documents/Budget 2.xlsx");
        assert_eq!(
            fs::read_to_string(space.join("Documents/Budget.xlsx")).unwrap(),
            "ancien"
        );
        assert_eq!(
            fs::read_to_string(space.join("Documents/Budget 2.xlsx")).unwrap(),
            "nouveau"
        );
        assert!(import(root.path(), &space, &[source.path().to_path_buf()]).is_err());
    }

    #[test]
    fn renaming_keeps_the_extension_and_refuses_a_taken_name() {
        let (root, space) = project();
        fs::write(space.join("Creations/a.docx"), "a").unwrap();
        fs::write(space.join("Creations/b.docx"), "b").unwrap();
        rename(root.path(), &space, "Creations/a.docx", "Cours 1").unwrap();
        assert!(space.join("Creations/Cours 1.docx").is_file());
        assert!(rename(root.path(), &space, "Creations/Cours 1.docx", "b").is_err());
        assert!(rename(root.path(), &space, "Creations/Cours 1.docx", "../x").is_err());
        rename(root.path(), &space, "Creations/Cours 1.docx", "COURS 1").unwrap();
    }

    #[test]
    fn a_path_from_the_screen_cannot_leave_the_two_folders() {
        let (root, space) = project();
        fs::write(space.join("Creations/ok.txt"), "").unwrap();
        fs::write(space.join("AGENTS.md"), "").unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        assert!(locate(root.path(), &space, "Creations/ok.txt").is_ok());
        assert!(locate(root.path(), &space, "Creations/../AGENTS.md").is_err());
        assert!(locate(root.path(), &space, outside.path().to_str().unwrap()).is_err());
        assert!(locate(root.path(), &space, "Creations").is_err());
        assert!(
            can_open(Path::new("Creations/Fiche.DOCX"))
                && !can_open(Path::new("Creations/Lancer.command"))
                && !can_open(Path::new("Creations/Lancer"))
        );
        assert!(locate(root.path(), root.path(), "Creations/ok.txt").is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.path(), space.join("Documents/link.txt")).unwrap();
            assert!(locate(root.path(), &space, "Documents/link.txt").is_err());
        }
    }
}
