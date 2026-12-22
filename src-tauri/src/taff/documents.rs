use super::root;
use crate::platform::{open_with_default_app, reveal_path};
use crate::*;
use claakecode_taff::documents::{self, Document};

fn located(space: &str, path: &str) -> std::result::Result<PathBuf, String> {
    documents::locate(&root()?, Path::new(space), path).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_list_documents(
    space: String,
    folder: String,
    since_ms: Option<u64>,
) -> std::result::Result<Vec<Document>, String> {
    documents::list(&root()?, Path::new(&space), &folder, since_ms).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_import_documents(
    space: String,
    sources: Vec<String>,
) -> std::result::Result<Vec<Document>, String> {
    let sources: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
    documents::import(&root()?, Path::new(&space), &sources).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_rename_document(
    space: String,
    path: String,
    name: String,
) -> std::result::Result<(), String> {
    documents::rename(&root()?, Path::new(&space), &path, &name).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_trash_document(
    space: String,
    path: String,
) -> std::result::Result<(), String> {
    move_to_trash(&located(&space, &path)?).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_open_document(
    space: String,
    path: String,
) -> std::result::Result<(), String> {
    let file = located(&space, &path)?;
    if documents::is_program(&file) {
        return Err("this file cannot be opened from here".to_string());
    }
    open_with_default_app(&file).map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_reveal_document(
    space: String,
    path: String,
) -> std::result::Result<(), String> {
    reveal_path(&located(&space, &path)?).map_err(error_to_string)
}

/// The system trash, so the user can get the file back. Claake Code's own trash lives in a temporary folder.
fn move_to_trash(file: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let trash = home_dir().context("home folder not found")?.join(".Trash");
        let name = file
            .file_name()
            .context("invalid file name")?
            .to_string_lossy()
            .into_owned();
        let mut target = trash.join(&name);
        for n in 2.. {
            if target.symlink_metadata().is_err() {
                break;
            }
            target = trash.join(format!("{n} {name}"));
        }
        std::fs::rename(file, target).context("unable to move the file to the trash")
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let script = "Add-Type -AssemblyName Microsoft.VisualBasic; \
            [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:CLAAKE_TRASH, 'OnlyErrorDialogs', 'SendToRecycleBin')";
        let status = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", script])
            .env("CLAAKE_TRASH", file)
            .creation_flags(0x0800_0000)
            .status()?;
        anyhow::ensure!(
            status.success(),
            "unable to move the file to the recycle bin"
        );
        Ok(())
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let status = std::process::Command::new("gio")
            .arg("trash")
            .arg(file)
            .status()?;
        anyhow::ensure!(status.success(), "unable to move the file to the trash");
        Ok(())
    }
}
