use crate::{AppState, db, library_files};
#[cfg(test)]
use libmanor_domain::existing_import::validate;
pub use libmanor_domain::existing_import::{Preview, Selection, browser_name, catalog, preview};
use libmanor_domain::existing_import::{
    checked_root, file_stamp, record, source, validate_unregistered,
};
use libmanor_domain::storage::Sql;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::Path};
use tauri::{AppHandle, Manager};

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
    // Only the native host can request these transient snapshots. Never
    // expose local destinations in the ordinary web registration response.
    #[serde(skip)]
    pub(crate) placements: Vec<Placement>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Placement {
    booth_id: String,
    filename: String,
    variation: String,
    path: String,
    stamp: String,
}
// A different variation or product can have the same distribution filename.
// Even an absent destination can belong to another edition. Only moves
// remove the source, so a registered source still permits copying.
fn check_placement_links(
    c: &Connection,
    moved_from: Option<&Path>,
    dest: &Path,
    booth_id: &str,
) -> Result<(), String> {
    let source = moved_from.map(library_files::without_verbatim_prefix);
    let dest = library_files::without_verbatim_prefix(dest);
    let mut stmt = c
        .prepare(
            "SELECT local_path FROM product_files WHERE local_path IS NOT NULL
         UNION ALL
         SELECT path FROM local_files WHERE linked_product_id <> ?1
           AND COALESCE(link_source, '') <> 'auto'",
        )
        .sql()?;
    let paths = stmt
        .query_map([booth_id], |row| row.get::<_, String>(0))
        .sql()?;
    for path in paths {
        let linked = library_files::without_verbatim_prefix(Path::new(&path.sql()?));
        if source
            .as_ref()
            .is_some_and(|p| library_files::same_path(p, &linked))
        {
            return Err("登録済みのファイルは移動できません。元の場所に残すには「ライブラリへコピー」を選んでください".into());
        }
        if library_files::same_path(&dest, &linked) {
            return Err(if source.is_some() {
                "移動先は別のファイルの保存先として登録済みです。元のファイルは移動していません"
            } else {
                "コピー先は別のファイルの保存先として登録済みです。コピーしていません"
            }
            .into());
        }
    }
    Ok(())
}

pub fn register(
    app: &AppHandle,
    root: &Path,
    selections: Vec<Selection>,
    mode: Mode,
    confirmed_folder: Option<&str>,
) -> Result<Report, String> {
    static BUSY: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _busy = BUSY.try_lock().map_err(|_| "別の取り込みを実行中です")?;
    register_with_db(
        &app.state::<AppState>().db,
        root,
        selections,
        mode,
        confirmed_folder,
    )
}

fn register_with_db(
    database: &std::sync::Mutex<Connection>,
    root: &Path,
    selections: Vec<Selection>,
    mode: Mode,
    confirmed_folder: Option<&str>,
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
    // Native moves and copies with receipts pin the chosen folder and
    // require a stamp for each source before touching the first file.
    let confirmed_root = if let Some(folder) = confirmed_folder {
        if !to_library || folder != library {
            return Err("保存先が変更されました。ライブラリを確認してください".into());
        }
        if selections.is_empty()
            || selections
                .iter()
                .any(|s| s.stamp.as_deref().is_none_or(str::is_empty))
        {
            return Err("取り込むファイルを再度調べてください".into());
        }
        let dest = checked_root(Path::new(folder))?;
        if dest.ancestors().any(crate::unity_projects::is_project_dir) {
            return Err("Unity プロジェクト内にはコピー・移動できません".into());
        }
        Some(dest)
    } else {
        None
    };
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
                if confirmed_root.is_some() && db::settings(&c)?.library_folder != library {
                    return Err("保存先が変更されました。ライブラリを確認してください".into());
                }
                validate_unregistered(&catalog(&c)?, &s)?;
                if to_library {
                    let dest = library_files::library_destination(
                        Path::new(&library),
                        &s.booth_id,
                        &s.filename,
                    )?;
                    let moved_from = (mode == Mode::Move).then_some(source.as_path());
                    check_placement_links(&c, moved_from, &dest, &s.booth_id)?;
                }
            }
            if let Some(dest) = &confirmed_root {
                if mode == Mode::Move {
                    let actual = source
                        .canonicalize()
                        .map_err(|_| "ファイルを確認できません")?;
                    if !actual.starts_with(&root)
                        || !library_files::same_path(&actual, &source)
                        || actual
                            .ancestors()
                            .any(|p| library_files::same_path(p, dest))
                    {
                        return Err("移動元にはライブラリ外のファイルを選んでください".into());
                    }
                    if actual
                        .ancestors()
                        .any(crate::unity_projects::is_project_dir)
                    {
                        return Err("Unity プロジェクト内のファイルは移動できません".into());
                    }
                }
                let parent = dest.join(&s.booth_id);
                if crate::unity_projects::is_project_dir(&parent)
                    || (parent.exists() && parent.canonicalize().as_ref().ok() != Some(&parent))
                {
                    return Err("Unity プロジェクトやリンクを含む場所には保存できません".into());
                }
                if Path::new(&library).canonicalize().as_ref().ok() != Some(dest)
                    || file_stamp(&source) != s.stamp
                {
                    return Err("ファイルまたは保存先が変更されました。再度調べてください".into());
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
                Mode::Move => {
                    let moved = library_files::move_into_library(
                        &source,
                        Path::new(&library),
                        &s.booth_id,
                        &s.filename,
                    )?;
                    if confirmed_root.is_some() {
                        library_files::mark_from_internet(&moved);
                    }
                    moved
                }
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
            record(&mut c, &s, &dest, moved_from)?;
            Ok::<_, String>(dest)
        })();
        match result {
            Ok(dest) => {
                report.registered += 1;
                if confirmed_root.is_some()
                    && let Some(stamp) = file_stamp(&dest)
                {
                    report.placements.push(Placement {
                        booth_id: s.booth_id,
                        filename: s.filename,
                        variation: s.variation,
                        path: library_files::without_verbatim_prefix(&dest)
                            .display()
                            .to_string(),
                        stamp,
                    });
                }
            }
            Err(e) => report.errors.push(format!("{}: {e}", s.filename)),
        }
    }
    if !report.errors.is_empty() || report.placements.len() != report.registered {
        report.placements.clear();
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
            stamp: None,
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
    fn copy_keeps_a_missing_destination_reserved_for_another_edition() {
        let (dir, c) = fixture();
        let library = tempfile::tempdir().unwrap();
        let folder = library.path().to_str().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut s = selection(&root);
        s.stamp = file_stamp(Path::new(&s.path));
        s.variation = "青".into();
        let dest = library.path().join(&s.booth_id).join(&s.filename);
        c.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('library_folder',?1)",
            [folder],
        )
        .unwrap();
        c.execute(
            "UPDATE product_files SET variation='赤',local_path=?1 WHERE booth_id='123456'",
            [dest.to_str().unwrap()],
        )
        .unwrap();
        c.execute("INSERT INTO product_files(booth_id,variation,filename,size_bytes) VALUES('123456','青','outfit_v1.zip',4)", []).unwrap();
        let db = std::sync::Mutex::new(c);
        for confirmed in [None, Some(folder)] {
            let result =
                register_with_db(&db, &root, vec![s.clone()], Mode::Copy, confirmed).unwrap();
            assert_eq!(result.registered, 0);
            assert!(
                result.errors[0].contains("コピー先は別"),
                "{:?}",
                result.errors
            );
            assert!(result.placements.is_empty());
            assert!(!dest.exists());
            assert_eq!(std::fs::read(&s.path).unwrap(), b"test");
        }
        // A registered source, in contrast, stays in place during a copy.
        db.lock()
            .unwrap()
            .execute(
                "UPDATE product_files SET local_path=?1 WHERE variation='赤'",
                [&s.path],
            )
            .unwrap();
        let result =
            register_with_db(&db, &root, vec![s.clone()], Mode::Copy, Some(folder)).unwrap();
        assert_eq!(result.registered, 1, "{:?}", result.errors);
        assert!(dest.is_file());
        assert!(Path::new(&s.path).is_file());
    }
    #[test]
    fn placement_receipts_are_bound_to_the_new_file_and_stay_out_of_web_replies() {
        for mode in [Mode::Copy, Mode::Move] {
            let (dir, c) = fixture();
            let library = tempfile::tempdir().unwrap();
            let folder = library.path().to_str().unwrap();
            c.execute(
                "INSERT OR REPLACE INTO settings(key,value) VALUES('library_folder',?1)",
                [folder],
            )
            .unwrap();
            let root = dir.path().canonicalize().unwrap();
            let mut s = selection(&root);
            let db = std::sync::Mutex::new(c);
            let run = |s: Selection| register_with_db(&db, &root, vec![s], mode, Some(folder));
            assert!(run(s.clone()).is_err());
            s.stamp = Some("4:stale".into());
            let stale = run(s.clone()).unwrap();
            assert_eq!(stale.registered, 0);
            assert!(stale.placements.is_empty());
            assert!(!library.path().join("123456").exists());
            s.stamp = file_stamp(Path::new(&s.path));
            let report = run(s.clone()).unwrap();
            assert_eq!(report.registered, 1, "{:?}", report.errors);
            assert_eq!(report.placements.len(), 1);
            let placed = &report.placements[0];
            let path = library.path().join(&s.booth_id).join(&s.filename);
            assert!(library_files::same_path(Path::new(&placed.path), &path));
            assert_eq!(Some(placed.stamp.clone()), file_stamp(&path));
            assert_eq!(placed.filename, s.filename);
            assert_eq!(placed.booth_id, s.booth_id);
            assert_eq!(placed.variation, s.variation);
            assert_eq!(Path::new(&s.path).exists(), mode == Mode::Copy);
            assert_eq!(
                serde_json::to_value(&report).unwrap(),
                serde_json::json!({"registered":1,"errors":[]})
            );
        }
    }
    #[test]
    fn confirmed_move_protects_projects_and_the_library() {
        let (dir, c) = fixture();
        let library = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut s = selection(&root);
        s.stamp = file_stamp(Path::new(&s.path));
        let db = std::sync::Mutex::new(c);
        let run = |folder: &Path| {
            let value = folder.to_str().unwrap();
            db.lock()
                .unwrap()
                .execute(
                    "INSERT OR REPLACE INTO settings(key,value) VALUES('library_folder',?1)",
                    [value],
                )
                .unwrap();
            register_with_db(&db, &root, vec![s.clone()], Mode::Move, Some(value)).unwrap()
        };
        assert!(run(&root).errors[0].contains("ライブラリ外"));
        std::fs::create_dir(root.join("Assets")).unwrap();
        std::fs::create_dir(root.join("ProjectSettings")).unwrap();
        std::fs::write(root.join("ProjectSettings/ProjectVersion.txt"), "test").unwrap();
        assert!(run(library.path()).errors[0].contains("Unity"));
        assert_eq!(std::fs::read(&s.path).unwrap(), b"test");
        assert!(!library.path().join("123456").exists());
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
        let run = || register_with_db(&db, &root, vec![s.clone()], Mode::Move, None).unwrap();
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
