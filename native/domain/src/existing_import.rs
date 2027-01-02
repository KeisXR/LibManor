//! Inspect existing packages, validate the user's choice and record a verified
//! destination. The caller owns the live library settings, file placement and
//! protection of project directories. Preview rows never expose registered paths.
use crate::{local_files::without_verbatim_prefix, scan, storage::Sql};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    booth_id: String,
    title: String,
    variation: String,
    filename: String,
    size_bytes: Option<u64>,
    registered: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp: Option<String>,
    pub path: String,
    pub filename: String,
    pub size: u64,
    pub choices: Vec<Choice>,
    pub status: String,
}
#[derive(Serialize)]
pub struct Preview {
    pub entries: Vec<Entry>,
    pub truncated: bool,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    #[serde(default)]
    pub stamp: Option<String>,
    pub path: String,
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub size: u64,
}

pub fn catalog(c: &Connection) -> Result<Vec<Choice>, String> {
    let mut stmt = c.prepare(
        "SELECT f.booth_id, p.title, f.variation, f.filename, f.size_bytes, f.local_path IS NOT NULL
         FROM product_files f JOIN products p ON p.booth_id = f.booth_id
         WHERE f.filename != '' AND f.booth_id NOT IN (SELECT booth_id FROM product_exclusions)",
    ).sql()?;
    let rows = stmt
        .query_map([], |r| {
            let size: Option<i64> = r.get(4)?;
            Ok(Choice {
                booth_id: r.get(0)?,
                title: r.get(1)?,
                variation: r.get(2)?,
                filename: r.get(3)?,
                size_bytes: size.and_then(|v| u64::try_from(v).ok()),
                registered: r.get(5)?,
            })
        })
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;
    Ok(rows)
}
// Only remove the browser's space + parenthesized numeric suffix. Version text stays intact.
pub fn browser_name(name: &str) -> Option<String> {
    let path = Path::new(name);
    let stem = path.file_stem()?.to_str()?;
    let (base, suffix) = stem.rsplit_once(" (")?;
    let digits = suffix.strip_suffix(')')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!("{}.{}", base, path.extension()?.to_str()?))
}
pub fn file_stamp(path: &Path) -> Option<String> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    Some(format!("{}:{:?}", meta.len(), meta.modified().ok()?))
}
pub fn preview(rows: Vec<Choice>, root: &Path) -> Result<Preview, String> {
    let root = checked_root(root)?;
    let outcome = scan::scan_import_packages(&root)?;
    let mut names: HashMap<String, Vec<Choice>> = HashMap::new();
    for row in rows {
        names.entry(row.filename.clone()).or_default().push(row);
    }
    let mut entries = Vec::new();
    for e in outcome.entries.into_iter().filter(|e| !e.is_dir) {
        let exact = names.get(&e.filename);
        let choices = exact
            .or_else(|| browser_name(&e.filename).and_then(|n| names.get(&n)))
            .cloned()
            .unwrap_or_default();
        let status = if choices.is_empty() {
            "unmatched"
        } else if choices.iter().all(|c| c.registered) {
            "registered"
        } else if exact.is_some() && choices.len() == 1 && compatible(&choices[0], e.size) {
            "matched"
        } else {
            "review"
        };
        entries.push(Entry {
            stamp: if choices.is_empty() {
                None
            } else {
                file_stamp(Path::new(&e.path))
            },
            path: e.path,
            filename: e.filename,
            size: e.size,
            choices,
            status: status.into(),
        });
    }
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(Preview {
        entries,
        truncated: outcome.truncated,
    })
}
fn compatible(c: &Choice, size: u64) -> bool {
    !c.registered && c.size_bytes.is_none_or(|n| n == size)
}
pub fn checked_root(root: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute() || root.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("親ディレクトリを含まない絶対パスを選んでください".into());
    }
    scan::validate_scan_root(root)?;
    root.canonicalize()
        .map_err(|_| "フォルダを確認できません".into())
}
pub fn source(root: &Path, s: &Selection) -> Result<PathBuf, String> {
    let path = Path::new(&s.path);
    if !scan::is_import_package(path) || !scan::is_import_package(Path::new(&s.filename)) {
        return Err("ZIP・7z・RAR・Unitypackage・OBJ・EXR・HDR・MP4 を選んでください".into());
    }
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "取り込み元の外にあるファイルです")?;
    let mut current = root.to_path_buf();
    for part in relative.components() {
        if !matches!(part, Component::Normal(_)) {
            return Err("ファイルの場所が不正です".into());
        }
        current.push(part);
        if std::fs::symlink_metadata(&current)
            .map_err(|_| "ファイルを確認できません")?
            .file_type()
            .is_symlink()
        {
            return Err("リンクは取り込めません".into());
        }
    }
    let meta = std::fs::metadata(&current).map_err(|_| "ファイルを確認できません")?;
    if !meta.is_file() || meta.len() != s.size {
        return Err("ファイルが変更されました。再度調べてください".into());
    }
    let disk_name = current.file_name().and_then(|v| v.to_str()).unwrap_or("");
    if disk_name != s.filename && browser_name(disk_name).as_deref() != Some(s.filename.as_str()) {
        return Err("配布ファイル名と一致しません".into());
    }
    Ok(current)
}
pub fn validate(rows: &[Choice], s: &Selection) -> Result<(), String> {
    if !rows.iter().any(|c| {
        c.booth_id == s.booth_id
            && c.variation == s.variation
            && c.filename == s.filename
            && c.size_bytes.is_none_or(|n| n == s.size)
    }) {
        return Err("候補またはサイズが変わりました。再度調べてください".into());
    }
    Ok(())
}
/// `moved_from` は移動したときの元の場所。その場所の古い記録を消す（もうファイルが無いため）。
pub fn record(
    c: &mut Connection,
    s: &Selection,
    path: &Path,
    moved_from: Option<&Path>,
) -> Result<(), String> {
    let tx = c.transaction().sql()?;
    validate(&catalog(&tx)?, s)?;
    let path = without_verbatim_prefix(path).display().to_string();
    let linked: Option<(Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT linked_product_id, link_source FROM local_files WHERE path=?1",
            [&path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .sql()?;
    if linked.is_some_and(|(id, source)| {
        id.is_some_and(|id| id != s.booth_id) && source.as_deref() != Some("auto")
    }) {
        return Err("別の商品への登録を保持しました".into());
    }
    let existing: Option<String> = tx.query_row(
        "SELECT local_path FROM product_files WHERE booth_id=?1 AND variation=?2 AND filename=?3",
        params![s.booth_id,s.variation,s.filename],|r|r.get(0),
    ).sql()?;
    // Do not replace a different registered path, even when its disk is temporarily unavailable.
    if existing.as_deref().is_some_and(|p| p != path) {
        return Err("登録済みの保存先を保持しました".into());
    }
    tx.execute(
        "UPDATE product_files SET downloaded=1,local_path=?1 WHERE booth_id=?2 AND variation=?3 AND filename=?4",
        params![path,s.booth_id,s.variation,s.filename],
    ).sql()?;
    let filename = Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("ファイル名を確認できません")?;
    tx.execute(
        "INSERT INTO local_files(path,filename,size,linked_product_id,candidate_product_id,match_score,link_source,scanned_at)
         VALUES(?1,?2,?3,?4,?4,1,'manual',datetime('now'))
         ON CONFLICT(path) DO UPDATE SET filename=excluded.filename,size=excluded.size,linked_product_id=excluded.linked_product_id,
             candidate_product_id=excluded.candidate_product_id,match_score=1,link_source='manual'",
        params![path,filename,s.size as i64,s.booth_id],
    ).sql()?;
    if let Some(old) = moved_from {
        let old = without_verbatim_prefix(old).display().to_string();
        if old != path {
            tx.execute("DELETE FROM local_files WHERE path=?1", [&old])
                .sql()?;
        }
    }
    tx.commit().sql()
}

/// A disconnected drive still owns its registration. Recheck before doing any I/O.
pub fn validate_unregistered(rows: &[Choice], s: &Selection) -> Result<(), String> {
    validate(rows, s)?;
    if rows.iter().any(|row| {
        row.booth_id == s.booth_id
            && row.variation == s.variation
            && row.filename == s.filename
            && row.registered
    }) {
        return Err("登録済みの保存先を保持しました".into());
    }
    Ok(())
}
