//! File changes between two saved points. Like 2.x diff_with_text, compare
//! meta_tree (one metadata blob per file, including large external files).
//! Never resolve a path from this tree, open Git, or fetch the file contents.
use super::{Connection, Result, Value, json, utc};
use rusqlite::Statement;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, time::Instant};

#[cfg(all(test, windows))]
mod tests;

pub(super) const STALE: &str = "比較する世代を確認できません。履歴を読み直して選び直してください。";
const INCOMPLETE: &str = "変更点を確認するための索引が不完全です。通常版で履歴を確認してください。";
const LIMIT: &str =
    "変更の範囲が広いため、試用版では比較できません。より近い世代を選んでください。";
const DETAIL_LIMIT: usize = 20_000;
const PATH_BYTES: usize = 2 * 1024 * 1024;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    revision: String,
    from: Option<i64>,
    to: i64,
}

struct Point {
    id: String,
    meta: String,
    at: String,
    backup: bool,
}

fn valid_oid(oid: &str) -> bool {
    oid.len() == 40 && oid.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn point(conn: &Connection, generation: i64) -> Result<Point> {
    let mut stmt = conn
        .prepare(
            "SELECT p.content_id, p.captured_at, p.reason, r.files_tree, r.meta_tree, CAST(p.point_id AS TEXT)
         FROM points p LEFT JOIN point_roots r ON p.point_id=r.point_id
         WHERE p.created_generation=?1 LIMIT 2",
        )
        .map_err(|_| INCOMPLETE)?;
    let mut rows = stmt
        .query_map([generation], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })
        .map_err(|_| INCOMPLETE)?;
    let (content, at, reason, files, meta, id) =
        rows.next().ok_or(STALE)?.map_err(|_| INCOMPLETE)?;
    if rows.next().is_some()
        || id.is_empty()
        || id.len() > 256
        || !valid_oid(&files)
        || !valid_oid(&meta)
        || format!("{:x}", Sha256::digest(format!("{files}:{meta}").as_bytes())) != content
    {
        return Err(INCOMPLETE);
    }
    Ok(Point {
        id,
        meta,
        at: utc(&at).ok_or(INCOMPLETE)?,
        backup: reason == "working_backup",
    })
}

fn pair(
    conn: &Connection,
    request: &Request,
    timeline: &Value,
    backups: bool,
) -> Result<(i64, Point, Point)> {
    let to = request.to;
    if timeline["revision"] != request.revision
        || to < 1
        || to > timeline["generation"].as_i64().ok_or(STALE)?
    {
        return Err(STALE);
    }
    let schema: u32 = conn.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('point_roots','tree_entries') AND rootpage>0",
        [], |row| row.get(0)).map_err(|_| INCOMPLETE)?;
    if schema != 2 {
        return Err(INCOMPLETE);
    }
    // A regular point compares with the previous regular point. A working
    // backup compares with the most recent earlier point of either kind.
    let from = match request.from {
        Some(n) if n >= 0 && n < to => n,
        Some(_) => return Err(STALE),
        None => conn.query_row(
            "SELECT max(created_generation) FROM points
             WHERE created_generation >= 0 AND created_generation < ?1 AND (?2 OR reason!='working_backup')",
            rusqlite::params![to,backups], |row| row.get::<_, Option<i64>>(0)
        ).map_err(|_| INCOMPLETE)?.ok_or(STALE)?,
    };
    let before = point(conn, from)?;
    let after = point(conn, to)?;
    if after.backup != backups || (!backups && before.backup) {
        return Err(STALE);
    }
    Ok((from, before, after))
}

// Only the trial worker may open the engine. Resolve the two immutable point
// IDs from the same checked index and generation rules as the file list.
pub(super) fn summary_points(
    conn: &Connection,
    timeline: &Value,
    revision: &str,
    from: i64,
    to: i64,
    backups: bool,
) -> Result<(String, String)> {
    let request = Request {
        revision: revision.to_owned(),
        from: Some(from),
        to,
    };
    let (_, before, after) = pair(conn, &request, timeline, backups)?;
    if before.id == after.id {
        return Err(INCOMPLETE);
    }
    Ok((before.id, after.id))
}

pub(super) fn changes(
    conn: &Connection,
    request: &Request,
    timeline: &Value,
    backups: bool,
) -> Result<Value> {
    let (from, before, after) = pair(conn, request, timeline, backups)?;
    let to = request.to;

    let mut diff = Diff {
        stmt: conn
            .prepare("SELECT name,kind,child_oid FROM tree_entries WHERE tree_oid=?1")
            .map_err(|_| INCOMPLETE)?,
        start: Instant::now(),
        visits: 0,
        bytes: 0,
        paths: 0,
        counts: [0; 3],
        areas: [0; 3],
        entries: Vec::new(),
    };
    diff.walk("", Some(&before.meta), Some(&after.meta), 0)?;
    Ok(json!({
        "from":from, "fromAt":before.at, "fromBackup":before.backup, "to":to, "toAt":after.at,
        "added":diff.counts[0], "changed":diff.counts[1], "deleted":diff.counts[2],
        "assets":diff.areas[0], "packages":diff.areas[1], "settings":diff.areas[2],
        "entries":diff.entries
    }))
}

#[derive(PartialEq)]
struct Entry {
    dir: bool,
    oid: String,
}
type Tree = BTreeMap<String, Entry>;

// A missing subtree must never look like a mass deletion. Recreate Git's
// canonical tree record from the published index and check its object ID.
// Git orders a directory as though its name ended in '/', before encoding it.
fn tree_id(tree: &Tree) -> Result<String> {
    let mut sorted: Vec<_> = tree.iter().collect();
    let order = |name: &str, dir: bool| {
        let mut bytes = name.as_bytes().to_vec();
        if dir {
            bytes.push(b'/');
        }
        bytes
    };
    sorted.sort_by_cached_key(|(name, entry)| order(name, entry.dir));
    let length: usize = sorted
        .iter()
        .map(|(name, e)| name.len() + if e.dir { 27 } else { 28 })
        .sum();
    let mut raw = format!("tree {length}\0").into_bytes();
    raw.reserve(length);
    for (name, entry) in sorted {
        raw.extend_from_slice(if entry.dir { b"40000 " } else { b"100644 " });
        raw.extend_from_slice(name.as_bytes());
        raw.push(0);
        for i in (0..40).step_by(2) {
            raw.push(u8::from_str_radix(&entry.oid[i..i + 2], 16).map_err(|_| INCOMPLETE)?);
        }
    }
    object_id(&raw)
}

#[cfg(windows)]
fn object_id(raw: &[u8]) -> Result<String> {
    use windows_sys::Win32::Security::Cryptography::{BCRYPT_SHA1_ALG_HANDLE, BCryptHash};
    let mut output = [0u8; 20];
    let len = u32::try_from(raw.len()).map_err(|_| LIMIT)?;
    // SAFETY: the input and 20-byte output live throughout this synchronous
    // Windows call. The built-in Git object-ID algorithm requires no key.
    let status = unsafe {
        BCryptHash(
            BCRYPT_SHA1_ALG_HANDLE,
            std::ptr::null(),
            0,
            raw.as_ptr(),
            len,
            output.as_mut_ptr(),
            output.len() as u32,
        )
    };
    if status != 0 {
        return Err(INCOMPLETE);
    }
    Ok(output.iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(not(windows))]
fn object_id(_: &[u8]) -> Result<String> {
    Err(INCOMPLETE)
}

struct Diff<'a> {
    stmt: Statement<'a>,
    start: Instant,
    visits: usize,
    bytes: usize,
    paths: usize,
    counts: [usize; 3],
    areas: [usize; 3],
    entries: Vec<Value>,
}

impl Diff<'_> {
    fn tree(&mut self, oid: Option<&str>) -> Result<Tree> {
        let mut tree = Tree::new();
        let Some(oid) = oid else { return Ok(tree) };
        let mut rows = self.stmt.query([oid]).map_err(|_| INCOMPLETE)?;
        while let Some(row) = rows.next().map_err(|_| INCOMPLETE)? {
            let field = |index: usize| {
                row.get_ref(index)
                    .ok()
                    .and_then(|v| v.as_str().ok())
                    .ok_or(INCOMPLETE)
            };
            let name = field(0)?;
            let child = field(2)?;
            let dir = match field(1)? {
                "tree" => true,
                "blob" => false,
                _ => return Err(INCOMPLETE),
            };
            if !valid_oid(child)
                || name.len() > 1024
                || matches!(name, "" | "." | "..")
                || name
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '/' | '\\' | ':'))
            {
                return Err(INCOMPLETE);
            }
            self.visits += 1;
            self.bytes += name.len() + 40;
            if self.visits > 500_000
                || self.bytes > 32 * 1024 * 1024
                || self.start.elapsed().as_secs() >= 15
            {
                return Err(LIMIT);
            }
            if tree
                .insert(
                    name.to_owned(),
                    Entry {
                        dir,
                        oid: child.to_owned(),
                    },
                )
                .is_some()
            {
                return Err(INCOMPLETE);
            }
        }
        if tree_id(&tree)? != oid {
            return Err(INCOMPLETE);
        }
        Ok(tree)
    }

    fn walk(
        &mut self,
        prefix: &str,
        left: Option<&str>,
        right: Option<&str>,
        depth: usize,
    ) -> Result<()> {
        if left == right {
            return Ok(());
        }
        if depth >= 96 {
            return Err(LIMIT);
        }
        let before = self.tree(left)?;
        let mut after = self.tree(right)?;
        for (name, entry) in before {
            let other = after.remove(&name);
            if Some(&entry) != other.as_ref() {
                self.visit(prefix, &name, Some(entry), other, depth)?;
            }
        }
        for (name, entry) in after {
            self.visit(prefix, &name, None, Some(entry), depth)?;
        }
        Ok(())
    }

    fn visit(
        &mut self,
        prefix: &str,
        name: &str,
        left: Option<Entry>,
        right: Option<Entry>,
        depth: usize,
    ) -> Result<()> {
        let path = if prefix.is_empty() {
            name.to_owned()
        } else {
            format!("{prefix}/{name}")
        };
        if path.len() > 4096 {
            return Err(LIMIT);
        }
        let a = left.as_ref();
        let b = right.as_ref();
        let change = match (a.is_some_and(|e| !e.dir), b.is_some_and(|e| !e.dir)) {
            (false, true) => Some(0),
            (true, true) => Some(1),
            (true, false) => Some(2),
            (false, false) => None,
        };
        if let Some(i) = change {
            let area = match path.split_once('/').map(|(area, _)| area) {
                Some("Assets") => 0,
                Some("Packages") => 1,
                Some("ProjectSettings") => 2,
                _ => return Err(INCOMPLETE),
            };
            self.counts[i] += 1;
            self.areas[area] += 1;
            self.paths += path.len();
            if self.entries.len() < DETAIL_LIMIT && self.paths <= PATH_BYTES {
                self.entries
                    .push(json!({"path":path, "change":(["added","changed","deleted"][i])}));
            }
        }
        // A file may become a folder (or vice versa). Keep both the file
        // change and all of the affected descendants in that case.
        self.walk(
            &path,
            a.filter(|e| e.dir).map(|e| e.oid.as_str()),
            b.filter(|e| e.dir).map(|e| e.oid.as_str()),
            depth + 1,
        )
    }
}
