//! PDF writer: A4 pages, the standard Helvetica fonts, text that wraps, lists and tables.
//!
//! The standard fonts exist in every PDF viewer, so nothing is embedded. They cover the Western
//! European alphabets; other characters are replaced by `?` and reported.

use std::collections::BTreeSet;

use anyhow::Result;
use pdf_writer::{Content, Finish, Name, Pdf, Rect, Ref, Str, TextStr};

use super::{tie_signs, Block, CreateRequest, Run, Text};

const PAGE_WIDTH: f32 = 595.0;
const PAGE_HEIGHT: f32 = 842.0;
const MARGIN: f32 = 57.0;
const BODY_SIZE: f32 = 11.0;
const TABLE_SIZE: f32 = 10.0;
const CELL_PADDING: f32 = 4.0;
const LIST_INDENT: f32 = 20.0;

/// Widths of the characters 32 to 255 of Windows-1252, in thousandths of the font size.
const REGULAR_WIDTHS: [u16; 224] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
    611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
    222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
    0, 556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222,
    333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556,
    260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333,
    333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667,
    278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667,
    611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556,
    556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];
const BOLD_WIDTHS: [u16; 224] = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667,
    611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556,
    278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
    0, 556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278,
    500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 667, 278, 333, 556, 556, 556, 556,
    280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333,
    333, 365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667,
    278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667,
    611, 556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611,
    611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

#[derive(Clone, Copy, PartialEq)]
enum Font {
    Regular,
    Bold,
    Italic,
    BoldItalic,
}

impl Font {
    fn of(bold: bool, italic: bool) -> Font {
        match (bold, italic) {
            (false, false) => Font::Regular,
            (true, false) => Font::Bold,
            (false, true) => Font::Italic,
            (true, true) => Font::BoldItalic,
        }
    }

    fn resource(self) -> &'static [u8] {
        match self {
            Font::Regular => b"F1",
            Font::Bold => b"F2",
            Font::Italic => b"F3",
            Font::BoldItalic => b"F4",
        }
    }

    fn base_font(self) -> &'static [u8] {
        match self {
            Font::Regular => b"Helvetica",
            Font::Bold => b"Helvetica-Bold",
            Font::Italic => b"Helvetica-Oblique",
            Font::BoldItalic => b"Helvetica-BoldOblique",
        }
    }

    fn width(self, byte: u8) -> f32 {
        let table = if matches!(self, Font::Bold | Font::BoldItalic) {
            &BOLD_WIDTHS
        } else {
            &REGULAR_WIDTHS
        };
        f32::from(
            table
                .get(usize::from(byte).wrapping_sub(32))
                .copied()
                .unwrap_or(556),
        )
    }
}

/// A piece of a line, in one font.
struct Segment {
    font: Font,
    bytes: Vec<u8>,
}

/// Text between two spaces. It can mix styles, as in l'**élève**.
#[derive(Default)]
struct Word {
    new_line: bool,
    /// Font of the space before it.
    space: Option<Font>,
    segments: Vec<Segment>,
}

fn segments_width(segments: &[Segment], size: f32) -> f32 {
    segments
        .iter()
        .map(|s| s.bytes.iter().map(|b| s.font.width(*b)).sum::<f32>())
        .sum::<f32>()
        * size
        / 1000.0
}

fn winansi(c: char) -> Option<u8> {
    Some(match c as u32 {
        0x20..=0x7E | 0xA0..=0xFF => c as u8,
        0x20AC => 0x80,
        0x201A => 0x82,
        0x0192 => 0x83,
        0x201E => 0x84,
        0x2026 => 0x85,
        0x2020 => 0x86,
        0x2021 => 0x87,
        0x02C6 => 0x88,
        0x2030 => 0x89,
        0x0160 => 0x8A,
        0x2039 => 0x8B,
        0x0152 => 0x8C,
        0x017D => 0x8E,
        0x2018 => 0x91,
        0x2019 => 0x92,
        0x201C => 0x93,
        0x201D => 0x94,
        0x2022 => 0x95,
        0x2013 => 0x96,
        0x2014 => 0x97,
        0x02DC => 0x98,
        0x2122 => 0x99,
        0x0161 => 0x9A,
        0x203A => 0x9B,
        0x0153 => 0x9C,
        0x017E => 0x9E,
        0x0178 => 0x9F,
        _ => return None,
    })
}

struct Page {
    content: Content,
}

struct Writer {
    pages: Vec<Page>,
    /// Distance from the top of the page to the next line.
    y: f32,
    replaced: BTreeSet<char>,
}

impl Writer {
    fn new() -> Writer {
        Writer {
            pages: vec![Page {
                content: Content::new(),
            }],
            y: MARGIN,
            replaced: BTreeSet::new(),
        }
    }

    fn page(&mut self) -> &mut Content {
        &mut self.pages.last_mut().expect("one page").content
    }

    fn new_page(&mut self) {
        self.pages.push(Page {
            content: Content::new(),
        });
        self.y = MARGIN;
    }

    fn room(&mut self, height: f32) {
        if self.y + height > PAGE_HEIGHT - MARGIN {
            self.new_page();
        }
    }

    fn encode(&mut self, text: &str) -> Vec<u8> {
        text.chars()
            .map(|c| match winansi(c) {
                Some(byte) => byte,
                None if c == '\t' => b' ',
                None => {
                    self.replaced.insert(c);
                    b'?'
                }
            })
            .collect()
    }

    /// Cuts runs of text into lines no wider than `width`, at spaces and at the line breaks of the text.
    fn wrap(&mut self, runs: &[Run], size: f32, force_bold: bool, width: f32) -> Vec<Vec<Segment>> {
        let mut words = vec![Word::default()];
        for run in runs {
            let font = Font::of(run.bold || force_bold, run.italic);
            for (index, part) in tie_signs(&run.text).split('\n').enumerate() {
                if index > 0 {
                    words.push(Word {
                        new_line: true,
                        ..Word::default()
                    });
                }
                for (index, piece) in part.split(' ').enumerate() {
                    if index > 0 {
                        words.push(Word {
                            space: Some(font),
                            ..Word::default()
                        });
                    }
                    if !piece.is_empty() {
                        let bytes = self.encode(piece);
                        let word = words.last_mut().expect("one word");
                        word.segments.push(Segment { font, bytes });
                    }
                }
            }
        }

        let mut lines: Vec<Vec<Segment>> = vec![Vec::new()];
        let mut used = 0.0f32;
        for word in words {
            if word.new_line {
                lines.push(Vec::new());
                used = 0.0;
            }
            let long: f32 = (word.segments.iter())
                .map(|segment| bytes_width(segment.font, &segment.bytes, size))
                .sum();
            if let Some(font) = word.space.filter(|_| used > 0.0 && long > 0.0) {
                let space = bytes_width(font, b" ", size);
                if used + space + long > width {
                    lines.push(Vec::new());
                    used = 0.0;
                } else {
                    push(&mut lines, font, vec![b' ']);
                    used += space;
                }
            }
            for Segment { font, bytes } in word.segments {
                for chunk in split_to_fit(font, &bytes, size, width) {
                    let chunk_width = bytes_width(font, &chunk, size);
                    if used > 0.0 && used + chunk_width > width {
                        lines.push(Vec::new());
                        used = 0.0;
                    }
                    push(&mut lines, font, chunk);
                    used += chunk_width;
                }
            }
        }
        lines
    }

    fn draw_line(&mut self, x: f32, baseline: f32, size: f32, line: &[Segment], gray: f32) {
        let content = self.page();
        content.set_fill_gray(gray);
        content.begin_text().next_line(x, PAGE_HEIGHT - baseline);
        for segment in line {
            content.set_font(Name(segment.font.resource()), size);
            content.show(Str(&segment.bytes));
        }
        content.end_text();
    }

    /// Writes wrapped text at `x`, page after page. Returns when everything is written.
    fn text(&mut self, runs: &[Run], size: f32, bold: bool, x: f32, width: f32) {
        let leading = size * 1.35;
        for line in self.wrap(runs, size, bold, width) {
            self.room(leading);
            self.draw_line(x, self.y + size, size, &line, 0.0);
            self.y += leading;
        }
    }

    fn list(&mut self, items: &[Text], numbered: bool) {
        for (index, item) in items.iter().enumerate() {
            let label = if numbered {
                format!("{}.", index + 1)
            } else {
                "•".to_string()
            };
            let label_bytes = self.encode(&label);
            let label_line = [Segment {
                font: Font::Regular,
                bytes: label_bytes,
            }];
            self.room(BODY_SIZE * 1.35);
            let label_width = segments_width(&label_line, BODY_SIZE);
            self.draw_line(
                MARGIN + LIST_INDENT - 6.0 - label_width,
                self.y + BODY_SIZE,
                BODY_SIZE,
                &label_line,
                0.0,
            );
            self.text(
                &item.runs(),
                BODY_SIZE,
                false,
                MARGIN + LIST_INDENT,
                PAGE_WIDTH - 2.0 * MARGIN - LIST_INDENT,
            );
            self.y += 2.0;
        }
        self.y += 6.0;
    }

    fn table(&mut self, header: &[String], rows: &[Vec<String>]) {
        let widths = column_widths(header, rows, PAGE_WIDTH - 2.0 * MARGIN);
        let columns = widths.len();
        if columns == 0 {
            return;
        }
        let leading = TABLE_SIZE * 1.35;
        let mut lines: Vec<(bool, &[String])> = Vec::new();
        if !header.is_empty() {
            lines.push((true, header));
        }
        lines.extend(rows.iter().map(|row| (false, row.as_slice())));
        for (is_header, row) in lines.iter().copied() {
            let cells: Vec<Vec<Vec<Segment>>> = (0..columns)
                .map(|column| {
                    let run = Run {
                        text: row.get(column).cloned().unwrap_or_default(),
                        bold: false,
                        italic: false,
                    };
                    self.wrap(
                        &[run],
                        TABLE_SIZE,
                        is_header,
                        widths[column] - 2.0 * CELL_PADDING,
                    )
                })
                .collect();
            let height =
                cells.iter().map(Vec::len).max().unwrap_or(1) as f32 * leading + 2.0 * CELL_PADDING;
            if self.y + height > PAGE_HEIGHT - MARGIN {
                self.new_page();
            }
            let top = self.y;
            let mut x = MARGIN;
            for (column, cell) in cells.iter().enumerate() {
                let content = self.page();
                if is_header {
                    content.set_fill_gray(0.92);
                    content
                        .rect(x, PAGE_HEIGHT - top - height, widths[column], height)
                        .fill_nonzero();
                }
                content.set_stroke_gray(0.6);
                content.set_line_width(0.5);
                content
                    .rect(x, PAGE_HEIGHT - top - height, widths[column], height)
                    .stroke();
                for (index, line) in cell.iter().enumerate() {
                    let baseline = top + CELL_PADDING + TABLE_SIZE + index as f32 * leading;
                    self.draw_line(x + CELL_PADDING, baseline, TABLE_SIZE, line, 0.0);
                }
                x += widths[column];
            }
            self.y += height;
        }
        self.y += 10.0;
    }

    fn page_numbers(&mut self) {
        let total = self.pages.len();
        for number in 0..total {
            let label = format!("{} / {total}", number + 1);
            let bytes = self.encode(&label);
            let line = [Segment {
                font: Font::Regular,
                bytes,
            }];
            let width = segments_width(&line, 9.0);
            let content = &mut self.pages[number].content;
            content.set_fill_gray(0.4);
            content
                .begin_text()
                .next_line((PAGE_WIDTH - width) / 2.0, 30.0);
            content.set_font(Name(Font::Regular.resource()), 9.0);
            content.show(Str(&line[0].bytes));
            content.end_text();
        }
    }
}

/// Widths of the columns of a table, in points: they follow the content and fill `total`.
pub(super) fn column_widths(header: &[String], rows: &[Vec<String>], total: f32) -> Vec<f32> {
    let lines = std::iter::once((Font::Bold, header))
        .chain(rows.iter().map(|row| (Font::Regular, row.as_slice())));
    let mut widths: Vec<f32> = Vec::new();
    for (font, line) in lines {
        widths.resize(widths.len().max(line.len()), 30.0);
        for (width, text) in widths.iter_mut().zip(line) {
            let bytes: Vec<u8> = text.chars().filter_map(winansi).collect();
            let natural = bytes_width(font, &bytes, TABLE_SIZE).min(total / 2.0);
            *width = width.max(natural + 2.0 * CELL_PADDING);
        }
    }
    let scale = total / widths.iter().sum::<f32>();
    widths.iter().map(|width| width * scale).collect()
}

fn push(lines: &mut [Vec<Segment>], font: Font, bytes: Vec<u8>) {
    let line = lines.last_mut().expect("one line");
    match line.last_mut() {
        Some(last) if last.font == font => last.bytes.extend(bytes),
        _ => line.push(Segment { font, bytes }),
    }
}

fn bytes_width(font: Font, bytes: &[u8], size: f32) -> f32 {
    bytes.iter().map(|b| font.width(*b)).sum::<f32>() * size / 1000.0
}

/// A word wider than a whole line is cut so that it never leaves the page.
fn split_to_fit(font: Font, word: &[u8], size: f32, width: f32) -> Vec<Vec<u8>> {
    let mut chunks = vec![Vec::new()];
    for byte in word {
        let last = chunks.last().expect("one chunk");
        if !last.is_empty()
            && bytes_width(font, last, size) + bytes_width(font, &[*byte], size) > width
        {
            chunks.push(Vec::new());
        }
        chunks.last_mut().expect("one chunk").push(*byte);
    }
    chunks
}

pub fn pdf(request: &CreateRequest) -> Result<(Vec<u8>, Vec<String>)> {
    let mut writer = Writer::new();
    let width = PAGE_WIDTH - 2.0 * MARGIN;
    let plain = |text: &str| Run {
        text: text.to_string(),
        bold: false,
        italic: false,
    };
    if let Some(title) = &request.title {
        writer.text(&[plain(title)], 24.0, true, MARGIN, width);
        writer.y += 12.0;
    }
    for block in &request.blocks {
        match block {
            Block::Heading { text, level } => {
                let size = [20.0, 16.0, 13.0][usize::from((*level).clamp(1, 3)) - 1];
                writer.y += 8.0;
                writer.room(size * 1.35 * 3.0);
                writer.text(&[plain(text)], size, true, MARGIN, width);
                writer.y += 4.0;
            }
            Block::Paragraph { text } => {
                writer.text(&text.runs(), BODY_SIZE, false, MARGIN, width);
                writer.y += 8.0;
            }
            Block::Bullets { items } => writer.list(items, false),
            Block::Numbered { items } => writer.list(items, true),
            Block::Table { header, rows } => writer.table(header, rows),
            Block::PageBreak => writer.new_page(),
        }
    }
    if writer.pages.len() > 1 && writer.pages.last().is_some_and(|p| p.content.len() == 0) {
        writer.pages.pop();
    }
    writer.page_numbers();
    let (pages, replaced) = (writer.pages, writer.replaced);

    let mut pdf = Pdf::new();
    let catalog = Ref::new(1);
    let tree = Ref::new(2);
    let info = Ref::new(3);
    let fonts = [Font::Regular, Font::Bold, Font::Italic, Font::BoldItalic];
    let font_ref = |index: usize| Ref::new(10 + index as i32);
    let page_ref = |index: usize| Ref::new(20 + 2 * index as i32);
    pdf.catalog(catalog).pages(tree);
    pdf.pages(tree)
        .kids((0..pages.len()).map(page_ref))
        .count(pages.len() as i32);
    if let Some(title) = &request.title {
        pdf.document_info(info).title(TextStr(title));
    }
    for (index, font) in fonts.iter().enumerate() {
        pdf.type1_font(font_ref(index))
            .base_font(Name(font.base_font()))
            .encoding_predefined(Name(b"WinAnsiEncoding"));
    }
    for (index, page) in pages.into_iter().enumerate() {
        let contents = Ref::new(page_ref(index).get() + 1);
        let mut object = pdf.page(page_ref(index));
        object
            .media_box(Rect::new(0.0, 0.0, PAGE_WIDTH, PAGE_HEIGHT))
            .parent(tree)
            .contents(contents);
        let mut resources = object.resources();
        let mut font_dict = resources.fonts();
        for (font_index, font) in fonts.iter().enumerate() {
            font_dict.pair(Name(font.resource()), font_ref(font_index));
        }
        font_dict.finish();
        resources.finish();
        object.finish();
        pdf.stream(contents, &page.content.finish());
    }
    let notes = if replaced.is_empty() {
        Vec::new()
    } else {
        let list: String = replaced.iter().collect();
        vec![format!(
            "PDF files cannot show these characters, they were replaced by ?: {list}"
        )]
    };
    Ok((pdf.finish(), notes))
}
