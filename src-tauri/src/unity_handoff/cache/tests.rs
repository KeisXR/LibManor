use super::*;
use crate::unity_index::tests::{guid, package};

fn scan(index: &Cache, path: &Path) -> Page {
    let initial = stamp(path).unwrap();
    index
        .scan(path, path, &initial, &|| false, &|_, _| {})
        .unwrap();
    index.page(path, Some(initial), None).unwrap()
}
fn demo() -> Vec<u8> {
    package(&[(guid(1), "Assets/Example.cs", Some(b"class Example {}"))])
}

#[test]
#[ignore = "明示された手元の検査対象を一時索引で計測する。元ファイルは読み取りのみ"]
fn measure_inspection_cache() {
    let (library, paths): (String, Vec<String>) =
        serde_json::from_str(&std::env::var("VRCLIBMAN_MEASURE_PACKAGES").unwrap()).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(store::FILE_NAME);
    let cache = Cache::at(&file).unwrap();
    let start = Instant::now();
    let mut files = Vec::new();
    let mut packages = 0;
    for raw in paths {
        let path = import::allowed_source(&raw, &library, "").unwrap();
        let list = import::list_packages(&path).unwrap();
        let page = scan(&cache, &path);
        if page.state == "empty" {
            continue;
        }
        assert_eq!(page.state, "ready");
        assert_eq!(page.items.len(), list.packages.len());
        packages += page.items.len();
        files.push((
            raw,
            list.packages
                .into_iter()
                .map(|e| e.entry)
                .collect::<Vec<_>>(),
        ));
    }
    assert!(packages > 0);
    drop(cache);
    eprintln!(
        "prefetch packages={packages} ms={} index_bytes={}",
        start.elapsed().as_millis(),
        fs::metadata(&file).unwrap().len()
    );
    let cache = Cache::at(&file).unwrap();
    let mut expected = vec![];
    for use_cache in [false, true] {
        let start = Instant::now();
        let mut results = vec![];
        let mut elapsed = vec![];
        let mut hits = 0;
        for input in &files {
            let begin = Instant::now();
            let batch = prepare_with_index(
                &library,
                "",
                dir.path(),
                "",
                std::slice::from_ref(input),
                Arc::default(),
                None,
                Default::default(),
                use_cache.then_some(&cache),
            )
            .unwrap();
            for (i, item) in batch.items.iter().enumerate() {
                if item.report.action != Action::Stop {
                    batch.verify(i).unwrap();
                }
                results.push((
                    item.file.sha256.clone(),
                    item.report.action,
                    item.report.coverage,
                    item.report.level,
                    item.report.findings.clone(),
                ));
            }
            elapsed.push(begin.elapsed().as_millis());
        }
        elapsed.sort();
        let ms = start.elapsed().as_millis();
        for (digest, ..) in &results {
            if cache.by_digest(digest).is_some() {
                hits += 1;
            }
        }
        eprintln!(
            "cache={use_cache} packages={} reusable={hits} ms={ms} p50={} p95={} max={}",
            results.len(),
            elapsed[elapsed.len() / 2],
            elapsed[elapsed.len() * 95 / 100],
            elapsed.last().unwrap()
        );
        if use_cache {
            for (i, (a, b)) in results.iter().zip(&expected).enumerate() {
                if a != b {
                    eprintln!(
                        "difference item={i} hash={} action={} coverage={} level={} findings={}",
                        a.0 != b.0,
                        a.1 != b.1,
                        a.2 != b.2,
                        a.3 != b.3,
                        a.4 != b.4
                    );
                }
            }
            assert!(results == expected, "再利用前後で検査結果が異なります");
        } else {
            expected = results;
        }
    }
}

#[test]
fn restart_signature_and_rule_scope() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("one.unitypackage");
    let file = dir.path().join(store::FILE_NAME);
    let conn = Connection::open(&file).unwrap();
    conn.execute_batch("CREATE TABLE existing(id); PRAGMA user_version=7;")
        .unwrap();
    drop(conn);
    fs::write(&path, demo()).unwrap();
    let id = scan(&Cache::at(&file).unwrap(), &path).items.remove(0).id;
    let mut cache = Cache::at(&file).unwrap();
    cache
        .conn
        .execute("INSERT INTO existing VALUES(1)", [])
        .unwrap();
    let mut budget = crate::unity_index::MAX_UNPACKED;
    assert_eq!(
        cache.hit(&id, &mut budget, None).unwrap().action,
        Action::Proceed
    );
    assert!(budget < crate::unity_index::MAX_UNPACKED);
    assert!(cache.hit(&id, &mut 0, None).is_none());
    cache.rules.push('x');
    assert!(cache.hit(&id, &mut budget, None).is_none());
    assert_eq!(
        cache.page(&path, stamp(&path), None).unwrap().state,
        "outdated"
    );
    cache.rules.pop();
    cache
        .conn
        .execute("UPDATE inspection_items SET signature=zeroblob(32)", [])
        .unwrap();
    assert!(cache.hit(&id, &mut budget, None).is_none());
    assert!(cache.page(&path, stamp(&path), None).is_err());
}

#[test]
fn same_size_same_time_is_not_authority_and_hit_still_rechecks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("one.unitypackage");
    let cache = Cache::at(&dir.path().join(store::FILE_NAME)).unwrap();
    let bytes = demo();
    fs::write(&path, &bytes).unwrap();
    scan(&cache, &path);
    let initial = stamp(&path);
    let time = fs::metadata(&path).unwrap().modified().unwrap();
    let run = || {
        prepare_with_index(
            dir.path().to_str().unwrap(),
            "",
            &dir.path().join("temp"),
            "",
            &[(path.display().to_string(), vec![])],
            Arc::default(),
            None,
            Default::default(),
            Some(&cache),
        )
        .unwrap()
    };
    let batch = run();
    assert!(batch.unattended().is_ok());
    let broken = vec![0; bytes.len()];
    fs::write(&batch.items[0].file.package.path, &broken).unwrap();
    assert!(batch.verify(0).is_err());
    fs::write(&path, &broken).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(time)
        .unwrap();
    assert_eq!(stamp(&path), initial);
    let batch = run();
    assert_eq!(batch.items[0].report.action, Action::Stop);
    assert!(batch.unattended().is_err());
}

#[test]
fn review_av_and_partial_cannot_be_overridden() {
    struct Detect;
    impl crate::av::AvScanner for Detect {
        fn scan(&mut self, _: &str, _: &[u8], _: &dyn Fn() -> bool) -> Result<u32, ()> {
            Ok(0x8000)
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::at(&dir.path().join(store::FILE_NAME)).unwrap();
    let path = dir.path().join("one.unitypackage");
    let run = |av| {
        prepare_with_index(
            dir.path().to_str().unwrap(),
            "",
            &dir.path().join("temp"),
            "",
            &[(path.display().to_string(), vec![])],
            Arc::default(),
            None,
            av,
            Some(&cache),
        )
        .unwrap()
    };
    fs::write(&path, demo()).unwrap();
    scan(&cache, &path);
    let batch = run(crate::av::Session::with_scanner(Box::new(Detect)));
    assert_eq!(batch.items[0].report.av_scan, AvScan::Detected);
    assert!(batch.items[0].file.sha256.is_empty());
    fs::write(
        &path,
        package(&[(guid(1), "Assets/Editor/X.cs", Some(b"class X {}"))]),
    )
    .unwrap();
    scan(&cache, &path);
    let batch = run(Default::default());
    assert_eq!(batch.items[0].report.action, Action::Review);
    assert!(batch.unattended().is_err());
    assert!(batch.check_selection(&[0], false).is_err());
    fs::write(
        &path,
        package(&[(guid(1), "Assets/X.cs", Some(b"\x00\x01\x00"))]),
    )
    .unwrap();
    let item = scan(&cache, &path).items.remove(0);
    assert!(!item.comparable);
    let mut remaining = u64::MAX;
    assert!(cache.hit(&item.id, &mut remaining, None).is_none());
}

#[test]
fn explicit_comparison_and_retry_keeps_previous_version() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::at(&dir.path().join(store::FILE_NAME)).unwrap();
    let path = dir.path().join("two.unitypackage");
    fs::write(&path, demo()).unwrap();
    let old = scan(&cache, &path).items.remove(0);
    fs::write(
        &path,
        package(&[
            (guid(1), "Assets/Editor/X.cs", Some(b"class X {}")),
            (guid(2), "Assets/Test.dll", Some(b"demo")),
        ]),
    )
    .unwrap();
    assert_eq!(
        cache.page(&path, stamp(&path), None).unwrap().freshness,
        "changed"
    );
    let page = scan(&cache, &path);
    assert!(page.items[0].changes.is_none());
    assert_eq!(page.previous[0].id, old.id);
    scan(&cache, &path);
    let page = cache.page(&path, None, Some(&old.id)).unwrap();
    assert_eq!(page.freshness, "offline");
    assert_eq!(page.previous[0].id, old.id);
    let delta = page.items[0].changes.as_ref().unwrap().join(" ");
    assert!(
        delta.contains("C# の内容")
            && delta.contains("Editor フォルダー")
            && delta.contains("DLL を追加")
            && delta.contains("所見"),
        "{delta}"
    );
    assert!(
        cache
            .scan(&path, &path, &stamp(&path).unwrap(), &|| true, &|_, _| {})
            .is_err()
    );
    assert_eq!(
        cache.page(&path, None, None).unwrap().items[0].id,
        page.items[0].id
    );
    cache
        .conn
        .execute("UPDATE inspection_sources SET checked=0", [])
        .unwrap();
    cache.prune(&jobs::Picked::default()).unwrap();
    assert!(cache.by_digest(&old.id).is_none());
}

#[test]
fn metadata_changes_do_not_require_storing_source_or_local_paths() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::at(&dir.path().join(store::FILE_NAME)).unwrap();
    let path = dir.path().join("private-filename.unitypackage");
    let input = package(&[(
        guid(8),
        "Assets/Sample.cs",
        Some(b"// private-source-marker\nclass Sample {}"),
    )]);
    fs::write(&path, &input).unwrap();
    let old = scan(&cache, &path).items.remove(0);
    let mut tar = Vec::new();
    flate2::read::GzDecoder::new(input.as_slice())
        .read_to_end(&mut tar)
        .unwrap();
    let key = b"fileFormatVersion: 2";
    let offset = tar.windows(key.len()).position(|s| s == key).unwrap();
    tar[offset + key.len() - 1] = b'3';
    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gzip.write_all(&tar).unwrap();
    fs::write(&path, gzip.finish().unwrap()).unwrap();
    scan(&cache, &path);
    let page = cache.page(&path, stamp(&path), Some(&old.id)).unwrap();
    assert_eq!(
        page.items[0].changes.as_ref().unwrap(),
        &["C# の .meta を変更 ・ 1 件"]
    );
    let record: Vec<u8> = cache
        .conn
        .query_row(
            "SELECT body FROM inspection_items WHERE previous=0",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let text = String::from_utf8(record).unwrap();
    assert!(!text.contains("private-source-marker"));
    assert!(!text.contains("private-filename"));
    assert!(!text.contains("operationId"));
}

#[test]
fn archive_scope_failed_listing_and_content_deduplication() {
    let dir = tempfile::tempdir().unwrap();
    let cache = Cache::at(&dir.path().join(store::FILE_NAME)).unwrap();
    let path = dir.path().join("group.zip");
    let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
    for name in ["a/one.unitypackage", "b/one.unitypackage", "manual.txt"] {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&demo()).unwrap();
    }
    drop(zip.finish().unwrap());
    let run = |entries: Vec<String>| {
        prepare_with_index(
            dir.path().to_str().unwrap(),
            "",
            &dir.path().join("temp"),
            "",
            &[(path.display().to_string(), entries)],
            Arc::default(),
            None,
            Default::default(),
            Some(&cache),
        )
        .unwrap()
    };
    drop(run(vec!["a/one.unitypackage".into()]));
    assert_eq!(
        cache.page(&path, stamp(&path), None).unwrap().state,
        "missing"
    );
    drop(run(vec![
        "a/one.unitypackage".into(),
        "b/one.unitypackage".into(),
    ]));
    assert_eq!(
        cache.page(&path, stamp(&path), None).unwrap().items.len(),
        2
    );
    let page = scan(&cache, &path);
    assert_eq!(page.total, 2);
    assert_eq!(page.items[0].id, page.items[1].id);
    assert_ne!(page.items[0].report.name, page.items[1].report.name);
    fs::write(&path, b"bad archive").unwrap();
    let page = scan(&cache, &path);
    assert_eq!(page.state, "unlisted");
    assert_eq!(page.previous.len(), 2);
    assert!(
        !cache
            .pending(&key_for(&path), &stamp(&path).unwrap())
            .unwrap()
    );
}
