use crate::normalize::{is_cjk, nfkc};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

const ASCII_STOP: &[&str] = &[
    "model",
    "models",
    "original",
    "avatar",
    "avatars",
    "outfit",
    "outfits",
    "hair",
    "dress",
    "body",
    "base",
    "texture",
    "textures",
    "unity",
    "asset",
    "assets",
    "download",
    "downloads",
    "package",
    "file",
    "data",
    "booth",
    "vrchat",
    "free",
    "sale",
    "ver",
    "version",
    "set",
    "pack",
    "fbx",
    "vrm",
    "psd",
    "blend",
    "prefab",
    "quest",
];

/// A full scan sees many files for the same catalog. Build one inverted
/// index of normalized title bigrams and look up digit runs independently.
pub struct FileMatcher<'a> {
    products: Vec<Title<'a>>,
    by_id: HashMap<&'a str, usize>,
    postings: HashMap<(char, char), Vec<(usize, usize)>>,
}

struct Title<'a> {
    id: &'a str,
    compact: String,
    length: usize,
    tokens: Vec<String>,
}

#[derive(Debug, Default, PartialEq)]
pub struct FileMatch<'a> {
    pub linked: Option<&'a str>,
    pub candidate: Option<&'a str>,
    pub score: f64,
}

// A digit run cannot match a shorter ID within a longer numeric string.
// Read it before discarding extensions, version numbers or punctuation.
fn ids_in(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !c.is_ascii_digit())
        .filter(|part| part.len() >= 5)
}

pub fn mentions_excluded(labels: &[String], excluded: &HashSet<String>) -> bool {
    !excluded.is_empty()
        && labels
            .iter()
            .any(|label| ids_in(&nfkc(label)).any(|id| excluded.contains(id)))
}

pub fn booth_id_in_path(path: &str, ids: &HashSet<String>) -> Option<String> {
    let parts: Vec<_> = path
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .collect();
    let dirs = if parts.len() > 1 {
        &parts[..parts.len() - 1]
    } else {
        &parts[..]
    };
    if let Some(id) = dirs.iter().rev().find(|part| ids.contains(**part)) {
        return Some((*id).to_owned());
    }
    let normalized = nfkc(path);
    let mut matches = ids_in(&normalized).filter(|id| ids.contains(*id));
    let first = matches.next()?;
    matches.all(|id| id == first).then(|| first.to_owned())
}

fn grams(text: &str) -> HashMap<(char, char), usize> {
    let mut counts = HashMap::new();
    for pair in text.chars().zip(text.chars().skip(1)) {
        *counts.entry(pair).or_default() += 1;
    }
    counts
}

impl<'a> FileMatcher<'a> {
    /// The order is the product query's order. It breaks ties for both
    /// automatic links and the (last equal) unlinked suggestion.
    pub fn new<'t>(items: impl IntoIterator<Item = (&'a str, &'t str)>) -> Self {
        let mut index = Self {
            products: Vec::new(),
            by_id: HashMap::new(),
            postings: HashMap::new(),
        };
        for (id, title) in items {
            let pos = index.products.len();
            let spaced = normalize_match_text(title);
            let compact = compact(&spaced);
            let length = compact.chars().count();
            index.by_id.insert(id, pos);
            if length >= 4 {
                for (pair, count) in grams(&compact) {
                    index.postings.entry(pair).or_default().push((pos, count));
                }
            }
            index.products.push(Title {
                id,
                compact,
                length,
                tokens: significant_ascii_tokens(&spaced),
            });
        }
        index
    }

    pub fn match_labels(&self, labels: &[String]) -> FileMatch<'a> {
        let mut scores: HashMap<usize, (f64, bool)> = HashMap::new();
        for label in labels {
            // Keep the first maximum across the filename and parent folder.
            // An equal later ID must not undo an earlier ambiguity.
            for id in ids_in(&nfkc(label)) {
                if let Some(&pos) = self.by_id.get(id) {
                    let best = scores.entry(pos).or_default();
                    if best.0 < 1.0 {
                        *best = (1.0, true);
                    }
                }
            }
            let spaced = normalize_match_text(label);
            let file = compact(&spaced);
            let length = file.chars().count();
            if length < 4 {
                continue;
            }
            // Containment and significant ASCII tokens both require at least
            // four characters. Every positive non-ID score shares a bigram.
            let mut overlaps: HashMap<usize, usize> = HashMap::new();
            for (gram, count) in grams(&file) {
                if let Some(postings) = self.postings.get(&gram) {
                    for &(pos, copies) in postings {
                        *overlaps.entry(pos).or_default() += copies.min(count);
                    }
                }
            }
            let tokens: HashSet<_> = spaced.split_whitespace().filter_map(ascii_token).collect();
            for (pos, overlap) in overlaps {
                let title = &self.products[pos];
                let mut score = 2.0 * overlap as f64 / (length + title.length - 2) as f64;
                if file.contains(&title.compact) {
                    score = score.max(0.94);
                }
                if length >= 6 && title.compact.contains(&file) {
                    score = score.max(0.86);
                }
                if title.tokens.iter().any(|t| tokens.contains(t)) {
                    score = score.max(0.90);
                }
                let best = scores.entry(pos).or_default();
                if score > best.0 {
                    *best = (score, false);
                }
            }
        }
        let mut rows: Vec<_> = scores.into_iter().collect();
        rows.sort_unstable_by(|(i, a), (j, b)| b.0.total_cmp(&a.0).then(i.cmp(j)));
        let Some(&(first, (score, id_hit))) = rows.first() else {
            return FileMatch::default();
        };
        let second = rows.get(1).map_or(0.0, |(_, (value, _))| *value);
        let linked = (score >= 0.85 && (id_hit || score - second >= 0.04))
            .then_some(self.products[first].id);
        let candidate = linked.or_else(|| {
            if score < 0.5 {
                return None;
            }
            let last = rows.partition_point(|(_, (s, _))| *s == score) - 1;
            Some(self.products[rows[last].0].id)
        });
        FileMatch {
            linked,
            candidate,
            score,
        }
    }
}

fn normalize_match_text(input: &str) -> String {
    let mut text = nfkc(input).to_lowercase();
    if let Some(index) = text.rfind('.') {
        let extension = &text[index + 1..];
        if (1..=12).contains(&extension.len())
            && extension.chars().all(|ch| ch.is_ascii_alphanumeric())
        {
            text.truncate(index);
        }
    }
    for noise in [
        "オリジナル3dモデル",
        "unitypackage",
        "vrchat",
        "booth",
        "対応",
        "専用",
        "向け",
    ] {
        text = text.replace(noise, " ");
    }
    static VER: OnceLock<Regex> = OnceLock::new();
    let ver = VER.get_or_init(|| Regex::new(r"(?i)ver\.?\s*\d+(?:\.\d+)*").unwrap());
    text = ver.replace_all(&text, " ").to_string();

    let mut spaced = String::new();
    for ch in text.chars() {
        if ch.is_whitespace() || (!ch.is_alphanumeric() && !is_cjk(ch)) {
            spaced.push(' ');
        } else {
            spaced.push(ch);
        }
    }
    spaced.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn compact(input: &str) -> String {
    input.chars().filter(|ch| !ch.is_whitespace()).collect()
}

fn significant_ascii_tokens(input: &str) -> Vec<String> {
    input
        .split_whitespace()
        .filter_map(ascii_token)
        .filter(|token| token.len() >= 4 && !ASCII_STOP.contains(&token.as_str()))
        .collect()
}

fn ascii_token(token: &str) -> Option<String> {
    let trimmed = token
        .trim_matches(|ch: char| !ch.is_ascii_alphanumeric())
        .to_lowercase();
    if trimmed.len() >= 3 && trimmed.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        Some(trimmed)
    } else {
        None
    }
}

#[cfg(test)]
mod tests;
