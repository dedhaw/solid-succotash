//! Text search over the files of a worktree ("search in files").
//!
//! The same files the editor's tree shows are searched: what git ignores and
//! `.git` itself are left out, and so is anything the editor could not open
//! (binary, not UTF-8, or over its size cap). A search is bounded three ways,
//! so that a huge tree cannot keep the daemon busy: a cap on matches, a time
//! budget, and it stops when the caller stops waiting for the answer.

#[cfg(test)]
mod tests;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ignore::WalkBuilder;
use regex::{Regex, RegexBuilder};
use workspace_protocol::search::{Match, Results, SearchQuery};

use crate::fs::{paths, MAX_FILE_BYTES};
use crate::{Context, Error, Result};

/// Most matches returned by one search.
pub const MAX_MATCHES: usize = 200;
/// Longest a search runs before answering with what it has.
pub const TIME_BUDGET: Duration = Duration::from_secs(2);
/// Longest query accepted, in bytes.
pub const MAX_QUERY_BYTES: usize = 1000;
/// Longest `text` of a match, in characters (not counting the `…` marks).
pub const MAX_TEXT_CHARS: usize = 200;
/// In a shortened line, how many characters are kept before the match.
const LEAD_CHARS: usize = 40;
/// How much of a file is inspected to decide whether it is binary. The same
/// rule as the editor's (`fs`): a NUL byte in the first 8 KB.
const BINARY_SNIFF_BYTES: usize = 8192;
/// A compiled expression may not grow past this.
const REGEX_SIZE_LIMIT: usize = 4 * 1024 * 1024;

pub struct Service;

impl Service {
    pub fn new(_ctx: Context) -> Self {
        Self
    }

    /// Finds the lines of the worktree's files that match the query.
    ///
    /// Reading files blocks, so the work runs off the async workers. If this
    /// future is dropped (the client went away, or asked for something else),
    /// the search stops at the next file instead of running to the end.
    pub async fn search(&self, query: SearchQuery) -> Result<Results> {
        let cancelled = Arc::new(AtomicBool::new(false));
        let _stop = CancelOnDrop(cancelled.clone());
        let limits = Limits {
            max_matches: MAX_MATCHES,
            deadline: Instant::now() + TIME_BUDGET,
        };
        tokio::task::spawn_blocking(move || search(&query, &limits, &cancelled))
            .await
            .map_err(Error::other)?
    }
}

struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct Limits {
    max_matches: usize,
    deadline: Instant,
}

fn search(query: &SearchQuery, limits: &Limits, cancelled: &AtomicBool) -> Result<Results> {
    let root = paths::canonical_root(&query.root)?;
    if query.q.len() > MAX_QUERY_BYTES {
        return Err(Error::Invalid(format!(
            "the search text is too long: the limit is {MAX_QUERY_BYTES} bytes"
        )));
    }
    let mut results = Results::default();
    if query.q.is_empty() {
        return Ok(results);
    }
    let pattern = compile(query)?;

    let mut walk = WalkBuilder::new(&root);
    // The same view of the worktree as the editor's file tree (`fs::list`).
    walk.follow_links(false)
        // Dotfiles are source too (.github, .env.example); only .git is hidden.
        .hidden(false)
        .ignore(false)
        // The user's global gitignore is not part of the worktree.
        .git_global(false)
        .git_ignore(true)
        .git_exclude(true)
        .parents(true)
        // A stable order: the same search gives the same rows.
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| entry.file_name() != ".git");

    for item in walk.build() {
        if cancelled.load(Ordering::Relaxed) || Instant::now() >= limits.deadline {
            results.truncated = true;
            break;
        }
        // An unreadable entry should not hide the rest of the tree.
        let Ok(item) = item else { continue };
        // Links are not followed, so nothing outside the root is read; FIFOs
        // and devices would block or never end.
        if !item.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let Ok(rel) = item.path().strip_prefix(&root) else {
            continue;
        };
        let Some(content) = read_text(item.path()) else {
            continue;
        };
        // Literal text cannot span lines, so one pass over the whole file
        // says whether any line has it; most files have none. An expression
        // is tried line by line, where `^` and `$` mean what they should.
        if !query.regex && !pattern.is_match(&content) {
            continue;
        }
        let path = paths::to_slash(rel);
        if search_file(&pattern, &path, &content, limits, &mut results) {
            break;
        }
    }
    Ok(results)
}

fn compile(query: &SearchQuery) -> Result<Regex> {
    let pattern = if query.regex {
        query.q.clone()
    } else {
        regex::escape(&query.q)
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!query.case)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map_err(|error| {
            Error::Invalid(format!(
                "{} is not a valid regular expression: {}",
                query.q,
                reason(&error)
            ))
        })
}

/// The one line of a regex error that says what is wrong. Its full text is a
/// drawing of the pattern with a marker under the fault, over several lines.
fn reason(error: &regex::Error) -> String {
    let text = error.to_string();
    let last = text.lines().rev().find(|line| !line.trim().is_empty());
    last.unwrap_or("it could not be read")
        .trim()
        .trim_start_matches("error: ")
        .to_string()
}

/// A file's text, or `None` for a file that is not searched: unreadable, over
/// the editor's size cap, binary, or not UTF-8.
fn read_text(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() as u64 > MAX_FILE_BYTES
        || bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0)
    {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Adds the file's matching lines. True once the cap is reached and another
/// match exists, which ends the whole search.
fn search_file(
    pattern: &Regex,
    path: &str,
    content: &str,
    limits: &Limits,
    results: &mut Results,
) -> bool {
    for (index, line) in content.lines().enumerate() {
        let Some(found) = pattern.find(line) else {
            continue;
        };
        if results.matches.len() >= limits.max_matches {
            results.truncated = true;
            return true;
        }
        results.matches.push(Match {
            path: path.to_string(),
            line: index as u64 + 1,
            column: line[..found.start()].chars().count() as u64 + 1,
            text: excerpt(line, found.start()),
        });
    }
    false
}

/// The line as shown in a result row: without its indentation, and when it is
/// long (a minified file), only the part around the match.
fn excerpt(line: &str, match_start: usize) -> String {
    let trimmed = line.trim();
    if trimmed.chars().count() <= MAX_TEXT_CHARS {
        return trimmed.to_string();
    }
    let indent = line.len() - line.trim_start().len();
    let before = trimmed[..match_start.saturating_sub(indent).min(trimmed.len())]
        .chars()
        .count();
    // Start at the beginning while the match still shows; otherwise a little
    // before the match.
    let skip = if before + LEAD_CHARS < MAX_TEXT_CHARS {
        0
    } else {
        before - LEAD_CHARS
    };
    let mut chars = trimmed.chars().skip(skip);
    let mut text = String::new();
    if skip > 0 {
        text.push('…');
    }
    text.extend(chars.by_ref().take(MAX_TEXT_CHARS));
    if chars.next().is_some() {
        text.push('…');
    }
    text
}
