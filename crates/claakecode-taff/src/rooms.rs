//! Discussions between people, joined through a link. Messages are encrypted with the key of the link, which the
//! server never sees. Same format as the page for people without Claake (`remote/pages/public/seal.js`).
//!
//! `<root>/.discussions.json` keeps the links and what was read; the messages stay on the server.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use serde::{Deserialize, Serialize};

use crate::pages::decoded;
use crate::share::random;

const FILE: &str = ".discussions.json";
const AAD: &[u8] = b"claake-room-v1";
const MAX_NAME_CHARS: usize = 60;
/// The server refuses longer bodies.
const MAX_BODY_CHARS: usize = 48_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub id: String,
    pub name: String,
    pub key: String,
    /// Only on the computer that opened the discussion: lets it close it for everyone.
    pub owner_token: Option<String>,
    /// This person in the discussion.
    pub author: String,
    pub my_name: String,
    /// Number of the last message shown to the user.
    #[serde(default)]
    pub seen: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MessageKind {
    Text,
    /// Something Claaky answered, passed on by a person.
    Claaky,
    Joined,
}

/// What is encrypted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub author: String,
    pub name: String,
    pub kind: MessageKind,
    pub text: String,
    /// What the person says about Claaky's answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

impl Room {
    pub fn new(id: String, name: &str, owner_token: String, my_name: &str) -> Result<Room> {
        let mut key = [0u8; 32];
        random(&mut key)?;
        Room::with(
            id,
            name,
            URL_SAFE_NO_PAD.encode(key),
            Some(owner_token),
            my_name,
        )
    }

    fn with(
        id: String,
        name: &str,
        key: String,
        owner_token: Option<String>,
        my_name: &str,
    ) -> Result<Room> {
        Ok(Room {
            id,
            name: clean(name)?,
            key,
            owner_token,
            author: uuid::Uuid::new_v4().to_string(),
            my_name: clean(my_name)?,
            seen: 0,
        })
    }

    /// Reads an invitation, `https://…/s/<id>#<key>&<name>`. Error code: `link_invalid`.
    pub fn from_link(server: &str, link: &str, my_name: &str) -> Result<Room> {
        let parts = link
            .trim()
            .strip_prefix(server)
            .and_then(|rest| rest.strip_prefix("/s/"))
            .and_then(|rest| rest.split_once('#'));
        let Some((id, secret)) = parts else {
            bail!("link_invalid")
        };
        let (key, name) = secret.split_once('&').unwrap_or((secret, "Discussion"));
        let word = |text: &str, length: usize| {
            text.len() == length
                && text
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        if !word(id, 16) || !word(key, 43) {
            bail!("link_invalid");
        }
        Room::with(id.into(), &decoded(name), key.into(), None, my_name)
    }

    pub fn link(&self, server: &str) -> String {
        let name: String = self
            .name
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() {
                    char::from(b).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        format!("{server}/s/{}#{}&{name}", self.id, self.key)
    }

    /// Error code: `too_long`.
    pub fn seal(&self, kind: MessageKind, text: &str, note: Option<String>) -> Result<String> {
        let message = Message {
            author: self.author.clone(),
            name: self.my_name.clone(),
            kind,
            text: text.to_string(),
            note: note.filter(|note| !note.trim().is_empty()),
        };
        let mut nonce = [0u8; NONCE_LEN];
        random(&mut nonce)?;
        let body = seal(&message, &self.key, nonce)?;
        if body.len() > MAX_BODY_CHARS {
            bail!("too_long");
        }
        Ok(body)
    }

    /// `None` for a message that was not written with the key of this discussion.
    pub fn open(&self, body: &str) -> Option<Message> {
        let mut bytes = URL_SAFE_NO_PAD.decode(body).ok()?;
        if bytes.len() < NONCE_LEN {
            return None;
        }
        let mut sealed = bytes.split_off(NONCE_LEN);
        let nonce = Nonce::try_assume_unique_for_key(&bytes).ok()?;
        let plain = cipher(&self.key)
            .ok()?
            .open_in_place(nonce, Aad::from(AAD), &mut sealed)
            .ok()?;
        serde_json::from_slice(plain).ok()
    }
}

fn cipher(key: &str) -> Result<LessSafeKey> {
    let key = URL_SAFE_NO_PAD.decode(key).context("damaged key")?;
    let key = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| anyhow!("damaged key"))?;
    Ok(LessSafeKey::new(key))
}

fn seal(message: &Message, key: &str, nonce: [u8; NONCE_LEN]) -> Result<String> {
    let mut data = serde_json::to_vec(message)?;
    cipher(key)?
        .seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(AAD),
            &mut data,
        )
        .map_err(|_| anyhow!("unable to encrypt the message"))?;
    Ok(URL_SAFE_NO_PAD.encode([nonce.to_vec(), data].concat()))
}

fn clean(name: &str) -> Result<String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        bail!("name_missing");
    }
    Ok(name.chars().take(MAX_NAME_CHARS).collect())
}

pub fn load(root: &Path) -> Result<Vec<Room>> {
    match fs::read_to_string(root.join(FILE)) {
        Ok(text) => serde_json::from_str(&text).context("the list of discussions is damaged"),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(err).context("unable to read the discussions"),
    }
}

/// Adds a discussion, or replaces the one with the same id.
pub fn keep(root: &Path, room: Room) -> Result<()> {
    let mut rooms = load(root)?;
    match rooms.iter_mut().find(|known| known.id == room.id) {
        Some(known) => *known = room,
        None => rooms.insert(0, room),
    }
    save(root, &rooms)
}

pub fn forget(root: &Path, id: &str) -> Result<()> {
    let mut rooms = load(root)?;
    rooms.retain(|room| room.id != id);
    save(root, &rooms)
}

fn save(root: &Path, rooms: &[Room]) -> Result<()> {
    fs::create_dir_all(root).context("unable to save the discussions")?;
    let tmp = root.join(format!("{FILE}.tmp"));
    fs::write(&tmp, serde_json::to_vec_pretty(rooms)?).context("unable to save the discussions")?;
    fs::rename(&tmp, root.join(FILE)).context("unable to save the discussions")
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVER: &str = "https://x.dev";
    const ID: &str = "abcdefghijklmnop";

    #[test]
    fn the_format_is_the_one_of_the_page() {
        let key = URL_SAFE_NO_PAD.encode([1u8; 32]);
        let message = Message {
            author: "a".into(),
            name: "Zoé".into(),
            kind: MessageKind::Text,
            text: "Ça va ?".into(),
            note: None,
        };
        assert_eq!(seal(&message, &key, [2; NONCE_LEN]).unwrap(), "AgICAgICAgICAgICfPSoPD4_ro_x9p6pfovg3MPYtM3Rk9ceHi7C11qQHRETXSQVGQrbm2UCcJ36XyhZkFcdUMZ6q0frfJHPRixIcrKB460yFXugcOAvQw");
    }

    #[test]
    fn an_invitation_opens_the_same_discussion() {
        let room = Room::new(
            ID.into(),
            "Sortie de  juin & été",
            "token".into(),
            "William",
        )
        .unwrap();
        let link = room.link(SERVER);
        let joined = Room::from_link(SERVER, &format!(" {link}\n"), "Julie").unwrap();
        assert_eq!(
            (joined.name.as_str(), joined.owner_token.as_deref()),
            ("Sortie de juin & été", None)
        );
        assert_ne!(joined.author, room.author);

        let body = joined
            .seal(
                MessageKind::Claaky,
                "Voilà",
                Some("Qu'en penses-tu ?".into()),
            )
            .unwrap();
        let read = room.open(&body).unwrap();
        assert_eq!(
            (read.name.as_str(), read.kind, read.text.as_str()),
            ("Julie", MessageKind::Claaky, "Voilà")
        );
        let stranger = Room::new(ID.into(), "x", String::new(), "y").unwrap();
        assert!(
            stranger.open(&body).is_none()
                && room.open("AAAA").is_none()
                && room.open("é").is_none()
        );
        assert_eq!(
            room.seal(MessageKind::Text, &"x".repeat(40_000), None)
                .unwrap_err()
                .to_string(),
            "too_long"
        );
    }

    #[test]
    fn a_damaged_or_foreign_link_is_refused() {
        let good = Room::new(ID.into(), "x", String::new(), "y")
            .unwrap()
            .link(SERVER);
        let short = good.replace(ID, "abc");
        for link in [
            "",
            "https://x.dev/s/abc",
            &good[..60],
            &short,
            &good.replace("x.dev", "y.dev"),
            &good.replace("/s/", "/"),
        ] {
            assert_eq!(
                Room::from_link(SERVER, link, "Julie")
                    .unwrap_err()
                    .to_string(),
                "link_invalid",
                "{link}"
            );
        }
        assert_eq!(
            Room::from_link(SERVER, &good, "  ")
                .unwrap_err()
                .to_string(),
            "name_missing"
        );
    }

    #[test]
    fn discussions_are_kept_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut room = Room::new(ID.into(), "x", String::new(), "y").unwrap();
        keep(dir.path(), room.clone()).unwrap();
        room.seen = 4;
        keep(dir.path(), room.clone()).unwrap();
        assert_eq!(load(dir.path()).unwrap(), [room]);
        forget(dir.path(), ID).unwrap();
        assert!(load(dir.path()).unwrap().is_empty());
    }
}
