//! 構文エラーの周辺のみ再解析。元の所見を残し、分岐の全候補が読めた場合だけ完了。
use super::*;
use std::ops::Range;

const MAX_PASSES: usize = 9;
const MAX_DEPTH: usize = 3;

pub(super) fn inspect(
    parser: &mut Parser,
    source: &str,
    out: &mut Analysis,
    path: &str,
    stop: &dyn Fn() -> bool,
) -> bool {
    let mut pending = vec![(std::borrow::Cow::Borrowed(source), 0)];
    let mut budget = MAX_NODES;
    let mut passes = 0;
    let mut complete = true;
    let mut seen = std::collections::HashSet::new();
    while let Some((s, depth)) = pending.pop() {
        if passes >= MAX_PASSES || budget == 0 || stop() {
            parser.reset();
            return false;
        }
        passes += 1;
        let mut progress = |_: &tree_sitter::ParseState| {
            if stop() {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        };
        let options = ParseOptions::new().progress_callback(&mut progress);
        let Some(tree) = parser.parse_with_options(
            &mut |i, _| s.as_bytes().get(i..).unwrap_or_default(),
            None,
            Some(options),
        ) else {
            parser.reset();
            return false;
        };
        let root = tree.root_node();
        let mut scan = Scan::default();
        let ok = scan.walk(root, &s, stop, &mut budget);
        let errors = std::mem::take(&mut scan.errors);
        let incomplete = scan.incomplete;
        // 同一ファイル・同一行・同一規則の所見を再解析の回数だけ数えない。
        scan.report(out, path, &mut seen);
        if stop() {
            parser.reset();
            return false;
        }
        if !root.has_error() {
            complete &= ok && !incomplete;
            continue;
        }
        if depth >= MAX_DEPTH || errors.is_empty() || budget == 0 {
            complete = false;
            continue;
        }
        let Some(variants) = alternatives(&s, &errors) else {
            complete = false;
            continue;
        };
        if pending.len() + passes + variants.len() > MAX_PASSES {
            return false;
        }
        for v in variants {
            pending.push((std::borrow::Cow::Owned(v), depth + 1));
        }
    }
    complete
}

// ディレクティブや識別子を文字列・コメントから拾わない。曖昧な場合は復旧を断念。
fn mask(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut view = b.to_vec();
    let mut i = 0;
    while i < b.len() {
        let start = i;
        if b[i..].starts_with(b"//") {
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
        } else if b[i..].starts_with(b"/*") {
            i += 2;
            while i < b.len() && !b[i..].starts_with(b"*/") {
                i += 1;
            }
            if i >= b.len() {
                return None;
            }
            i += 2;
        } else if matches!(b[i], b'"' | b'\'') {
            let quote = b[i];
            if b[i..].starts_with(b"\"\"\"") {
                return None;
            }
            let verbatim = quote == b'"' && (b[..i].ends_with(b"@") || b[..i].ends_with(b"@$"));
            i += 1;
            loop {
                let c = *b.get(i)?;
                i += 1;
                if c == quote {
                    if verbatim && b.get(i) == Some(&quote) {
                        i += 1;
                    } else {
                        break;
                    }
                } else if !verbatim {
                    if c == b'\n' || c == b'\r' {
                        return None;
                    }
                    if c == b'\\' {
                        i += 1;
                    }
                }
            }
        } else {
            i += 1;
            continue;
        }
        blank(&mut view[start..i]);
    }
    String::from_utf8(view).ok()
}

fn blank(bytes: &mut [u8]) {
    for v in bytes {
        if !matches!(*v, b'\r' | b'\n') {
            *v = b' ';
        }
    }
}

struct Block {
    first: usize,
    start: usize,
    arms: Vec<Range<usize>>,
    from: usize,
    has_else: bool,
}

fn alternatives(s: &str, errors: &[(usize, usize)]) -> Option<Vec<String>> {
    let view = mask(s)?;
    let mut offset = 0;
    let mut stack = Vec::<Block>::new();
    let mut choice = None;
    let mut best = usize::MAX;
    let mut edits = Vec::new();
    let mut declared = false;
    for (row, line) in view.split_inclusive('\n').enumerate() {
        let at = offset;
        offset += line.len();
        if let Some(rest) = line.trim_start().strip_prefix('#') {
            // マスクした文字列の末尾をディレクティブの行頭と取り違えない。
            if !s[at..offset].trim_start().starts_with('#') {
                return None;
            }
            let directive = rest
                .trim_start()
                .split(|c: char| !c.is_ascii_alphabetic())
                .next()?;
            let condition = rest.trim_start()[directive.len()..].trim();
            match directive {
                "if" | "elif" if condition.is_empty() => return None,
                "else" | "endif" if !condition.is_empty() => return None,
                _ => (),
            }
            match directive {
                "if" => {
                    if stack.len() >= 64 {
                        return None;
                    }
                    stack.push(Block {
                        first: row,
                        start: at,
                        arms: Vec::new(),
                        from: offset,
                        has_else: false,
                    });
                }
                "else" | "elif" => {
                    let b = stack.last_mut()?;
                    if b.has_else || b.arms.len() >= MAX_PASSES {
                        return None;
                    }
                    b.arms.push(b.from..at);
                    b.from = offset;
                    b.has_else = directive == "else";
                }
                "endif" => {
                    let mut b = stack.pop()?;
                    // ファイル全体を包む ERROR より、局所的な欠損・エラーを優先する。
                    let rank = errors
                        .iter()
                        .filter(|&&(a, z)| a <= row + 1 && z + 1 >= b.first)
                        .map(|&(a, z)| (z - a) * 4 + usize::from(a > row || z < b.first))
                        .min()
                        .unwrap_or(usize::MAX);
                    if rank < best {
                        best = rank;
                        b.arms.push(b.from..at);
                        if !b.has_else {
                            b.arms.push(at..at);
                        }
                        choice = Some((b, offset));
                    }
                }
                _ => (),
            }
            continue;
        }
        for (i, _) in line.match_indices("async") {
            let left = &line[..i];
            let right = &line[i + 5..];
            if left.ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == '@') {
                continue;
            }
            if left
                .trim_end()
                .rsplit(|c: char| !c.is_alphanumeric() && c != '_')
                .next()
                == Some("var")
                && right.trim_start().starts_with('=')
            {
                declared = true;
            }
            if right.trim_start().starts_with('.')
                && errors.iter().any(|&(a, z)| a <= row && row <= z)
            {
                if edits.len() >= 64 {
                    return None;
                }
                edits.push(at + i);
            }
        }
    }
    if !stack.is_empty() {
        return None;
    }
    if declared && !edits.is_empty() {
        let mut patched = s.to_owned();
        for pos in edits.into_iter().rev() {
            patched.insert(pos, '@');
        }
        return Some(vec![patched]);
    }
    let (b, end) = choice?;
    if b.arms.len() > MAX_PASSES {
        return None;
    }
    b.arms
        .into_iter()
        .map(|arm| {
            let mut bytes = s.as_bytes().to_vec();
            blank(&mut bytes[b.start..arm.start]);
            blank(&mut bytes[arm.end..end]);
            String::from_utf8(bytes).ok()
        })
        .collect()
}
