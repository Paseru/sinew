//! Agent tools `search_papers` and `read_paper`, offered in research spaces only. They use public services that need
//! no key: arXiv and Semantic Scholar. The rules are in `claakecode_taff::research`.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, ensure, Result};
use claakecode_core::ToolDescriptor;
use claakecode_taff::office::pdf_texts;
use claakecode_taff::research::{
    arxiv_id, arxiv_query, keep_source, merge, parse_arxiv, parse_semantic_scholar, render_papers, render_text,
    sections, sources, Paper, Section, Source,
};
use claakecode_taff::spaces::{self, Kind};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::tool_names;
use crate::tool_run::ToolRunResult;
use crate::web::{html_to_markdown, parse_http_url, web_client};

const ARXIV_API: &str = "https://export.arxiv.org/api/query";
const SCHOLAR_API: &str = "https://api.semanticscholar.org/graph/v1/paper/search";
const MAX_DOWNLOAD_BYTES: usize = 30_000_000;
const TEXTS_KEPT: usize = 12;

/// Texts opened lately: reading other sections does not download them again.
static OPENED: Mutex<Vec<Arc<Opened>>> = Mutex::new(Vec::new());

struct Opened {
    asked: String,
    id: String,
    title: String,
    url: String,
    sections: Vec<Section>,
}

#[derive(Deserialize)]
struct SearchInput {
    query: String,
    since: Option<String>,
    #[serde(default)]
    newest: bool,
    limit: Option<usize>,
}

#[derive(Deserialize)]
struct ReadInput {
    source: String,
    #[serde(default)]
    sections: Vec<usize>,
}

pub fn is_research_space(workspace: &Path) -> bool {
    crate::sensitive::real_home()
        .and_then(|home| spaces::kind_of(&spaces::root_in(&home), workspace))
        == Some(Kind::Research)
}

pub fn is_research_tool(name: &str) -> bool {
    matches!(name, tool_names::SEARCH_PAPERS | tool_names::READ_PAPER)
}

pub fn descriptors() -> Vec<ToolDescriptor> {
    vec![
        ToolDescriptor {
            name: tool_names::SEARCH_PAPERS.into(),
            description: "Search research papers in arXiv and Semantic Scholar. Returns titles, authors, dates, citation \
counts and the beginning of the abstracts. Use a few precise English words; run several searches with other words \
rather than one long query."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Key words. Put an exact phrase between double quotes." },
                    "since": { "type": "string", "description": "Only papers from this day on, YYYY-MM-DD." },
                    "newest": { "type": "boolean", "description": "Newest first instead of most relevant. Default false." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 25, "description": "Default 10." }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        ToolDescriptor {
            name: tool_names::READ_PAPER.into(),
            description: "Open a paper or a web page. The first call gives the abstract and the numbered sections (pages \
for a PDF); call again with `sections` to read the ones you need. The source is kept in the Sources tab."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "source": { "type": "string", "description": "arXiv id (2310.08560), DOI, or address of a page or a PDF." },
                    "sections": { "type": "array", "items": { "type": "integer", "minimum": 1 }, "description": "Numbers of the sections to read." }
                },
                "required": ["source"],
                "additionalProperties": false
            }),
        },
    ]
}

pub async fn run(workspace: &Path, name: &str, input: Value) -> ToolRunResult {
    let done = match name {
        tool_names::SEARCH_PAPERS => search(workspace, input).await,
        _ => read(workspace, input).await,
    };
    match done {
        Ok(text) => ToolRunResult::ok(text, Vec::new()),
        Err(err) => ToolRunResult::err(format!("{err:#}"), Vec::new()),
    }
}

async fn search(workspace: &Path, input: Value) -> Result<String> {
    let input: SearchInput = serde_json::from_value(input)?;
    ensure!(!input.query.trim().is_empty(), "`query` is empty");
    let limit = input.limit.unwrap_or(10).clamp(1, 25);
    let http = web_client();
    let (arxiv, scholar) = tokio::join!(
        search_arxiv(&http, &input, limit),
        search_scholar(&http, &input, limit)
    );
    let mut lists = Vec::new();
    let mut silent = Vec::new();
    for (service, found) in [("arXiv", arxiv), ("Semantic Scholar", scholar)] {
        match found {
            Ok(papers) => lists.push(papers),
            Err(err) => silent.push(format!("{service} did not answer ({err:#}).")),
        }
    }
    if lists.is_empty() {
        bail!("{}", silent.join(" "));
    }
    let mut papers = merge(lists);
    if input.newest {
        papers.sort_by(|a, b| b.date.cmp(&a.date));
    }
    papers.truncate(limit);
    let read: HashSet<String> = sources(workspace)?.into_iter().map(|source| source.id).collect();
    let list = if papers.is_empty() {
        "No paper found. Try fewer or other words.".to_string()
    } else {
        render_papers(&papers, &read)
    };
    silent.insert(0, "These are only abstracts: open what you rely on with read_paper.".into());
    Ok(format!("{list}\n\n{}", silent.join(" ")))
}

async fn search_arxiv(http: &reqwest::Client, input: &SearchInput, limit: usize) -> Result<Vec<Paper>> {
    let order = if input.newest { "submittedDate" } else { "relevance" };
    let request = http.get(ARXIV_API).query(&[
        ("search_query", arxiv_query(&input.query, input.since.as_deref()).as_str()),
        ("max_results", limit.to_string().as_str()),
        ("sortBy", order),
    ]);
    parse_arxiv(&request.send().await?.error_for_status()?.text().await?)
}

async fn search_scholar(http: &reqwest::Client, input: &SearchInput, limit: usize) -> Result<Vec<Paper>> {
    let fields = "title,abstract,publicationDate,year,venue,citationCount,externalIds,url,authors";
    let mut request = http.get(SCHOLAR_API).query(&[
        ("query", input.query.replace('"', "").as_str()),
        ("limit", limit.to_string().as_str()),
        ("fields", fields),
    ]);
    if let Some(since) = &input.since {
        request = request.query(&[("publicationDateOrYear", format!("{since}:"))]);
    }
    let answer: Value = request.send().await?.error_for_status()?.json().await?;
    Ok(parse_semantic_scholar(&answer))
}

async fn read(workspace: &Path, input: Value) -> Result<String> {
    let input: ReadInput = serde_json::from_value(input)?;
    let asked = input.source.trim().to_string();
    let known = OPENED.lock().unwrap().iter().find(|text| text.asked == asked).cloned();
    let text = match known {
        Some(text) => text,
        None => {
            let text = Arc::new(open(&asked).await?);
            let mut opened = OPENED.lock().unwrap();
            opened.truncate(TEXTS_KEPT - 1);
            opened.insert(0, text.clone());
            text
        }
    };
    let read_ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
    keep_source(
        workspace,
        Source { id: text.id.clone(), title: text.title.clone(), url: text.url.clone(), read_ms },
    )?;
    Ok(render_text(&text.title, &text.sections, &input.sections))
}

async fn open(asked: &str) -> Result<Opened> {
    let http = web_client();
    let Some(id) = arxiv_id(asked) else {
        let address = match asked.strip_prefix("doi:").unwrap_or(asked) {
            doi if doi.starts_with("10.") => format!("https://doi.org/{doi}"),
            address => address.to_string(),
        };
        let url = parse_http_url(&address)?.to_string();
        let (title, sections) = download(&http, &url).await?;
        let title = title.unwrap_or_else(|| url.clone());
        return Ok(Opened { asked: asked.into(), id: url.clone(), title, url, sections });
    };
    let page = download(&http, &format!("https://arxiv.org/html/{id}")).await;
    // Older papers only exist as PDF: no page, or a page that only points to the PDF.
    let (_, sections) = match page {
        Ok(page) if page.1.iter().map(|section| section.text.len()).sum::<usize>() > 3_000 => page,
        _ => download(&http, &format!("https://arxiv.org/pdf/{id}")).await?,
    };
    let about = http.get(ARXIV_API).query(&[("id_list", id.as_str())]).send().await?.text().await?;
    let title = parse_arxiv(&about)?.into_iter().next().map(|paper| paper.title);
    Ok(Opened {
        asked: asked.into(),
        id: format!("arXiv:{id}"),
        title: title.unwrap_or_else(|| format!("arXiv:{id}")),
        url: format!("https://arxiv.org/abs/{id}"),
        sections,
    })
}

/// Title, if the page has one, and sections of what is at `url`.
async fn download(http: &reqwest::Client, url: &str) -> Result<(Option<String>, Vec<Section>)> {
    let response = http.get(url).send().await?.error_for_status()?;
    let address = response.url().to_string();
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        bytes.extend_from_slice(&chunk?);
        ensure!(bytes.len() <= MAX_DOWNLOAD_BYTES, "this file is too big");
    }
    if bytes.starts_with(b"%PDF") {
        let pages = tokio::task::spawn_blocking(move || pdf_texts("This PDF", &bytes)).await??;
        let first = pages.iter().flat_map(|page| page.lines()).map(str::trim).find(|line| line.len() > 8);
        let title = first.map(|line| line.chars().take(150).collect());
        let pages = pages
            .into_iter()
            .enumerate()
            .map(|(index, text)| Section { title: format!("Page {}", index + 1), text });
        return Ok((title, pages.collect()));
    }
    let html = String::from_utf8_lossy(&bytes);
    let found = sections(&html_to_markdown(&html, &address));
    ensure!(!found.is_empty(), "this page has no readable text");
    let title = html
        .split_once("<title")
        .and_then(|(_, rest)| rest.split_once('>'))
        .and_then(|(_, rest)| rest.split_once("</title>"))
        .map(|(title, _)| html_to_markdown(title, &address).trim().to_string())
        .filter(|title| !title.is_empty());
    Ok((title, found))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reaches arXiv and Semantic Scholar: run by hand with `--ignored`.
    #[tokio::test]
    #[ignore]
    async fn papers_are_found_then_read_by_sections() {
        let topic = std::env::temp_dir().join(format!("claake-research-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&topic).unwrap();
        let run = |name: &'static str, input: Value| {
            let topic = topic.clone();
            async move {
                let answer = run(&topic, name, input).await;
                println!("--- {name}\n{}\n", answer.content.chars().take(2_500).collect::<String>());
                answer.content
            }
        };
        let found = run("search_papers", json!({ "query": "\"context compression\" LLM agents", "since": "2026-01-01", "limit": 4 })).await;
        assert!(found.contains("4. ") && found.contains("2026-"));
        let html = run("read_paper", json!({ "source": "https://arxiv.org/abs/2310.08560" })).await;
        assert!(html.contains("MemGPT") && html.contains("Sections:"));
        assert!(run("read_paper", json!({ "source": "https://arxiv.org/abs/2310.08560", "sections": [3] })).await.contains("## 3. "));
        assert!(run("read_paper", json!({ "source": "1706.03762" })).await.contains("Attention Is All You Need"));
        assert!(run("read_paper", json!({ "source": "https://arxiv.org/pdf/1412.6980" })).await.contains("Page 9"));
        assert!(run("read_paper", json!({ "source": "https://www.rust-lang.org/" })).await.contains("Rust"));
        assert_eq!(sources(&topic).unwrap().len(), 4);
        std::fs::remove_dir_all(&topic).unwrap();
    }
}
