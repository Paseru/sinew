//! Shows pages in an isolated frame (`claake-page:`), and shares creations through an encrypted link.

use super::root;
use crate::*;
use claakecode_taff::share::{self, Share};
use claakecode_taff::pages;
use tauri::http::{header, Request, Response, StatusCode};

pub(crate) const SCHEME: &str = "claake-page";

/// The page behind `claake-page://localhost/<encoded absolute path>`, or 404.
pub(crate) fn serve(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = pages::decoded(request.uri().path().trim_start_matches('/'));
    let page = root()
        .map_err(anyhow::Error::msg)
        .and_then(|root| pages::read(&root, Path::new(&path)));
    let (status, body) = match page {
        Ok(html) => (StatusCode::OK, html.into_bytes()),
        Err(err) => {
            tracing::warn!("unable to show a page: {err:#}");
            (StatusCode::NOT_FOUND, Vec::new())
        }
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, pages::CONTENT_POLICY)
        .header(header::CACHE_CONTROL, "no-store")
        .body(body)
        .unwrap_or_default()
}

/// Address of the sharing server. The variable is for local tests.
pub(super) fn server() -> String {
    std::env::var("CLAAKE_PAGES_URL")
        .unwrap_or_else(|_| "https://claake-pages.claakecode.workers.dev".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Link {
    id: String,
    url: String,
    /// False when the file changed after it was sent.
    up_to_date: bool,
}

#[derive(Serialize)]
pub(crate) struct OtherLink {
    id: String,
    name: String,
}

#[derive(Serialize)]
pub(crate) struct Links {
    current: Option<Link>,
    others: Vec<OtherLink>,
}

fn link(share: &Share, up_to_date: bool) -> Link {
    Link {
        id: share.id.clone(),
        url: share.link(&server()),
        up_to_date,
    }
}

/// The link of a creation, and the other links made on this computer.
#[tauri::command]
pub(crate) async fn taff_links(space: String, path: String) -> std::result::Result<Links, String> {
    let root = root()?;
    let current = share::link_of(&root, Path::new(&space), &path).map_err(error_to_string)?;
    let others = share::all(&root)
        .map_err(error_to_string)?
        .into_iter()
        .filter(|(_, share)| !current.as_ref().is_some_and(|(own, _)| own.id == share.id))
        .map(|(name, share)| OtherLink { id: share.id, name })
        .collect();
    Ok(Links {
        current: current.map(|(share, up_to_date)| link(&share, up_to_date)),
        others,
    })
}

/// Creates the link of a creation, or sends its latest version behind the same link.
#[tauri::command]
pub(crate) async fn taff_share(space: String, path: String) -> std::result::Result<Link, String> {
    let root = root()?;
    let mut sealed = share::prepare(&root, Path::new(&space), &path).map_err(error_to_string)?;
    let body = std::mem::take(&mut sealed.bytes);
    if let Some(current) = sealed.current.clone() {
        let answer = call(reqwest::Method::PUT, Some(&current), body.clone()).await?;
        if answer.status().is_success() {
            let share = share::sent(&root, sealed, current.id, current.edit_token);
            return share.map(|share| link(&share, true)).map_err(error_to_string);
        }
        // The server forgot this file (it keeps them one year): a new link is made below.
        if answer.status() != reqwest::StatusCode::NOT_FOUND {
            return Err(refusal(answer.status()));
        }
    }
    let answer = call(reqwest::Method::POST, None, body).await?;
    if !answer.status().is_success() {
        return Err(refusal(answer.status()));
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Created {
        id: String,
        edit_token: String,
    }
    let created: Created = answer.json().await.map_err(|_| "failed".to_string())?;
    share::sent(&root, sealed, created.id, created.edit_token)
        .map(|share| link(&share, true))
        .map_err(error_to_string)
}

#[tauri::command]
pub(crate) async fn taff_unshare(id: String) -> std::result::Result<(), String> {
    let root = root()?;
    let links = share::all(&root).map_err(error_to_string)?;
    let Some((_, share)) = links.into_iter().find(|(_, share)| share.id == id) else {
        return Ok(());
    };
    let status = call(reqwest::Method::DELETE, Some(&share), Vec::new())
        .await?
        .status();
    if !status.is_success() && status != reqwest::StatusCode::NOT_FOUND {
        return Err(refusal(status));
    }
    share::forget(&root, &id).map_err(error_to_string)
}

/// Stops the link of a file that is about to be deleted.
pub(super) async fn stop_link_of(space: &str, path: &str) -> std::result::Result<(), String> {
    let found = share::link_of(&root()?, Path::new(space), path).map_err(error_to_string)?;
    match found {
        Some((share, _)) => taff_unshare(share.id).await,
        None => Ok(()),
    }
}

async fn call(
    method: reqwest::Method,
    share: Option<&Share>,
    body: Vec<u8>,
) -> std::result::Result<reqwest::Response, String> {
    let mut url = format!("{}/v1/files", server());
    if let Some(share) = share {
        url = format!("{url}/{}", share.id);
    }
    let mut request = reqwest::Client::new().request(method, url).body(body);
    if let Some(share) = share {
        request = request.bearer_auth(&share.edit_token);
    }
    request.send().await.map_err(|err| {
        tracing::warn!("sharing server: {err}");
        "offline".to_string()
    })
}

/// Codes the screen turns into sentences.
pub(super) fn refusal(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        413 => "too_big",
        429 => "too_many",
        _ => "failed",
    }
    .into()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against a real server, with an empty home folder:
    /// `cd remote && npx wrangler dev -c pages/wrangler.toml --port 8799`, then
    /// `HOME=$(mktemp -d) CLAAKE_PAGES_URL=http://127.0.0.1:8799 cargo test -p claakecode --lib taff::pages -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn a_creation_is_shared_updated_and_stopped() {
        let root = root().unwrap();
        assert!(std::env::var("CLAAKE_PAGES_URL").is_ok() && !root.exists());
        let project = claakecode_taff::spaces::create(&root, "Classe", "", 1).unwrap();
        let page = project.path.join("Creations/Quiz.html");
        std::fs::write(&page, "<p>1</p>").unwrap();
        let space = project.path.to_string_lossy().into_owned();
        let path = || (space.clone(), "Creations/Quiz.html".to_string());
        let stored = |id: String| async move {
            reqwest::get(format!("{}/v1/files/{id}", server())).await.unwrap().status().as_u16()
        };

        let first = taff_share(path().0, path().1).await.unwrap();
        assert_eq!(stored(first.id.clone()).await, 200);
        let second = taff_share(path().0, path().1).await.unwrap();
        assert_eq!(first.url, second.url);
        assert!(taff_links(path().0, path().1).await.unwrap().current.unwrap().up_to_date);

        stop_link_of(&path().0, &path().1).await.unwrap();
        assert_eq!(stored(first.id.clone()).await, 404);
        assert!(taff_links(path().0, path().1).await.unwrap().current.is_none());
        let third = taff_share(path().0, path().1).await.unwrap();
        assert_ne!(first.url, third.url);
        taff_unshare(third.id).await.unwrap();
    }

    #[test]
    fn a_page_is_served_isolated_and_other_files_are_not() {
        let ask = |path: &str| {
            let request = Request::builder().uri(format!("claake-page://localhost/{path}"));
            serve(&request.body(Vec::new()).unwrap())
        };
        let refused = ask("%2Fetc%2Fpasswd?v=1");
        assert_eq!(refused.status(), StatusCode::NOT_FOUND);
        assert!(refused.body().is_empty());
        assert_eq!(refused.headers()[header::CONTENT_SECURITY_POLICY], pages::CONTENT_POLICY);
    }
}
