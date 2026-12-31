//! Turning what a status line command printed into styled text.
//!
//! A status line is terminal output: text with SGR escape sequences for
//! colour and weight, and sometimes OSC 8 hyperlinks. This keeps the style as
//! data and throws every other control sequence away, so nothing a script
//! prints can reach the client as an escape sequence.

use workspace_protocol::statusline::{Line, Segment, Span};

/// The style in force at one point in the output.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Style {
    fg: Option<String>,
    bg: Option<String>,
    bold: bool,
    dim: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    inverse: bool,
    link: Option<String>,
}

impl Style {
    fn span(&self, text: String) -> Span {
        Span {
            text,
            fg: self.fg.clone(),
            bg: self.bg.clone(),
            bold: self.bold,
            dim: self.dim,
            italic: self.italic,
            underline: self.underline,
            strike: self.strike,
            inverse: self.inverse,
            link: self.link.clone(),
        }
    }
}

/// One visible character and the style it was printed in.
type Cell = (char, Style);

/// Parses output into lines. Blank lines are dropped, each line is trimmed,
/// and style carries over from one line to the next as it does in a terminal.
pub(super) fn parse(output: &str) -> Vec<Line> {
    let mut lines = Vec::new();
    let mut cells: Vec<Cell> = Vec::new();
    let mut style = Style::default();
    let mut chars = output.chars().peekable();

    while let Some(c) = chars.next() {
        match c {
            '\n' => lines.extend(line(std::mem::take(&mut cells))),
            '\u{1b}' => match chars.next() {
                Some('[') => {
                    // CSI: parameters, then one final byte in `@`..=`~`.
                    let mut body = String::new();
                    let mut last = None;
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            last = Some(next);
                            break;
                        }
                        body.push(next);
                    }
                    if last == Some('m') {
                        sgr(&mut style, &body);
                    }
                }
                Some(']') => {
                    // OSC: ends with BEL or ESC \.
                    let mut body = String::new();
                    while let Some(next) = chars.next() {
                        if next == '\u{7}' {
                            break;
                        }
                        if next == '\u{1b}' {
                            chars.next_if_eq(&'\\');
                            break;
                        }
                        body.push(next);
                    }
                    if let Some(target) = body.strip_prefix("8;") {
                        // `8;<params>;<uri>`; an empty uri closes the link.
                        let uri = target.split_once(';').map_or("", |(_, uri)| uri);
                        style.link = web_link(uri);
                    }
                }
                // Two-character sequences (charset selection and the like)
                // take one more character with them.
                Some('(' | ')' | '#' | '%') => {
                    chars.next();
                }
                _ => {}
            },
            '\t' => cells.push((' ', style.clone())),
            // Carriage returns, bells and other controls draw nothing.
            c if c.is_control() => {}
            c => cells.push((c, style.clone())),
        }
    }
    lines.extend(line(cells));
    lines
}

/// The plain text of parsed lines, one per line.
pub(super) fn plain(lines: &[Line]) -> String {
    lines
        .iter()
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn web_link(uri: &str) -> Option<String> {
    let lower = uri.to_ascii_lowercase();
    (lower.starts_with("https://") || lower.starts_with("http://")).then(|| uri.to_string())
}

fn line(cells: Vec<Cell>) -> Option<Line> {
    let cells = trim(&cells);
    if cells.is_empty() {
        return None;
    }
    let segments = split(cells)
        .into_iter()
        .map(|cells| Segment {
            text: text(cells),
            spans: spans(cells),
        })
        .collect();
    Some(Line {
        text: text(cells),
        spans: spans(cells),
        segments,
    })
}

fn trim(cells: &[Cell]) -> &[Cell] {
    let start = cells
        .iter()
        .position(|(c, _)| !c.is_whitespace())
        .unwrap_or(cells.len());
    let end = cells
        .iter()
        .rposition(|(c, _)| !c.is_whitespace())
        .map_or(start, |index| index + 1);
    &cells[start..end]
}

fn text(cells: &[Cell]) -> String {
    cells.iter().map(|(c, _)| *c).collect()
}

/// Consecutive characters in the same style become one span.
fn spans(cells: &[Cell]) -> Vec<Span> {
    let mut spans: Vec<Span> = Vec::new();
    let mut current: Option<&Style> = None;
    for (c, style) in cells {
        match spans.last_mut() {
            Some(span) if current == Some(style) => span.text.push(*c),
            _ => {
                spans.push(style.span(c.to_string()));
                current = Some(style);
            }
        }
    }
    spans
}

/// The bars status lines put between their parts.
fn is_bar(c: char) -> bool {
    matches!(c, '|' | '│' | '┃' | '¦')
}

/// Cuts a trimmed line into segments. The rule, kept deliberately small:
///
/// - a bar (`|`, `│`, `┃` or `¦`) with white space, or the end of the line,
///   on both sides is a separator and is dropped;
/// - a run of two or more spaces is a separator.
///
/// Anything else stays together, so `a|b`, `3 files · 2 used` and a progress
/// bar are never cut. Empty pieces are dropped.
fn split(cells: &[Cell]) -> Vec<&[Cell]> {
    let blank = |index: usize| cells.get(index).is_none_or(|(c, _)| c.is_whitespace());
    let mut separator = vec![false; cells.len()];
    for (index, (c, _)) in cells.iter().enumerate() {
        let before_blank = index == 0 || blank(index - 1);
        if is_bar(*c) && before_blank && blank(index + 1) {
            separator[index] = true;
        }
        if c.is_whitespace() && (blank(index + 1) && index + 1 < cells.len()) {
            // Part of a run of white space at least two long.
            separator[index] = true;
            separator[index + 1] = true;
        }
    }

    let mut pieces = Vec::new();
    let mut start = 0;
    for index in 0..=cells.len() {
        if index == cells.len() || separator[index] {
            let piece = trim(&cells[start..index]);
            if !piece.is_empty() {
                pieces.push(piece);
            }
            start = index + 1;
        }
    }
    pieces
}

/// Applies one SGR sequence (`ESC [ <body> m`) to the style.
fn sgr(style: &mut Style, body: &str) {
    // `38:2::r:g:b` (colons) is the same as `38;2;r;g;b`; the empty colour
    // space field of the colon form is skipped.
    let codes: Vec<u32> = body
        .split(';')
        .flat_map(|part| {
            let fields: Vec<&str> = part.split(':').collect();
            let fields = if fields.len() == 6 && fields[2].is_empty() {
                [&fields[..2], &fields[3..]].concat()
            } else {
                fields
            };
            fields
                .into_iter()
                .map(|field| field.parse().unwrap_or(0))
                .collect::<Vec<u32>>()
        })
        .collect();

    let mut codes = codes.into_iter();
    while let Some(code) = codes.next() {
        match code {
            0 => {
                // A reset does not end a hyperlink.
                *style = Style {
                    link: style.link.take(),
                    ..Style::default()
                }
            }
            1 => style.bold = true,
            2 => style.dim = true,
            3 => style.italic = true,
            4 => style.underline = true,
            7 => style.inverse = true,
            9 => style.strike = true,
            22 => (style.bold, style.dim) = (false, false),
            23 => style.italic = false,
            24 => style.underline = false,
            27 => style.inverse = false,
            29 => style.strike = false,
            30..=37 => style.fg = Some(named(code - 30)),
            38 => style.fg = extended(&mut codes).or(style.fg.take()),
            39 => style.fg = None,
            40..=47 => style.bg = Some(named(code - 40)),
            48 => style.bg = extended(&mut codes).or(style.bg.take()),
            49 => style.bg = None,
            90..=97 => style.fg = Some(named(code - 90 + 8)),
            100..=107 => style.bg = Some(named(code - 100 + 8)),
            _ => {}
        }
    }
}

/// The colour after `38` or `48`: `5;<index>` or `2;<r>;<g>;<b>`.
fn extended(codes: &mut impl Iterator<Item = u32>) -> Option<String> {
    match codes.next()? {
        5 => Some(indexed(codes.next()?)),
        2 => {
            let (r, g, b) = (codes.next()?, codes.next()?, codes.next()?);
            Some(hex(r, g, b))
        }
        _ => None,
    }
}

const NAMES: [&str; 8] = [
    "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
];

/// One of the sixteen colours a terminal theme defines. They are sent by
/// name because their real colour is the theme's choice, not the script's.
fn named(index: u32) -> String {
    let name = NAMES[(index % 8) as usize];
    if index >= 8 {
        format!("bright-{name}")
    } else {
        name.to_string()
    }
}

/// A colour of the 256-colour palette: the sixteen named ones, a 6×6×6 cube,
/// then 24 greys.
fn indexed(index: u32) -> String {
    match index {
        0..=15 => named(index),
        16..=231 => {
            let level = |n: u32| if n == 0 { 0 } else { 55 + n * 40 };
            let n = index - 16;
            hex(level(n / 36), level(n / 6 % 6), level(n % 6))
        }
        _ => {
            let grey = 8 + (index.min(255) - 232) * 10;
            hex(grey, grey, grey)
        }
    }
}

fn hex(r: u32, g: u32, b: u32) -> String {
    format!("#{:02x}{:02x}{:02x}", r.min(255), g.min(255), b.min(255))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(line: &Line) -> Vec<&str> {
        line.segments
            .iter()
            .map(|segment| segment.text.as_str())
            .collect()
    }

    #[test]
    fn plain_text_is_one_line_one_span_one_segment() {
        let lines = parse("main\n");
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].text, "main");
        assert_eq!(
            lines[0].spans,
            vec![Span {
                text: "main".into(),
                ..Default::default()
            }]
        );
        assert_eq!(texts(&lines[0]), ["main"]);
    }

    #[test]
    fn blank_lines_are_dropped_and_lines_are_trimmed() {
        let lines = parse("\n  one  \r\n\n \t \ntwo");
        assert_eq!(plain(&lines), "one\ntwo");
        assert!(parse("").is_empty());
        assert!(parse("\x1b[0m\n").is_empty());
    }

    /// The shape of a real two-part status line: a coloured model name, dim
    /// bars, a meter and a cost on one line, a usage meter on the next.
    #[test]
    fn a_real_status_line_keeps_its_colours_and_splits_at_bars() {
        let output = concat!(
            "\x1b[1;38;5;108m● ox\x1b[m\n",
            "\x1b[1;38;2;193;84;45mFable 5.2\x1b[0m \x1b[2m│\x1b[0m ",
            "\x1b[32m━━━━\x1b[0m\x1b[2m──────\x1b[0m \x1b[32m42%\x1b[0m ",
            "\x1b[2m│\x1b[0m \x1b[32m$3.20\x1b[0m\n",
            "\x1b[2mUsage\x1b[0m \x1b[32m━━\x1b[0m\x1b[2m────────\x1b[0m \x1b[32m18%\x1b[0m\n",
        );
        let lines = parse(output);
        assert_eq!(
            plain(&lines),
            "● ox\nFable 5.2 │ ━━━━────── 42% │ $3.20\nUsage ━━──────── 18%"
        );
        assert_eq!(texts(&lines[0]), ["● ox"]);
        assert_eq!(texts(&lines[1]), ["Fable 5.2", "━━━━────── 42%", "$3.20"]);
        assert_eq!(texts(&lines[2]), ["Usage ━━──────── 18%"]);

        assert_eq!(
            lines[0].spans,
            vec![Span {
                text: "● ox".into(),
                fg: Some("#87af87".into()),
                bold: true,
                ..Default::default()
            }]
        );
        let model = &lines[1].segments[0].spans;
        assert_eq!(model.len(), 1);
        assert_eq!(model[0].fg.as_deref(), Some("#c1542d"));
        assert!(model[0].bold);

        let meter = &lines[1].segments[1].spans;
        let summary: Vec<(&str, Option<&str>, bool)> = meter
            .iter()
            .map(|span| (span.text.as_str(), span.fg.as_deref(), span.dim))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("━━━━", Some("green"), false),
                ("──────", None, true),
                (" ", None, false),
                ("42%", Some("green"), false),
            ]
        );
        // The line's own spans still hold the bars, for a client that wants
        // the line whole.
        assert!(lines[1]
            .spans
            .iter()
            .any(|span| span.text == "│" && span.dim));
    }

    #[test]
    fn only_free_standing_bars_and_wide_gaps_separate() {
        let line = |text: &str| parse(text).remove(0);
        assert_eq!(texts(&line("a | b ┃ c ¦ d")), ["a", "b", "c", "d"]);
        assert_eq!(texts(&line("a|b | c")), ["a|b", "c"]);
        assert_eq!(texts(&line("| lead | trail |")), ["lead", "trail"]);
        assert_eq!(
            texts(&line("● ox  3 discussions · 1 plan  ● rec")),
            ["● ox", "3 discussions · 1 plan", "● rec"]
        );
        assert_eq!(texts(&line("one two three")), ["one two three"]);
        assert_eq!(texts(&line("a  |  b")), ["a", "b"]);
        assert_eq!(texts(&line("|")), Vec::<&str>::new());
    }

    #[test]
    fn sgr_codes_set_and_clear_styles() {
        let line = parse(
            "\x1b[1;3;4;9;7mA\x1b[22;23;24;29;27mB\x1b[91;104mC\x1b[39;49mD\x1b[38;5;196mE\x1b[38;5;244mF\x1b[48:2::1:2:3mG",
        )
        .remove(0);
        let spans = &line.spans;
        assert!(
            spans[0].bold
                && spans[0].italic
                && spans[0].underline
                && spans[0].strike
                && spans[0].inverse
        );
        assert_eq!(
            spans[1],
            Span {
                text: "B".into(),
                ..Default::default()
            }
        );
        assert_eq!(spans[2].fg.as_deref(), Some("bright-red"));
        assert_eq!(spans[2].bg.as_deref(), Some("bright-blue"));
        assert_eq!(
            (spans[3].fg.as_deref(), spans[3].bg.as_deref()),
            (None, None)
        );
        assert_eq!(spans[4].fg.as_deref(), Some("#ff0000"));
        assert_eq!(spans[5].fg.as_deref(), Some("#808080"));
        assert_eq!(spans[6].bg.as_deref(), Some("#010203"));
    }

    #[test]
    fn style_carries_across_lines_until_reset() {
        let lines = parse("\x1b[31mred\nstill\x1b[0m\nplain");
        assert_eq!(lines[1].spans[0].fg.as_deref(), Some("red"));
        assert_eq!(lines[2].spans[0].fg, None);
    }

    #[test]
    fn hyperlinks_are_kept_only_for_web_addresses() {
        let lines = parse(concat!(
            "\x1b]8;;https://example.com/pr/1\x07PR 1\x1b]8;;\x07 ",
            "\x1b]8;id=1;file:///etc/passwd\x1b\\file\x1b]8;;\x1b\\ ",
            "\x1b]8;;javascript:alert(1)\x07js\x1b]8;;\x07",
        ));
        let spans = &lines[0].spans;
        assert_eq!(lines[0].text, "PR 1 file js");
        assert_eq!(spans[0].text, "PR 1");
        assert_eq!(spans[0].link.as_deref(), Some("https://example.com/pr/1"));
        assert!(spans[1..].iter().all(|span| span.link.is_none()));
    }

    #[test]
    fn other_escape_sequences_and_controls_never_reach_the_text() {
        let lines = parse("a\x1b[2Kb\x1b[10;20Hc\x1b]0;title\x07d\x07e\x1b(Bf\x08\x1b");
        assert_eq!(lines[0].text, "abcdef");
        assert!(!serde_json::to_string(&lines).unwrap().contains("\\u001b"));
    }
}
