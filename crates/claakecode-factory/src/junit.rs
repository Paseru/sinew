use anyhow::Context;
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaseStatus {
    Pass,
    Failure { kind: String, text: String },
    Error { kind: String, text: String },
    Skipped,
}

#[derive(Debug, Clone)]
pub struct Case {
    pub name: String,
    pub status: CaseStatus,
}

#[derive(Debug, Clone, Default)]
pub struct Junit {
    pub cases: Vec<Case>,
}

fn attr(e: &BytesStart, key: &str) -> String {
    e.attributes()
        .flatten()
        .find(|a| a.key.as_ref() == key)
        .and_then(|a| a.normalized_value(quick_xml::XmlVersion::Implicit1_0).ok().map(|v| v.into_owned()))
        .unwrap_or_default()
}

fn case_name(e: &BytesStart) -> String {
    let class = attr(e, "classname");
    let name = attr(e, "name");
    if class.is_empty() { name } else { format!("{class}::{name}") }
}

/// `text` regroupe le message et le corps de l'élément : la vraie cause y est
/// (par exemple `AssertionError` sous `type="testCodeFailure"` de Node).
pub fn parse_junit(xml: &str) -> anyhow::Result<Junit> {
    let mut reader = Reader::from_str(xml);
    let mut cases: Vec<Case> = Vec::new();
    // (est une erreur, type, texte) de l'élément failure/error en cours.
    let mut open: Option<(bool, String, String)> = None;
    loop {
        let ev = reader.read_event().context("JUnit illisible")?;
        match ev {
            Event::Start(e) => match e.name().as_ref() {
                "testcase" => cases.push(Case { name: case_name(&e), status: CaseStatus::Pass }),
                "failure" | "error" => {
                    let is_err = e.name().as_ref() == "error";
                    let text = attr(&e, "message");
                    open = Some((is_err, attr(&e, "type"), text));
                }
                "skipped" => set_status(&mut cases, CaseStatus::Skipped),
                _ => {}
            },
            Event::Empty(e) => match e.name().as_ref() {
                "testcase" => cases.push(Case { name: case_name(&e), status: CaseStatus::Pass }),
                "failure" => set_status(
                    &mut cases,
                    CaseStatus::Failure { kind: attr(&e, "type"), text: attr(&e, "message") },
                ),
                "error" => set_status(
                    &mut cases,
                    CaseStatus::Error { kind: attr(&e, "type"), text: attr(&e, "message") },
                ),
                "skipped" => set_status(&mut cases, CaseStatus::Skipped),
                _ => {}
            },
            Event::Text(t) => {
                if let Some((_, _, text)) = open.as_mut() {
                    text.push('\n');
                    text.push_str(&t.xml10_content());
                }
            }
            Event::CData(t) => {
                if let Some((_, _, text)) = open.as_mut() {
                    text.push('\n');
                    text.push_str(&t.xml10_content());
                }
            }
            Event::End(e) if matches!(e.name().as_ref(), "failure" | "error") => {
                if let Some((is_err, kind, text)) = open.take() {
                    set_status(
                        &mut cases,
                        if is_err { CaseStatus::Error { kind, text } } else { CaseStatus::Failure { kind, text } },
                    );
                }
            }
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(Junit { cases })
}

fn set_status(cases: &mut [Case], status: CaseStatus) {
    if let Some(last) = cases.last_mut() {
        // Le premier statut non passant gagne.
        if last.status == CaseStatus::Pass {
            last.status = status;
        }
    }
}
