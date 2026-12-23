//! Word, Excel and CSV writers.

use anyhow::{anyhow, bail, Context, Result};
use docx_rs::{
    AbstractNumbering, BreakType, Docx, IndentLevel, Level, LevelJc, LevelOverride, LevelText,
    LineSpacing, NumberFormat, Numbering, NumberingId, PageMargin, Paragraph, Run as DocxRun,
    RunFonts, Shading, ShdType, SpecialIndentType, Start, Style, StyleType, Table, TableCell,
    TableCellMargins, TableRow, WidthType,
};
use rust_xlsxwriter::{ExcelDateTime, Format, FormatBorder, Formula, Workbook};

use super::{pdf::column_widths, tie_signs, Block, Cell, CreateRequest, Sheet, Text};

const BULLETS: usize = 101;
const NUMBERS: usize = 102;
/// First list id of the numbered lists: each list restarts at 1.
const FIRST_LIST: usize = 110;
/// 2.5 cm, in twentieths of a point like all the lengths of a Word file.
const MARGIN: i32 = 1417;
/// Between the margins of an A4 page.
const TEXT_WIDTH: i32 = 11906 - 2 * MARGIN;

pub fn docx(request: &CreateRequest) -> Result<Vec<u8>> {
    let margin = PageMargin::new().top(MARGIN).right(MARGIN);
    let mut docx = Docx::new()
        .page_margin(margin.bottom(MARGIN).left(MARGIN))
        .default_fonts(RunFonts::new().ascii("Calibri").hi_ansi("Calibri"))
        .default_size(22)
        .default_line_spacing(LineSpacing::new().after(120).line(276))
        .add_abstract_numbering(list_style(BULLETS, "bullet", "•"))
        .add_abstract_numbering(list_style(NUMBERS, "decimal", "%1."))
        .add_numbering(Numbering::new(BULLETS, BULLETS));
    for (id, name, size) in [
        ("Title", "Title", 52),
        ("Heading1", "heading 1", 34),
        ("Heading2", "heading 2", 28),
        ("Heading3", "heading 3", 24),
    ] {
        let level = id
            .strip_prefix("Heading")
            .and_then(|n| n.parse::<usize>().ok());
        let mut style = Style::new(id, StyleType::Paragraph)
            .name(name)
            .size(size)
            .bold();
        if let Some(level) = level {
            style = style.outline_lvl(level - 1);
        }
        docx = docx.add_style(style);
    }
    if let Some(title) = &request.title {
        docx = docx.add_paragraph(
            Paragraph::new()
                .style("Title")
                .add_run(styled_run(title, false, false)),
        );
    }
    let mut lists = FIRST_LIST;
    for block in &request.blocks {
        docx = match block {
            Block::Heading { text, level } => {
                let style = format!("Heading{}", (*level).clamp(1, 3));
                docx.add_paragraph(
                    Paragraph::new()
                        .style(&style)
                        .add_run(styled_run(text, false, false)),
                )
            }
            Block::Paragraph { text } => docx.add_paragraph(paragraph(text)),
            Block::Bullets { items } => items.iter().fold(docx, |docx, item| {
                docx.add_paragraph(
                    paragraph(item).numbering(NumberingId::new(BULLETS), IndentLevel::new(0)),
                )
            }),
            Block::Numbered { items } => {
                lists += 1;
                let numbering =
                    Numbering::new(lists, NUMBERS).add_override(LevelOverride::new(0).start(1));
                items
                    .iter()
                    .fold(docx.add_numbering(numbering), |docx, item| {
                        docx.add_paragraph(
                            paragraph(item).numbering(NumberingId::new(lists), IndentLevel::new(0)),
                        )
                    })
            }
            Block::Table { header, rows } => docx
                .add_table(table(header, rows))
                .add_paragraph(Paragraph::new()),
            Block::PageBreak => docx
                .add_paragraph(Paragraph::new().add_run(DocxRun::new().add_break(BreakType::Page))),
        };
    }
    let mut bytes = std::io::Cursor::new(Vec::new());
    docx.build()
        .pack(&mut bytes)
        .context("The Word file cannot be built.")?;
    Ok(bytes.into_inner())
}

fn list_style(id: usize, format: &str, text: &str) -> AbstractNumbering {
    AbstractNumbering::new(id).add_level(
        Level::new(
            0,
            Start::new(1),
            NumberFormat::new(format),
            LevelText::new(text),
            LevelJc::new("left"),
        )
        .indent(Some(720), Some(SpecialIndentType::Hanging(360)), None, None),
    )
}

fn paragraph(text: &Text) -> Paragraph {
    text.runs().iter().fold(Paragraph::new(), |paragraph, run| {
        paragraph.add_run(styled_run(&run.text, run.bold, run.italic))
    })
}

fn styled_run(text: &str, bold: bool, italic: bool) -> DocxRun {
    let mut run = DocxRun::new();
    for (index, line) in tie_signs(text).split('\n').enumerate() {
        if index > 0 {
            run = run.add_break(BreakType::TextWrapping);
        }
        run = run.add_text(line);
    }
    if bold {
        run = run.bold();
    }
    if italic {
        run = run.italic();
    }
    run
}

fn table(header: &[String], rows: &[Vec<String>]) -> Table {
    let widths: Vec<usize> = column_widths(header, rows, TEXT_WIDTH as f32 / 20.0)
        .iter()
        .map(|points| (points * 20.0) as usize)
        .collect();
    let line = |texts: &[String], head: bool| {
        let cells = widths.iter().enumerate().map(|(column, width)| {
            let text = texts.get(column).map_or("", String::as_str);
            let cell = TableCell::new()
                .width(*width, WidthType::Dxa)
                .add_paragraph(
                    Paragraph::new()
                        .line_spacing(LineSpacing::new().after(0))
                        .add_run(styled_run(text, head, false)),
                );
            if head {
                cell.shading(Shading::new().shd_type(ShdType::Clear).fill("EBEBEB"))
            } else {
                cell
            }
        });
        TableRow::new(cells.collect()).cant_split()
    };
    let mut lines = Vec::new();
    if !header.is_empty() {
        lines.push(line(header, true));
    }
    lines.extend(rows.iter().map(|row| line(row, false)));
    Table::new(lines)
        .margins(TableCellMargins::new().margin(60, 100, 60, 100))
        .set_grid(widths)
}

/// A formula that would contact an address when the file is opened: what the sheet holds could leave with it.
fn contacts_an_address(formula: &str) -> bool {
    let formula = formula.to_ascii_uppercase();
    formula.contains(['|', '['])
        || [
            "WEBSERVICE(",
            "IMAGE(",
            "RTD(",
            "CALL(",
            "REGISTER",
            "IMPORT",
        ]
        .iter()
        .any(|function| formula.contains(function))
}

pub fn xlsx(request: &CreateRequest) -> Result<Vec<u8>> {
    if request.sheets.is_empty() {
        bail!("Give at least one sheet to create a workbook.");
    }
    let mut book = Workbook::new();
    for sheet in &request.sheets {
        write_sheet(book.add_worksheet(), sheet)?;
    }
    book.save_to_buffer()
        .context("The Excel file cannot be built.")
}

fn write_sheet(sheet: &mut rust_xlsxwriter::Worksheet, data: &Sheet) -> Result<()> {
    sheet
        .set_name(&data.name)
        .map_err(|_| anyhow!("The sheet name \"{}\" is not valid: use at most 31 characters, none of []:*?/\\, and a different name for each sheet.", data.name))?;
    // Without a known result, viewers that do not calculate show an empty cell instead of a wrong 0.
    sheet.set_formula_result_default("");
    let columns: Vec<Option<Format>> = (0..data
        .header
        .len()
        .max(data.rows.iter().map(Vec::len).max().unwrap_or(0)))
        .map(|column| {
            data.formats
                .get(column)
                .cloned()
                .flatten()
                .map(|format| Format::new().set_num_format(format))
        })
        .collect();
    let head = Format::new()
        .set_bold()
        .set_border_bottom(FormatBorder::Thin);
    for (column, title) in data.header.iter().enumerate() {
        sheet.write_string_with_format(0, column as u16, title, &head)?;
    }
    let first = u32::from(!data.header.is_empty());
    for (offset, row) in data.rows.iter().enumerate() {
        let r = first + offset as u32;
        for (column, cell) in row.iter().enumerate() {
            let c = column as u16;
            let format = columns[column].clone().unwrap_or_default();
            match cell {
                Cell::Empty(()) => &mut *sheet,
                Cell::Bool(value) => sheet.write_boolean_with_format(r, c, *value, &format)?,
                Cell::Number(value) => sheet.write_number_with_format(r, c, *value, &format)?,
                Cell::Text(text) if text.starts_with('=') && !contacts_an_address(text) => {
                    sheet.write_formula_with_format(r, c, Formula::new(text), &format)?
                }
                Cell::Text(text) => sheet.write_string_with_format(r, c, text, &format)?,
                Cell::Formula(f) if contacts_an_address(&f.formula) => bail!(
                    "The formula \"{}\" would contact the Internet when the file is opened. Write the value instead.",
                    f.formula
                ),
                Cell::Formula(f) => {
                    let mut formula = Formula::new(&f.formula);
                    if let Some(result) = f.result {
                        formula = formula.set_result(result.to_string());
                    }
                    sheet.write_formula_with_format(r, c, formula, &format)?
                }
                Cell::Date(d) => {
                    let date = ExcelDateTime::parse_from_str(&d.date).map_err(|_| {
                        anyhow!(
                            "The date \"{}\" is not valid. Write it as 2025-01-31.",
                            d.date
                        )
                    })?;
                    let format = if data.formats.get(column).is_some_and(Option::is_some) {
                        format
                    } else {
                        Format::new().set_num_format("yyyy-mm-dd")
                    };
                    sheet.write_datetime_with_format(r, c, &date, &format)?
                }
            };
        }
    }
    for (column, width) in data.widths.iter().enumerate() {
        sheet.set_column_width(column as u16, *width)?;
    }
    sheet.autofit();
    if first == 1 {
        sheet.set_freeze_panes(1, 0)?;
    }
    Ok(())
}

/// Semicolon separated with a byte order mark: what Excel in French opens correctly.
pub fn csv(request: &CreateRequest) -> Result<Vec<u8>> {
    let sheet = request
        .sheets
        .first()
        .ok_or_else(|| anyhow!("Give a sheet with the rows of the CSV file."))?;
    let mut writer = csv::WriterBuilder::new()
        .delimiter(b';')
        .from_writer(vec![0xEF, 0xBB, 0xBF]);
    if !sheet.header.is_empty() {
        writer.write_record(&sheet.header)?;
    }
    for row in &sheet.rows {
        let fields = row
            .iter()
            .map(|cell| match cell {
                Cell::Empty(()) => Ok(String::new()),
                Cell::Bool(value) => Ok(value.to_string()),
                Cell::Number(value) => Ok(value.to_string()),
                Cell::Text(text)
                    if text.starts_with(['=', '+', '-', '@']) && contacts_an_address(text) =>
                {
                    Ok(format!("'{text}"))
                }
                Cell::Text(text) => Ok(text.clone()),
                Cell::Date(date) => Ok(date.date.clone()),
                Cell::Formula(_) => Err(anyhow!(
                    "A CSV file cannot hold formulas. Use an .xlsx file for formulas."
                )),
            })
            .collect::<Result<Vec<_>>>()?;
        writer.write_record(fields)?;
    }
    writer
        .into_inner()
        .map_err(|e| anyhow!("The CSV file cannot be built: {e}"))
}
