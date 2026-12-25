use crate::{AppState, db, library_files, scan};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    booth_id: String,
    title: String,
    variation: String,
    filename: String,
    size_bytes: Option<u64>,
    registered: bool,
    #[serde(skip)]
    local_path: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    path: String,
    filename: String,
    size: u64,
    choices: Vec<Choice>,
    status: String,
}
#[derive(Serialize)]
pub struct Preview {
    entries: Vec<Entry>,
    truncated: bool,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    path: String,
    booth_id: String,
    variation: String,
    filename: String,
    size: u64,
}
/// 選んだファイルの扱い方。`Register` は元の場所のまま、`Copy` はライブラリへ写して元を残し、
/// `Move` はライブラリへ移して元の場所から消す。どれも既存のファイルを上書きしない。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Register,
    Copy,
    Move,
}
#[derive(Serialize, Default)]
pub struct Report {
    registered: usize,
    errors: Vec<String>,
}
fn sql(e: rusqlite::Error) -> String {
    format!("登録情報を処理できません: {e}")
}

pub fn catalog(c: &Connection) -> Result<Vec<Choice>, String> {
    let mut stmt = c.prepare("SELECT f.booth_id,p.title,f.variation,f.filename,f.size_bytes,f.local_path FROM product_files f JOIN products p ON p.booth_id=f.booth_id WHERE f.filename!='' AND f.booth_id NOT IN (SELECT booth_id FROM product_exclusions)").map_err(sql)?;
    let rows = stmt
        .query_map([], |r| {
            let size: Option<i64> = r.get(4)?;
            Ok(Choice {
                booth_id: r.get(0)?,
                title: r.get(1)?,
                variation: r.get(2)?,
                filename: r.get(3)?,
                size_bytes: size.and_then(|v| u64::try_from(v).ok()),
                local_path: r.get(5)?,
                registered: false,
            })
        })
        .map_err(sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(sql)?;
    Ok(rows)
}
// Only remove the browser's space + parenthesized numeric suffix. Version text stays intact.
pub(crate) fn browser_name(name: &str) -> Option<String> {
    let path = Path::new(name);
    let stem = path.file_stem()?.to_str()?;
    let (base, suffix) = stem.rsplit_once(" (")?;
    let digits = suffix.strip_suffix(')')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(format!("{}.{}", base, path.extension()?.to_str()?))
}
pub fn preview(rows: Vec<Choice>, root: &Path) -> Result<Preview, String> {
    let root = checked_root(root)?;
    let outcome = scan::scan_import_packages(&root)?;
    let mut names: HashMap<String, Vec<Choice>> = HashMap::new();
    for mut row in rows {
        row.registered = row.local_path.is_some();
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
fn checked_root(root: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute() || root.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err("親ディレクトリを含まない絶対パスを選んでください".into());
    }
    scan::validate_scan_root(root)?;
    root.canonicalize()
        .map_err(|_| "フォルダを確認できません".into())
}
fn source(root: &Path, s: &Selection) -> Result<PathBuf, String> {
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
        return Err("ファイルが変更されました。再スキャンしてください".into());
    }
    let disk_name = current.file_name().and_then(|v| v.to_str()).unwrap_or("");
    if disk_name != s.filename && browser_name(disk_name).as_deref() != Some(s.filename.as_str()) {
        return Err("配布ファイル名と一致しません".into());
    }
    Ok(current)
}
fn validate(rows: &[Choice], s: &Selection) -> Result<(), String> {
    if !rows.iter().any(|c| {
        c.booth_id == s.booth_id
            && c.variation == s.variation
            && c.filename == s.filename
            && c.size_bytes.is_none_or(|n| n == s.size)
    }) {
        return Err("候補またはサイズが変わりました。再スキャンしてください".into());
    }
    Ok(())
}
/// `moved_from` は移動したときの元の場所。その場所の古い記録を消す（もうファイルが無いため）。
fn record(
    c: &mut Connection,
    s: &Selection,
    path: &Path,
    moved_from: Option<&Path>,
) -> Result<(), String> {
    let tx = c.transaction().map_err(sql)?;
    validate(&catalog(&tx)?, s)?;
    let path = library_files::without_verbatim_prefix(path)
        .display()
        .to_string();
    let linked: Option<(Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT linked_product_id, link_source FROM local_files WHERE path=?1",
            [&path],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(sql)?;
    if linked.is_some_and(|(id, source)| {
        id.is_some_and(|id| id != s.booth_id) && source.as_deref() != Some("auto")
    }) {
        return Err("別の商品への登録を保持しました".into());
    }
    let existing: Option<String>=tx.query_row("SELECT local_path FROM product_files WHERE booth_id=?1 AND variation=?2 AND filename=?3",params![s.booth_id,s.variation,s.filename],|r|r.get(0)).map_err(sql)?;
    // Do not replace a different registered path, even when its disk is temporarily unavailable.
    if existing.as_deref().is_some_and(|p| p != path) {
        return Err("登録済みの保存先を保持しました".into());
    }
    tx.execute("UPDATE product_files SET downloaded=1,local_path=?1 WHERE booth_id=?2 AND variation=?3 AND filename=?4",params![path,s.booth_id,s.variation,s.filename]).map_err(sql)?;
    let filename = Path::new(&path)
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("ファイル名を確認できません")?;
    tx.execute("INSERT INTO local_files(path,filename,size,linked_product_id,candidate_product_id,match_score,link_source,scanned_at) VALUES(?1,?2,?3,?4,?4,1,'manual',datetime('now')) ON CONFLICT(path) DO UPDATE SET filename=excluded.filename,size=excluded.size,linked_product_id=excluded.linked_product_id,candidate_product_id=excluded.candidate_product_id,match_score=1,link_source='manual'",params![path,filename,s.size as i64,s.booth_id]).map_err(sql)?;
    if let Some(old) = moved_from {
        let old = library_files::without_verbatim_prefix(old)
            .display()
            .to_string();
        if old != path {
            tx.execute("DELETE FROM local_files WHERE path=?1", [&old])
                .map_err(sql)?;
        }
    }
    tx.commit().map_err(sql)
}
// A different variation or product can have the same distribution filename.
// Check both ends before moving anything, including records hidden from the catalog.
fn check_move_links(
    c: &Connection,
    source: &Path,
    dest: &Path,
    booth_id: &str,
) -> Result<(), String> {
    let source = library_files::without_verbatim_prefix(source);
    let dest = library_files::without_verbatim_prefix(dest);
    let mut stmt = c
        .prepare(
            "SELECT local_path FROM product_files WHERE local_path IS NOT NULL
         UNION ALL
         SELECT path FROM local_files WHERE linked_product_id <> ?1
           AND COALESCE(link_source, '') <> 'auto'",
        )
        .map_err(sql)?;
    let paths = stmt
        .query_map([booth_id], |row| row.get::<_, String>(0))
        .map_err(sql)?;
    for path in paths {
        let linked = library_files::without_verbatim_prefix(Path::new(&path.map_err(sql)?));
        if library_files::same_path(&source, &linked) {
            return Err("登録済みのファイルは移動できません。元の場所に残すには「ライブラリへコピー」を選んでください".into());
        }
        if library_files::same_path(&dest, &linked) {
            return Err(
                "移動先は別のファイルの保存先として登録済みです。元のファイルは移動していません"
                    .into(),
            );
        }
    }
    Ok(())
}

pub fn register(
    app: &AppHandle,
    root: &Path,
    selections: Vec<Selection>,
    mode: Mode,
) -> Result<Report, String> {
    static BUSY: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _busy = BUSY.try_lock().map_err(|_| "別の取り込みを実行中です")?;
    register_with_db(&app.state::<AppState>().db, root, selections, mode)
}

fn register_with_db(
    database: &std::sync::Mutex<Connection>,
    root: &Path,
    selections: Vec<Selection>,
    mode: Mode,
) -> Result<Report, String> {
    let to_library = mode != Mode::Register;
    let root = checked_root(root)?;
    let library = {
        let c = database.lock().map_err(|_| "登録情報を読めません")?;
        db::settings(&c)?.library_folder
    };
    if to_library && library.is_empty() {
        return Err("設定でライブラリの保存先を選んでください".into());
    }
    let mut report = Report::default();
    let mut targets = HashSet::new();
    let mut paths = HashSet::new();
    for s in selections {
        let result = (|| {
            if !targets.insert((s.booth_id.clone(), s.variation.clone(), s.filename.clone()))
                || !paths.insert(s.path.clone())
            {
                return Err("同じ商品ファイルには1件だけ選択してください".into());
            }
            let source = source(&root, &s)?;
            {
                let c = database.lock().map_err(|_| "登録情報を読めません")?;
                let rows = catalog(&c)?;
                validate(&rows, &s)?;
                if rows.iter().any(|row| {
                    row.booth_id == s.booth_id
                        && row.variation == s.variation
                        && row.filename == s.filename
                        && row.local_path.is_some()
                }) {
                    return Err("登録済みの保存先を保持しました".into());
                }
                if mode == Mode::Move {
                    let dest = library_files::library_destination(
                        Path::new(&library),
                        &s.booth_id,
                        &s.filename,
                    )?;
                    check_move_links(&c, &source, &dest, &s.booth_id)?;
                }
            }
            let dest = match mode {
                Mode::Copy => {
                    // Existing helper writes through a temporary file and never overwrites.
                    if library_files::push_missing_file(
                        &source,
                        Path::new(&library),
                        &s.booth_id,
                        &s.filename,
                    )? != library_files::CopyOutcome::Copied
                    {
                        return Err(
                            "コピー先に同名のファイルがあります。既存ファイルは保持しました".into(),
                        );
                    }
                    library_files::library_destination(
                        Path::new(&library),
                        &s.booth_id,
                        &s.filename,
                    )?
                }
                // Renames (or copies, then removes the source) without replacing anything.
                Mode::Move => library_files::move_into_library(
                    &source,
                    Path::new(&library),
                    &s.booth_id,
                    &s.filename,
                )?,
                Mode::Register => source.clone(),
            };
            let mut c = database.lock().map_err(|_| "登録情報を読めません")?;
            if to_library && db::settings(&c)?.library_folder != library {
                return Err(match mode {
                    Mode::Move => "保存先が変更されました。移動したファイルを確認してください",
                    _ => "保存先が変更されました。コピー済みファイルを確認してください",
                }
                .into());
            }
            let moved_from = (mode == Mode::Move).then_some(source.as_path());
            record(&mut c, &s, &dest, moved_from)
        })();
        match result {
            Ok(()) => report.registered += 1,
            Err(e) => report.errors.push(format!("{}: {e}", s.filename)),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let c = db::open(&dir.path().join("test.sqlite")).unwrap();
        c.execute_batch("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES('123456','衣装','t','t'); INSERT INTO product_files(booth_id,filename,size_bytes) VALUES('123456','outfit_v1.zip',4);").unwrap();
        std::fs::write(dir.path().join("outfit_v1.zip"), b"test").unwrap();
        (dir, c)
    }
    fn selection(root: &Path) -> Selection {
        Selection {
            path: root.join("outfit_v1.zip").display().to_string(),
            booth_id: "123456".into(),
            variation: "".into(),
            filename: "outfit_v1.zip".into(),
            size: 4,
        }
    }
    #[test]
    fn non_packages_cannot_be_submitted_directly() {
        let (dir, _c) = fixture();
        for name in [
            "texture.psd",
            "model.fbx",
            "archive.7z.exe",
            "archive.rar.part",
            "body.vrm",
            "pack.zip.part",
        ] {
            std::fs::write(dir.path().join(name), b"test").unwrap();
            let mut s = selection(dir.path());
            s.path = dir.path().join(name).display().to_string();
            s.filename = name.into();
            assert!(source(dir.path(), &s).is_err());
        }
    }

    #[test]
    fn versions_are_preserved_and_browser_suffix_is_only_a_candidate() {
        assert_eq!(
            browser_name("outfit_v1 (2).zip").as_deref(),
            Some("outfit_v1.zip")
        );
        assert_eq!(browser_name("outfit_v1.zip"), None);
        let (dir, c) = fixture();
        std::fs::rename(
            dir.path().join("outfit_v1.zip"),
            dir.path().join("outfit_v1 (2).zip"),
        )
        .unwrap();
        let p = preview(catalog(&c).unwrap(), dir.path()).unwrap();
        assert_eq!(p.entries[0].status, "review");
        assert_eq!(p.entries[0].choices.len(), 1);
    }
    #[test]
    fn ambiguous_names_require_a_choice_and_size_mismatch_is_rejected() {
        let (dir, c) = fixture();
        c.execute_batch("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES('123457','別の商品','t','t'); INSERT INTO product_files(booth_id,filename) VALUES('123457','outfit_v1.zip');").unwrap();
        let p = preview(catalog(&c).unwrap(), dir.path()).unwrap();
        assert_eq!(p.entries[0].status, "review");
        assert_eq!(p.entries[0].choices.len(), 2);
        assert!(validate(&catalog(&c).unwrap(), &selection(dir.path())).is_ok());
        let mut s = selection(dir.path());
        s.size = 5;
        assert!(validate(&catalog(&c).unwrap(), &s).is_err());
    }
    #[test]
    fn registration_preserves_source_and_manual_links() {
        let (dir, mut c) = fixture();
        let s = selection(dir.path());
        let p = source(dir.path(), &s).unwrap();
        record(&mut c, &s, &p, None).unwrap();
        assert!(p.is_file());
        assert_eq!(
            preview(catalog(&c).unwrap(), dir.path()).unwrap().entries[0].status,
            "registered"
        );
        c.execute_batch("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES('123457','別の商品','t','t'); UPDATE local_files SET linked_product_id='123457';").unwrap();
        assert!(record(&mut c, &s, &p, None).is_err());
    }
    #[test]
    fn explicit_registration_replaces_an_automatic_link() {
        let (dir, mut c) = fixture();
        let s = selection(dir.path());
        let p = source(dir.path(), &s).unwrap();
        c.execute_batch("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES('123457','別の商品','t','t');").unwrap();
        c.execute("INSERT INTO local_files(path,filename,linked_product_id,link_source,scanned_at) VALUES(?1,'outfit_v1.zip','123457','auto','t')",[p.display().to_string()]).unwrap();
        record(&mut c, &s, &p, None).unwrap();
        let link: (String, String) = c
            .query_row(
                "SELECT linked_product_id,link_source FROM local_files WHERE path=?1",
                [p.display().to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(link, ("123456".into(), "manual".into()));
    }
    #[test]
    fn copy_never_overwrites_and_source_stays_present() {
        let (dir, _c) = fixture();
        let library = tempfile::tempdir().unwrap();
        let s = selection(dir.path());
        let path = source(dir.path(), &s).unwrap();
        assert_eq!(
            library_files::push_missing_file(&path, library.path(), &s.booth_id, &s.filename)
                .unwrap(),
            library_files::CopyOutcome::Copied
        );
        let dest =
            library_files::library_destination(library.path(), &s.booth_id, &s.filename).unwrap();
        std::fs::write(&dest, b"existing").unwrap();
        assert_ne!(
            library_files::push_missing_file(&path, library.path(), &s.booth_id, &s.filename)
                .unwrap(),
            library_files::CopyOutcome::Copied
        );
        assert_eq!(std::fs::read(dest).unwrap(), b"existing");
        assert!(path.is_file());
    }
    #[test]
    fn move_keeps_another_products_file_and_link() {
        let (dir, c) = fixture();
        let library = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let s = selection(&root);
        let src = library_files::without_verbatim_prefix(Path::new(&s.path));
        c.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('library_folder',?1)",
            [library.path().display().to_string()],
        )
        .unwrap();
        c.execute_batch("INSERT INTO products(booth_id,title,imported_at,updated_at) VALUES('123457','別の商品','t','t');").unwrap();
        c.execute("INSERT INTO product_files(booth_id,filename,local_path) VALUES('123457','outfit_v1.zip',?1)", [src.display().to_string()]).unwrap();
        let db = std::sync::Mutex::new(c);
        let run = || register_with_db(&db, &root, vec![s.clone()], Mode::Move).unwrap();
        let report = run();
        assert_eq!(report.registered, 0);
        assert!(report.errors[0].contains("登録済み"), "{:?}", report.errors);
        assert!(src.is_file());
        {
            let c = db.lock().unwrap();
            c.execute("DELETE FROM product_files WHERE booth_id='123457'", [])
                .unwrap();
            c.execute("INSERT INTO local_files(path,filename,linked_product_id,link_source,scanned_at) VALUES(?1,'outfit_v1.zip','123457','manual','t')", [src.display().to_string()]).unwrap();
        }
        assert_eq!(run().registered, 0);
        assert!(src.is_file());
        assert!(!library.path().join("123456/outfit_v1.zip").exists());
        let dest = library.path().join("123456/outfit_v1.zip");
        db.lock()
            .unwrap()
            .execute(
                "UPDATE local_files SET path=?1",
                [dest.display().to_string()],
            )
            .unwrap();
        assert_eq!(run().registered, 0);
        assert!(src.is_file());
        assert!(!dest.exists());
        db.lock()
            .unwrap()
            .execute("DELETE FROM local_files", [])
            .unwrap();
        assert_eq!(run().registered, 1);
        assert!(!src.exists());
    }
    #[test]
    fn move_removes_the_source_and_never_overwrites() {
        let (dir, mut c) = fixture();
        let library = tempfile::tempdir().unwrap();
        let s = selection(dir.path());
        let path = source(dir.path(), &s).unwrap();
        c.execute("INSERT INTO local_files(path,filename,linked_product_id,link_source,scanned_at) VALUES(?1,'outfit_v1.zip','123456','auto','t')",[library_files::without_verbatim_prefix(&path).display().to_string()]).unwrap();
        let dest =
            library_files::move_into_library(&path, library.path(), &s.booth_id, &s.filename)
                .unwrap();
        assert!(!path.exists(), "the source is gone after a move");
        assert_eq!(std::fs::read(&dest).unwrap(), b"test");
        record(&mut c, &s, &dest, Some(&path)).unwrap();
        let old: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM local_files WHERE path=?1",
                [library_files::without_verbatim_prefix(&path)
                    .display()
                    .to_string()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old, 0, "the record of the old place is dropped");

        // A file already at the name stays, and so does the source.
        std::fs::write(&path, b"next").unwrap();
        assert!(
            library_files::move_into_library(&path, library.path(), &s.booth_id, &s.filename)
                .is_err()
        );
        assert_eq!(std::fs::read(&dest).unwrap(), b"test");
        assert_eq!(std::fs::read(&path).unwrap(), b"next");
    }
    #[test]
    fn excluded_products_and_changed_source_are_rejected() {
        let (dir, c) = fixture();
        c.execute_batch(
            "INSERT INTO product_exclusions(booth_id,excluded_at) VALUES('123456','t');",
        )
        .unwrap();
        assert!(catalog(&c).unwrap().is_empty());
        let s = selection(dir.path());
        std::fs::write(&s.path, b"changed").unwrap();
        assert!(source(dir.path(), &s).is_err());
    }
}
