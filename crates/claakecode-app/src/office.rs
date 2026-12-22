//! Agent tools `read_document` and `create_document`, offered in Taff spaces only.
//! The work is done by `claakecode_taff::office`; this file only describes and calls it.

use std::path::Path;

use claakecode_core::ToolDescriptor;
use claakecode_taff::office::{create_document, read_document, CreateRequest, ReadRequest};
use serde_json::{json, Value};

use crate::{
    tool_names,
    tool_run::{diff_snapshots, snapshot_workspace_paths, ToolRunResult},
};

pub fn descriptors() -> Vec<ToolDescriptor> {
    vec![read_descriptor(), create_descriptor()]
}

fn read_descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: tool_names::READ_DOCUMENT.into(),
        description: "Read a Word (.docx), Excel (.xlsx), PowerPoint (.pptx), PDF or CSV file of the project as text, \
with page, sheet or slide markers. Prefer it over Python for these formats. Long files are cut: \
the answer says how to read the rest with `from` and `first_row`."
            .into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "File in Documents/ or Creations/." },
                "from": { "type": "integer", "minimum": 1, "description": "First page, sheet or slide to read." },
                "to": { "type": "integer", "minimum": 1, "description": "Last page, sheet or slide to read." },
                "first_row": { "type": "integer", "minimum": 1, "description": "First row or line to read in the first page, sheet or slide read." }
            },
            "required": ["path"],
            "additionalProperties": false
        }),
    }
}

fn create_descriptor() -> ToolDescriptor {
    let runs = json!({
        "type": "array",
        "items": {
            "type": "object",
            "properties": {
                "text": { "type": "string" },
                "bold": { "type": "boolean" },
                "italic": { "type": "boolean" }
            },
            "required": ["text"]
        }
    });
    ToolDescriptor {
        name: tool_names::CREATE_DOCUMENT.into(),
        description: "Create a Word (.docx), Excel (.xlsx), PDF or CSV file in Creations/. Prefer it over Python for these formats. \
Word and PDF take `title` and `blocks`; Excel and CSV take `sheets`. It never overwrites: \
to replace a file the user asked to change, set `replace` to true."
            .into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "File name with its extension, for example Rapport.docx. It is saved in Creations/." },
                "replace": { "type": "boolean", "description": "Replace the file if it exists. Default false." },
                "title": { "type": "string", "description": "Title at the top of a Word or PDF document, also the document title." },
                "blocks": {
                    "type": "array",
                    "description": "Word and PDF content, in order.",
                    "items": {
                        "type": "object",
                        "description": "type is one of: heading (text, level 1-3), paragraph (text), bullets (items), numbered (items), table (header, rows of text), page_break.",
                        "properties": {
                            "type": { "type": "string", "enum": ["heading", "paragraph", "bullets", "numbered", "table", "page_break"] },
                            "text": { "description": "Plain text, or a list of runs {text, bold, italic} to mix styles in one paragraph.", "anyOf": [{ "type": "string" }, runs.clone()] },
                            "level": { "type": "integer", "minimum": 1, "maximum": 3 },
                            "items": { "type": "array", "description": "Each item is text or a list of runs.", "items": { "anyOf": [{ "type": "string" }, runs] } },
                            "header": { "type": "array", "items": { "type": "string" } },
                            "rows": { "type": "array", "items": { "type": "array", "items": { "type": "string" } } }
                        },
                        "required": ["type"]
                    }
                },
                "sheets": {
                    "type": "array",
                    "description": "Excel sheets, or the one sheet of a CSV file (the first is used).",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string", "description": "At most 31 characters." },
                            "header": { "type": "array", "items": { "type": "string" }, "description": "Column titles, written in bold in the first row." },
                            "rows": {
                                "type": "array",
                                "description": "Cells are numbers, text, true/false, null (empty), {\"date\": \"2025-01-31\"} or {\"formula\": \"=SUM(B2:B9)\", \"result\": 42}. Give the result you worked out: viewers that do not calculate show it.",
                                "items": { "type": "array" }
                            },
                            "widths": { "type": "array", "items": { "type": "number" }, "description": "Column widths in characters. Missing ones fit the content." },
                            "formats": { "type": "array", "items": { "type": ["string", "null"] }, "description": "Number format of each column, for example 0.00, #,##0 €, dd/mm/yyyy." }
                        },
                        "required": ["name"]
                    }
                }
            },
            "required": ["path"],
            "additionalProperties": false
        }),
    }
}

pub fn is_office_tool(name: &str) -> bool {
    matches!(
        name,
        tool_names::READ_DOCUMENT | tool_names::CREATE_DOCUMENT
    )
}

pub async fn run(workspace: &Path, name: &str, input: Value) -> ToolRunResult {
    let workspace = workspace.to_path_buf();
    let name = name.to_string();
    let work = tokio::task::spawn_blocking(move || run_blocking(&workspace, &name, input));
    work.await
        .unwrap_or_else(|_| ToolRunResult::err("The document could not be handled.", Vec::new()))
}

fn run_blocking(workspace: &Path, name: &str, input: Value) -> ToolRunResult {
    let failed = |error: anyhow::Error| ToolRunResult::err(format!("{error:#}"), Vec::new());
    if name == tool_names::READ_DOCUMENT {
        return match serde_json::from_value::<ReadRequest>(input) {
            Ok(request) => read_document(workspace, &request)
                .map(|text| ToolRunResult::ok(text, Vec::new()))
                .unwrap_or_else(failed),
            Err(error) => failed(error.into()),
        };
    }
    let request = match serde_json::from_value::<CreateRequest>(input) {
        Ok(request) => request,
        Err(error) => return failed(error.into()),
    };
    let existing: Vec<String> = if request.replace {
        let name = request
            .path
            .strip_prefix("Creations/")
            .unwrap_or(&request.path);
        vec![format!("Creations/{name}")]
    } else {
        Vec::new()
    };
    let before = snapshot_workspace_paths(workspace, &existing);
    let created = match create_document(workspace, &request) {
        Ok(created) => created,
        Err(error) => return failed(error),
    };
    let after = snapshot_workspace_paths(workspace, [&created.path]);
    let mut message = format!(
        "{} {}.",
        if created.replaced {
            "Replaced"
        } else {
            "Created"
        },
        created.path
    );
    for note in &created.notes {
        message.push_str(&format!("\n{note}"));
    }
    ToolRunResult::ok(message, diff_snapshots(before, after))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn created_documents_are_reported_as_changes_and_can_be_read() {
        let space =
            std::env::temp_dir().join(format!("claakecode-office-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&space).unwrap();
        let input = json!({ "path": "Liste.csv", "sheets": [{ "name": "a", "header": ["Nom"], "rows": [["Zoé"]] }] });

        let created = run(&space, tool_names::CREATE_DOCUMENT, input.clone()).await;
        assert!(!created.is_error, "{}", created.content);
        assert_eq!(created.file_changes.len(), 1);
        assert_eq!(created.file_changes[0].relative_path, "Creations/Liste.csv");

        let again = run(&space, tool_names::CREATE_DOCUMENT, input).await;
        assert!(again.is_error && again.content.contains("already exists"));

        let read = run(
            &space,
            tool_names::READ_DOCUMENT,
            json!({ "path": "Creations/Liste.csv" }),
        )
        .await;
        assert!(read.content.contains("Zoé"), "{}", read.content);
        let _ = std::fs::remove_dir_all(&space);
    }
}
