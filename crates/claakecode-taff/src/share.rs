//! Links to a creation. The file is encrypted here and its key stays in the link, after `#`: a browser never
//! sends that part, so the server only keeps bytes it cannot read. The viewer (`remote/pages/public/viewer.js`)
//! does the reverse of `seal`.
//!
//! The links made on this computer are in `<root>/.partages.json`, by path under `<root>`.

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};

use crate::documents::{self, Kind};
use crate::{pages, spaces};

const FILE: &str = ".partages.json";
const AAD: &[u8] = b"claake-page-v1";
/// Same limit on the server.
const MAX_BYTES: usize = 8_000_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    /// Id of the file on the server.
    pub id: String,
    /// Proves to the server that this computer made the link.
    pub edit_token: String,
    key: String,
    /// Modification time of the file when it was last sent.
    sent_ms: u64,
}

impl Share {
    pub fn link(&self, server: &str) -> String {
        format!("{server}/{}#{}", self.id, self.key)
    }
}

/// A file ready to be sent, with the link it updates if there is one.
pub struct Sealed {
    pub bytes: Vec<u8>,
    pub current: Option<Share>,
    entry: String,
    key: String,
    modified_ms: u64,
}

type Registry = BTreeMap<String, Share>;

fn load(root: &Path) -> Result<Registry> {
    match fs::read_to_string(root.join(FILE)) {
        Ok(text) => serde_json::from_str(&text).context("the list of links is damaged"),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(Registry::new()),
        Err(err) => Err(err).context("unable to read the list of links"),
    }
}

fn save(root: &Path, registry: &Registry) -> Result<()> {
    let tmp = root.join(format!("{FILE}.tmp"));
    fs::write(&tmp, serde_json::to_vec_pretty(registry)?).context("unable to save the links")?;
    fs::rename(&tmp, root.join(FILE)).context("unable to save the links")
}

/// Name of `file` in the registry.
fn entry_of(root: &Path, file: &Path) -> Result<String> {
    let inside = file
        .strip_prefix(spaces::real_path(root))
        .context("this is not in a project")?;
    let parts: Vec<_> = inside
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect();
    Ok(parts.join("/"))
}

/// Encrypts a creation for its link. A file shared before keeps its key, so its link stays the same.
/// Error code: `too_big`.
pub fn prepare(root: &Path, space: &Path, path: &str) -> Result<Sealed> {
    let file = documents::locate(root, space, path)?;
    let name = file.file_name().unwrap_or_default().to_string_lossy();
    let content = if documents::kind_of(&name) == Kind::Page {
        pages::read(root, &file)?.into_bytes()
    } else {
        if fs::metadata(&file)?.len() > MAX_BYTES as u64 {
            bail!("too_big");
        }
        fs::read(&file).context("unable to read the file")?
    };
    let entry = entry_of(root, &file)?;
    let current = load(root)?.remove(&entry);
    let mut fresh = [0u8; 32];
    random(&mut fresh)?;
    let key = match &current {
        Some(share) => share.key.clone(),
        None => URL_SAFE_NO_PAD.encode(fresh),
    };
    let mut nonce = [0u8; NONCE_LEN];
    random(&mut nonce)?;
    let bytes = seal(&name, &content, &key, nonce)?;
    if bytes.len() > MAX_BYTES {
        bail!("too_big");
    }
    Ok(Sealed {
        bytes,
        current,
        entry,
        key,
        modified_ms: documents::modified_ms(&file)?,
    })
}

/// Remembers a link once the server has the file.
pub fn sent(root: &Path, sealed: Sealed, id: String, edit_token: String) -> Result<Share> {
    let share = Share {
        id,
        edit_token,
        key: sealed.key,
        sent_ms: sealed.modified_ms,
    };
    let mut registry = load(root)?;
    registry.insert(sealed.entry, share.clone());
    save(root, &registry)?;
    Ok(share)
}

/// The link of a file, and whether the file has not changed since it was sent.
pub fn link_of(root: &Path, space: &Path, path: &str) -> Result<Option<(Share, bool)>> {
    let file = documents::locate(root, space, path)?;
    let share = load(root)?.remove(&entry_of(root, &file)?);
    let modified_ms = documents::modified_ms(&file)?;
    Ok(share.map(|share| {
        let up_to_date = share.sent_ms == modified_ms;
        (share, up_to_date)
    }))
}

/// Every link made on this computer, with the name of its file.
pub fn all(root: &Path) -> Result<Vec<(String, Share)>> {
    Ok(load(root)?
        .into_iter()
        .map(|(entry, share)| {
            let name = entry.rsplit('/').next().unwrap_or(&entry).to_string();
            (name, share)
        })
        .collect())
}

pub fn forget(root: &Path, id: &str) -> Result<()> {
    let mut registry = load(root)?;
    registry.retain(|_, share| share.id != id);
    save(root, &registry)
}

/// The link follows a file that gets a new name.
pub fn renamed(root: &Path, from: &Path, to: &Path) -> Result<()> {
    let mut registry = load(root)?;
    if let Some(share) = registry.remove(&entry_of(root, from)?) {
        registry.insert(entry_of(root, to)?, share);
        save(root, &registry)?;
    }
    Ok(())
}

pub(crate) fn random(bytes: &mut [u8]) -> Result<()> {
    SystemRandom::new()
        .fill(bytes)
        .map_err(|_| anyhow!("no random numbers"))
}

/// nonce, then encrypted: length of the name (4 bytes, big endian), name, content.
fn seal(name: &str, content: &[u8], key: &str, nonce: [u8; NONCE_LEN]) -> Result<Vec<u8>> {
    let key = URL_SAFE_NO_PAD.decode(key).context("damaged key")?;
    let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| anyhow!("damaged key"))?;
    let mut data = u32::try_from(name.len())?.to_be_bytes().to_vec();
    data.extend(name.as_bytes());
    data.extend(content);
    LessSafeKey::new(key)
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut data,
        )
        .map_err(|_| anyhow!("unable to encrypt the file"))?;
    Ok([nonce.to_vec(), data].concat())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `remote/test/pages.test.mjs` opens the same bytes: both sides must agree on the format.
    #[test]
    fn the_format_is_the_one_the_viewer_opens() {
        let key = URL_SAFE_NO_PAD.encode([1u8; 32]);
        let bytes = seal("Quiz été.html", b"<p>ok</p>", &key, [2; NONCE_LEN]).unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(bytes),
            "AgICAgICAgICAgICB9bJRhsiqIfzDxW8nw7s2tbYvdObj-Ia4aiQxRBEyH6qsBwSyoOhfuWRL3Y"
        );
    }

    #[test]
    fn a_link_stays_the_same_when_the_file_changes_or_gets_a_new_name() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let space = spaces::create(root, "Classe", "", 1).unwrap().path;
        fs::write(space.join("Creations/Quiz.html"), "<p>1</p>").unwrap();
        let share = |path: &str| {
            let sealed = prepare(root, &space, path).unwrap();
            let id = sealed
                .current
                .as_ref()
                .map_or("abc".into(), |share| share.id.clone());
            sent(root, sealed, id, "token".into()).unwrap()
        };
        let state = |path: &str| link_of(root, &space, path).unwrap();
        assert!(state("Creations/Quiz.html").is_none());

        let first = share("Creations/Quiz.html").link("https://x");
        assert!(
            first.starts_with("https://x/abc#")
                && !fs::read_to_string(root.join(FILE))
                    .unwrap()
                    .contains("https")
        );
        assert!(state("Creations/Quiz.html").unwrap().1);

        let file = fs::File::options()
            .write(true)
            .open(space.join("Creations/Quiz.html"))
            .unwrap();
        file.set_modified(std::time::UNIX_EPOCH).unwrap();
        assert!(!state("Creations/Quiz.html").unwrap().1);

        documents::rename(root, &space, "Creations/Quiz.html", "Jeu").unwrap();
        assert_eq!(share("Creations/Jeu.html").link("https://x"), first);
        assert_eq!(all(root).unwrap()[0].0, "Jeu.html");
        forget(root, "abc").unwrap();
        assert!(state("Creations/Jeu.html").is_none());
    }

    #[test]
    fn a_file_too_big_for_the_server_is_refused_before_it_is_sent() {
        let dir = tempfile::tempdir().unwrap();
        let space = spaces::create(dir.path(), "Classe", "", 1).unwrap().path;
        fs::File::create(space.join("Creations/Film.mp4"))
            .unwrap()
            .set_len(MAX_BYTES as u64 + 1)
            .unwrap();
        let refused = prepare(dir.path(), &space, "Creations/Film.mp4")
            .err()
            .unwrap();
        assert_eq!(refused.to_string(), "too_big");
    }
}
