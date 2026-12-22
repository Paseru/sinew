//! Pages: a quiz, a schedule, an invitation. Claaky writes one `.html` file in `Creations/`; the app shows
//! it in a frame that can run its scripts but reach nothing: no network, no file, no storage.

use std::fs;
use std::path::Path;

use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine as _};

use crate::documents::{self, Kind};

pub const PROMPT: &str = "\
Pages. When the user wants something to show, click on or send around (a quiz, an exercise, a schedule, an \
invitation, a small calculator, a presentation), make a page: one `.html` file in `Creations/`, complete on its own, \
with its styles and scripts inside, readable on a phone, in the user's language. A page runs isolated: no network, \
no outside font, script or link, no storage, and it cannot send answers to anyone, so results stay on the page. \
For a picture of the project, use a path relative to the page (`../Documents/photo.jpg`). To change a page, edit the \
same file. Say \"page\", never HTML. The user sees it in the app and shares it with the button \"Partager\" \
(\"Share\" in English); you cannot share it yourself.";

/// Sent with every page, in the app and behind a shared link.
pub const CONTENT_POLICY: &str = "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; \
script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; \
form-action 'none'; base-uri 'none'";

const MAX_PAGE_BYTES: u64 = 2_000_000;
const MAX_PICTURE_BYTES: u64 = 3_000_000;

/// The page at `file`, complete on its own: the pictures of the project it names are put inside.
pub fn read(root: &Path, file: &Path) -> Result<String> {
    let (space, page) = file
        .ancestors()
        .skip(1)
        .find_map(|dir| Some((dir, documents::locate(root, dir, file.to_str()?).ok()?)))
        .context("this is not in a project")?;
    if documents::kind_of(&page.to_string_lossy()) != Kind::Page {
        bail!("this is not a page");
    }
    if fs::metadata(&page)?.len() > MAX_PAGE_BYTES {
        bail!("this page is too big");
    }
    let bytes = fs::read(&page).context("unable to read the page")?;
    let dir = page.parent().unwrap_or(space);
    Ok(with_pictures(&String::from_utf8_lossy(&bytes), |name| {
        let picture = documents::locate(root, space, dir.join(decoded(name)).to_str()?).ok()?;
        let kind = picture_type(&picture)?;
        if fs::metadata(&picture).ok()?.len() > MAX_PICTURE_BYTES {
            return None;
        }
        Some(format!(
            "data:{kind};base64,{}",
            STANDARD.encode(fs::read(&picture).ok()?)
        ))
    }))
}

fn picture_type(file: &Path) -> Option<&'static str> {
    Some(match file.extension()?.to_str()?.to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

/// Replaces what `src="…"` and `url(…)` name when `picture` knows it.
fn with_pictures(html: &str, picture: impl Fn(&str) -> Option<String>) -> String {
    const MARKS: [(&str, char); 3] = [("src=\"", '"'), ("src='", '\''), ("url(", ')')];
    let mut places: Vec<_> = MARKS
        .iter()
        .flat_map(|(mark, end)| {
            html.match_indices(mark)
                .map(move |(at, _)| (at + mark.len(), *end))
        })
        .collect();
    places.sort_unstable();
    let mut out = String::with_capacity(html.len());
    let mut done = 0;
    for (start, end) in places {
        let Some(length) = html[start..].find(end).filter(|_| start >= done) else {
            continue;
        };
        let name = html[start..start + length].trim_matches(['"', '\'', ' ']);
        if name.is_empty() || name.contains(':') || name.starts_with(['/', '#']) {
            continue;
        }
        if let Some(data) = picture(name) {
            out.push_str(&html[done..start]);
            out.push_str(&data);
            done = start + length;
        }
    }
    out.push_str(&html[done..]);
    out
}

/// `%20` → space, as in a web address.
pub fn decoded(address: &str) -> String {
    let mut bytes = Vec::with_capacity(address.len());
    let mut rest = address.as_bytes();
    while let Some((&first, after)) = rest.split_first() {
        let code = (first == b'%')
            .then(|| std::str::from_utf8(after.get(..2)?).ok())
            .flatten()
            .and_then(|digits| u8::from_str_radix(digits, 16).ok());
        bytes.push(code.unwrap_or(first));
        rest = if code.is_some() { &after[2..] } else { after };
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spaces;

    #[test]
    fn a_page_carries_the_pictures_of_its_project_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let class = spaces::create(root, "Classe", "", 1).unwrap().path;
        let other = spaces::create(root, "Autre", "", 2).unwrap().path;
        fs::write(class.join("Documents/ma photo.png"), "abc").unwrap();
        fs::write(other.join("Documents/secret.png"), "secret").unwrap();
        let page = class.join("Creations/Quiz.html");
        let body = r#"<img src="../Documents/ma%20photo.png"><img src='../../Autre/Documents/secret.png'>
<i style="background:url('../Documents/ma photo.png')"></i><img src="https://x.fr/a.png"><script>const src="a";</script>"#;
        fs::write(&page, body).unwrap();

        let shown = read(root, &page).unwrap();
        assert_eq!(shown.matches("data:image/png;base64,YWJj").count(), 2);
        assert!(shown.contains("src='../../Autre/Documents/secret.png'"));
        assert!(shown.contains("https://x.fr/a.png") && shown.contains("const src=\"a\""));
    }

    #[test]
    fn only_pages_of_a_project_are_shown() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let class = spaces::create(root, "Classe", "", 1).unwrap().path;
        fs::write(class.join("Creations/Note.txt"), "x").unwrap();
        fs::write(class.join("caché.html"), "x").unwrap();
        fs::write(root.join("dehors.html"), "x").unwrap();
        for file in [
            "Projets/Classe/Creations/Note.txt",
            "Projets/Classe/caché.html",
            "dehors.html",
            "absent.html",
        ] {
            assert!(read(root, &root.join(file)).is_err(), "{file}");
        }
    }
}
