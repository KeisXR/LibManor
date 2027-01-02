//! 索引の保存・プロジェクトの照合を共通 Rust で行う。

pub(crate) use libmanor_domain::unity_index_store::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unity_index::tests::{guid, package};
    use crate::unity_index::{self, Verdict};
    use rusqlite::{Connection, OptionalExtension, params};
    use std::collections::{HashMap, HashSet};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant, SystemTime};

    fn write_meta(dir: &Path, name: &str, guid: &str, body: &[u8]) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join(name), body).unwrap();
        std::fs::write(
            dir.join(format!("{name}.meta")),
            format!("fileFormatVersion: 2\nguid: {guid}\n"),
        )
        .unwrap();
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        library: PathBuf,
        project: PathBuf,
        connection: Connection,
    }

    #[test]
    fn interrupted_scan_preserves_previous_result_and_stale_marker() {
        let mut f = fixture();
        scan_project(&mut f.connection, "idle", &f.project, &[]).unwrap();
        mark_project_stale(&f.connection, "idle").unwrap();
        assert!(scan_project_until(&mut f.connection, "idle", &f.project, &[], || true).is_err());
        assert!(
            project_scan_state(&f.connection, "idle")
                .unwrap()
                .unwrap()
                .stale
        );
    }

    /// 商品 100（衣装、自分の 4 ファイル + 共有のショップフォルダ）、商品 200（lilToon の同梱版）、商品 300（別の衣装）。
    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        std::fs::create_dir_all(library.join("100")).unwrap();
        std::fs::create_dir_all(library.join("200")).unwrap();
        std::fs::create_dir_all(library.join("300")).unwrap();
        std::fs::write(
            library.join("100").join("Outfit.unitypackage"),
            package(&[
                (guid(1), "Assets/Shop", None),
                (guid(2), "Assets/Shop/Outfit/a.fbx", Some(b"fbx-v1")),
                (guid(3), "Assets/Shop/Outfit/b.png", Some(b"png")),
                (
                    guid(4),
                    "Assets/Shop/Outfit/c.mat",
                    Some(
                        format!(
                            "%YAML 1.1\n m_Shader: {{fileID: 1, guid: {}, type: 3}}",
                            guid(70)
                        )
                        .as_bytes(),
                    ),
                ),
                (guid(5), "Assets/Shop/Outfit/d.prefab", Some(b"prefab")),
            ]),
        )
        .unwrap();
        std::fs::write(
            library.join("200").join("lilToon_1.4.0.unitypackage"),
            package(&[
                (
                    guid(70),
                    "Assets/lilToon/Shader/lts.shader",
                    Some(b"shader"),
                ),
                (guid(71), "Assets/lilToon/Editor/x.cs", Some(b"cs")),
            ]),
        )
        .unwrap();
        std::fs::write(
            library.join("300").join("Other.unitypackage"),
            package(&[
                (guid(1), "Assets/Shop", None),
                (guid(9), "Assets/Shop/Other/z.png", Some(b"z")),
            ]),
        )
        .unwrap();
        let project = dir.path().join("Project");
        let shop = project.join("Assets").join("Shop").join("Outfit");
        std::fs::create_dir_all(&shop).unwrap();
        std::fs::write(
            project.join("Assets").join("Shop.meta"),
            format!("guid: {}\n", guid(1)),
        )
        .unwrap();
        write_meta(&shop, "a.fbx", &guid(2), b"fbx-v1");
        write_meta(&shop, "b.png", &guid(3), b"png");
        write_meta(&shop, "c.mat", &guid(4), b"edited");
        // d.prefab は消した。
        let lil = project.join("Packages").join("jp.lilxyzw.liltoon");
        write_meta(&lil.join("Shader"), "lts.shader", &guid(70), b"shader");
        write_meta(&lil.join("Editor"), "x.cs", &guid(71), b"cs");
        std::fs::write(
            lil.join("package.json"),
            r#"{"name":"jp.lilxyzw.liltoon","displayName":"lilToon"}"#,
        )
        .unwrap();
        Fixture {
            _dir: dir,
            library,
            project,
            connection: open_memory(),
        }
    }

    fn sources(library: &Path) -> Vec<Source> {
        [
            ("100", "Outfit.unitypackage"),
            ("200", "lilToon_1.4.0.unitypackage"),
            ("300", "Other.unitypackage"),
        ]
        .iter()
        .map(|(id, name)| Source {
            booth_id: (*id).into(),
            path: library.join(id).join(name),
        })
        .collect()
    }

    fn write_zip(path: &Path, files: &[(&str, &[u8])]) {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (name, body) in files {
            zip.start_file(*name, options).unwrap();
            zip.write_all(body).unwrap();
        }
        zip.finish().unwrap();
    }

    #[test]
    fn loose_zips_match_project_files_by_name_and_size() {
        let mut f = fixture();
        std::fs::create_dir_all(f.library.join("400")).unwrap();
        std::fs::create_dir_all(f.library.join("500")).unwrap();
        // 商品 400: テクスチャだけの配布。商品 500: 同じ名前で中身の違うテクスチャと、400 と同じファイル。
        write_zip(
            &f.library.join("400").join("Textures.zip"),
            &[
                ("Tex/Eye_A.png", b"eye-a-texture"),
                ("Tex/Eye_B.png", b"eye-b-texture"),
                ("Tex/Common.png", b"common"),
                ("readme.txt", b"hello"),
            ],
        );
        write_zip(
            &f.library.join("500").join("Other.zip"),
            &[
                ("Eye_A.png", b"another eye texture"),
                ("Common.png", b"common"),
            ],
        );
        let mut all = sources(&f.library);
        for (id, name) in [("400", "Textures.zip"), ("500", "Other.zip")] {
            all.push(Source {
                booth_id: id.into(),
                path: f.library.join(id).join(name),
            });
        }
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        // 利用者が別の名前のフォルダへ置いた（GUID は新しく付く。大文字小文字も違う）。
        let mine = f.project.join("Assets").join("MyTextures");
        write_meta(&mine, "eye_a.PNG", &guid(90), b"eye-a-texture");
        write_meta(&mine, "Eye_B.png", &guid(91), b"eye-b-texture");
        write_meta(&mine, "Common.png", &guid(92), b"common");
        scan_project(&mut f.connection, "p1", &f.project, &[]).unwrap();
        let contents = project_contents(&f.connection, "p1").unwrap();
        let product = |id: &str| contents.products.iter().find(|p| p.booth_id == id);
        let textures = product("400").unwrap();
        assert_eq!(textures.verdict, Verdict::Installed);
        let package = &textures.packages[0];
        assert!(package.loose);
        assert_eq!(package.name, "Textures.zip");
        // Common.png は 500 にもあるので固有に数えない。
        assert_eq!((package.unique_matched, package.unique_total), (2, 2));
        // 500 の Eye_A.png は大きさが違い、Common.png は固有でない。
        let other = product("500").unwrap();
        assert_eq!(other.verdict, Verdict::Missing);
        // 共有の Common.png だけでは導入済みにせず、未導入とも案内しない。
        assert!(!other.missing_candidate());
        assert_eq!(
            (
                other.packages[0].unique_matched,
                other.packages[0].unique_total
            ),
            (0, 1)
        );
        // unitypackage のパッケージは名前で照らさない。
        assert!(!product("100").unwrap().packages[0].loose);
    }

    #[test]
    fn refresh_reads_only_new_or_changed_files() {
        let mut f = fixture();
        let all = sources(&f.library);
        let mut seen = Vec::new();
        assert_eq!(
            refresh(
                &mut f.connection,
                &all,
                |done, total| seen.push((done, total)),
                || false
            )
            .unwrap(),
            3
        );
        assert_eq!(seen.first(), Some(&(0, 3)));
        assert_eq!(
            refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap(),
            0
        );
        // 書き換わったファイルだけ読み直す。
        std::fs::write(
            &all[2].path,
            package(&[(guid(9), "Assets/Shop/Other/z.png", Some(b"zz"))]),
        )
        .unwrap();
        let later = SystemTime::now() + Duration::from_secs(5);
        std::fs::File::options()
            .write(true)
            .open(&all[2].path)
            .unwrap()
            .set_modified(later)
            .unwrap();
        assert_eq!(
            refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap(),
            1
        );
        // 登録に残っているが届かないファイル（切れた共有、消えたファイル）は、読まず、索引からも消さない。
        std::fs::remove_file(&all[1].path).unwrap();
        assert_eq!(
            refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap(),
            0
        );
        let count = |connection: &Connection| -> i64 {
            connection
                .query_row("SELECT count(*) FROM packages", [], |row| row.get(0))
                .unwrap()
        };
        assert_eq!(count(&f.connection), 3);
        // ライブラリの登録から消えたものは消す。
        refresh(&mut f.connection, &all[..2], |_, _| {}, || false).unwrap();
        assert_eq!(count(&f.connection), 2);
        // 消しただけのときも、消した数を返す（開いている画面に知らせるため）。
        let mut counted = open_memory();
        let kept = vec![all[0].clone(), all[2].clone()];
        refresh(&mut counted, &kept, |_, _| {}, || false).unwrap();
        assert_eq!(
            refresh_counted(&mut counted, &all[..1], &[], |_, _| {}, || false).unwrap(),
            (0, 1)
        );
        // 届かないので読まないファイルは、索引から消さない。
        assert_eq!(
            refresh_counted(&mut counted, &[], &all[..1], |_, _| {}, || false).unwrap(),
            (0, 0)
        );
        // 止められたら次のファイルの前で止める。
        let mut fresh = open_memory();
        assert_eq!(refresh(&mut fresh, &all, |_, _| {}, || true).unwrap(), 0);
    }

    #[test]
    fn a_zip_over_its_limits_is_kept_as_partial_and_not_read_again() {
        let dir = tempfile::tempdir().unwrap();
        // unitypackage が上限（256）より多い zip。上限は zip 1 つで 1 回分なので、後ろは読まない。
        let crafted = dir.path().join("Crafted.zip");
        crate::unity_index::tests::zip_of_packages(&crafted, 257, 1);
        let sources = vec![Source {
            booth_id: "900".into(),
            path: crafted.clone(),
        }];
        // 読んでいる途中で止められたら、何も書かない（次の機会に読み直す）。
        let mut connection = open_memory();
        let calls = std::cell::Cell::new(0);
        let read = refresh(
            &mut connection,
            &sources,
            |_, _| {},
            || {
                calls.set(calls.get() + 1);
                calls.get() > 1
            },
        )
        .unwrap();
        assert_eq!(read, 0);
        let rows = |connection: &Connection| -> (i64, i64, i64) {
            connection
                .query_row(
                    "SELECT count(*), coalesce(sum(complete), 0), (SELECT count(*) FROM package_guids) FROM packages",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap()
        };
        assert_eq!(rows(&connection).0, 0);
        // 上限で打ち切ったものは「一部だけ読んだ」として残し、判定には使わない。
        assert_eq!(
            refresh(&mut connection, &sources, |_, _| {}, || false).unwrap(),
            1
        );
        let (packages, complete, guids) = rows(&connection);
        assert_eq!(packages, 256);
        assert_eq!(complete, 0);
        assert_eq!(guids, 512);
        // ファイルが変わるまで、起動のたびに読み直さない。
        assert_eq!(
            refresh(&mut connection, &sources, |_, _| {}, || false).unwrap(),
            0
        );
    }

    /// 段階 3: 商品 400（アバター本体）と、それを指す商品 500（衣装。同じ商品の共通パッケージも指す）。
    fn needs_fixture() -> (Fixture, Vec<Source>) {
        let f = fixture();
        std::fs::create_dir_all(f.library.join("400")).unwrap();
        std::fs::create_dir_all(f.library.join("500")).unwrap();
        std::fs::write(
            f.library.join("400").join("Body.unitypackage"),
            package(&[(guid(80), "Assets/Body/body.fbx", Some(b"fbx"))]),
        )
        .unwrap();
        let prefab = format!(
            "%YAML 1.1\n m_Script: {{fileID: 1, guid: {}, type: 3}}\n m_Mesh: {{fileID: 2, guid: {}, type: 3}}\n m_Common: {{guid: {}}}\n m_Unknown: {{guid: {}}}\n",
            guid(70),
            guid(80),
            guid(95),
            guid(99)
        );
        std::fs::write(
            f.library.join("500").join("Cloth.unitypackage"),
            package(&[(guid(90), "Assets/Cloth/c.prefab", Some(prefab.as_bytes()))]),
        )
        .unwrap();
        std::fs::write(
            f.library.join("500").join("ClothCommon.unitypackage"),
            package(&[(guid(95), "Assets/Cloth/common.png", Some(b"png"))]),
        )
        .unwrap();
        let mut all = sources(&f.library);
        for (id, name) in [
            ("400", "Body.unitypackage"),
            ("500", "Cloth.unitypackage"),
            ("500", "ClothCommon.unitypackage"),
        ] {
            all.push(Source {
                booth_id: id.into(),
                path: f.library.join(id).join(name),
            });
        }
        (f, all)
    }

    #[test]
    fn outside_references_are_counted_by_owner() {
        let (mut f, all) = needs_fixture();
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let cloth = f.library.join("500").join("Cloth.unitypackage");
        let entries = vec![String::new()];
        // 調べていないプロジェクトについては言わない。
        assert_eq!(
            package_needs(&f.connection, "p1", &cloth, &entries, &[]).unwrap(),
            None
        );
        assert_eq!(
            needs_known(&f.connection, "p1", &cloth, &entries).unwrap(),
            NeedsKnown::ProjectUnknown
        );
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        let lil = NeedOwner::Vpm("jp.lilxyzw.liltoon".into());
        // 本体（ほかの商品）と lilToon（VPM）。同じ商品の共通パッケージと、持ち主の分からない参照は言わない。
        assert_eq!(
            package_needs(&f.connection, "p1", &cloth, &entries, &[]).unwrap(),
            Some(vec![
                (lil.clone(), 1),
                (NeedOwner::Product("400".into()), 1)
            ])
        );
        // 衣装 100 のマテリアルは lilToon のシェーダーを指す（Assets に無く、Packages にある）。
        // 入っているかは見せるときに vpm-manifest.json で決めるので、ここでは持ち主だけを返す。
        let outfit = f.library.join("100").join("Outfit.unitypackage");
        assert_eq!(
            package_needs(&f.connection, "p1", &outfit, &entries, &[]).unwrap(),
            Some(vec![(lil.clone(), 1)])
        );
        // 本体を取り込んだあとに調べ直すと、本体は言わない。
        write_meta(
            &f.project.join("Assets").join("Body"),
            "body.fbx",
            &guid(80),
            b"fbx",
        );
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        assert_eq!(
            package_needs(&f.connection, "p1", &cloth, &entries, &[]).unwrap(),
            Some(vec![(lil, 1)])
        );
        assert_eq!(
            needs_known(&f.connection, "p1", &cloth, &entries).unwrap(),
            NeedsKnown::Checked
        );
        // 渡したあと（古い結果）と、知らないファイルについては言わない。
        mark_project_stale(&f.connection, "p1").unwrap();
        assert_eq!(
            package_needs(&f.connection, "p1", &cloth, &entries, &[]).unwrap(),
            None
        );
        // 古い結果では確かめられない（Unity の窓が警告なしに Import 画面を開かないように）。
        assert_eq!(
            needs_known(&f.connection, "p1", &cloth, &entries).unwrap(),
            NeedsKnown::ProjectUnknown
        );
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        let unknown = f.library.join("x.unitypackage");
        assert_eq!(
            package_needs(&f.connection, "p1", &unknown, &entries, &[]).unwrap(),
            Some(Vec::new())
        );
        // 知らないファイルは「足りないもの無し」と出るが、確かめられたとはしない。
        assert_eq!(
            needs_known(&f.connection, "p1", &unknown, &entries).unwrap(),
            NeedsKnown::PackageUnknown
        );
        assert_eq!(
            needs_known(&f.connection, "p1", &cloth, &[]).unwrap(),
            NeedsKnown::PackageUnknown
        );
        assert_eq!(
            needs_known(&f.connection, "p1", &cloth, &entries).unwrap(),
            NeedsKnown::Checked
        );
    }

    #[test]
    fn a_file_missing_from_the_installed_vpm_version_is_reported() {
        let (mut f, all) = needs_fixture();
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let outfit = f.library.join("100").join("Outfit.unitypackage");
        let entries = vec![String::new()];
        // p1 は lilToon 1.0（シェーダー guid(70) がある）。p2 は lilToon 2.0 で、そのシェーダーが無い。
        let old = vec![("jp.lilxyzw.liltoon".to_string(), "1.0".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &old).unwrap();
        let newer = f._dir.path().join("Newer");
        std::fs::create_dir_all(newer.join("Assets")).unwrap();
        let lil = newer.join("Packages").join("jp.lilxyzw.liltoon");
        write_meta(&lil.join("Editor"), "x.cs", &guid(71), b"cs");
        let new = vec![("jp.lilxyzw.liltoon".to_string(), "2.0".to_string())];
        scan_project(&mut f.connection, "p2", &newer, &new).unwrap();
        // p2 の入っている版（2.0）を歩いていて、そこに無いので、入っていても足りない。
        assert_eq!(
            package_needs(&f.connection, "p2", &outfit, &entries, &new).unwrap(),
            Some(vec![(
                NeedOwner::VpmLacking("jp.lilxyzw.liltoon".into()),
                1
            )])
        );
        // 1.0 の入っているプロジェクトでは足りている（入っているかは見せるときに決める）。
        assert_eq!(
            package_needs(&f.connection, "p1", &outfit, &entries, &old).unwrap(),
            Some(vec![(NeedOwner::Vpm("jp.lilxyzw.liltoon".into()), 1)])
        );
        // 歩いていない版については言わない。
        let unknown = vec![("jp.lilxyzw.liltoon".to_string(), "3.0".to_string())];
        assert_eq!(
            package_needs(&f.connection, "p2", &outfit, &entries, &unknown).unwrap(),
            Some(vec![(NeedOwner::Vpm("jp.lilxyzw.liltoon".into()), 1)])
        );
        // 版ごとに覚えるので、2.0 の p2 では lilToon の同梱版（guid(70) を持つ）も持ち主を数えない。
        let lil_bundle = project_contents(&f.connection, "p2")
            .unwrap()
            .products
            .into_iter()
            .find(|p| p.booth_id == "200")
            .unwrap();
        assert_ne!(lil_bundle.verdict, Verdict::Bundled);
    }

    #[test]
    fn a_file_owned_by_two_packages_counts_for_the_one_the_project_has() {
        let (mut f, all) = needs_fixture();
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let outfit = f.library.join("100").join("Outfit.unitypackage");
        let entries = vec![String::new()];
        // シェーダー guid(70) を、lilToon と、名前の違う別のパッケージの両方が持つ。
        let fork = f.project.join("Packages").join("com.example.fork");
        write_meta(&fork.join("Shader"), "lts.shader", &guid(70), b"shader");
        let both = vec![
            ("com.example.fork".to_string(), "1.0".to_string()),
            ("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string()),
        ];
        scan_project(&mut f.connection, "p1", &f.project, &both).unwrap();
        // lilToon だけが入っているプロジェクトでは、lilToon を持ち主にする（名前の順で先の fork ではなく）。
        let only_lil = vec![both[1].clone()];
        assert_eq!(
            package_needs(&f.connection, "p1", &outfit, &entries, &only_lil).unwrap(),
            Some(vec![(NeedOwner::Vpm("jp.lilxyzw.liltoon".into()), 1)])
        );
        // どちらも入っていなければ、名前の順で先のもの。
        assert_eq!(
            package_needs(&f.connection, "p1", &outfit, &entries, &[]).unwrap(),
            Some(vec![(NeedOwner::Vpm("com.example.fork".into()), 1)])
        );
    }

    #[test]
    fn owners_learned_from_another_project_count_without_rescanning() {
        let (mut f, all) = needs_fixture();
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let outfit = f.library.join("100").join("Outfit.unitypackage");
        let entries = vec![String::new()];
        // p1 は lilToon を入れていない（歩かない）ので、VPM の持ち主はまだ分からない。シェーダーを持つのは
        // ライブラリの商品 200（lilToon の同梱版）だけなので、その商品を言う。
        scan_project(&mut f.connection, "p1", &f.project, &[]).unwrap();
        assert_eq!(
            package_needs(&f.connection, "p1", &outfit, &entries, &[]).unwrap(),
            Some(vec![(NeedOwner::Product("200".into()), 1)])
        );
        // 別のプロジェクト p2 で lilToon を歩くと、p1 を調べ直さなくても持ち主が分かる。
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p2", &f.project, &vpm).unwrap();
        assert_eq!(
            package_needs(&f.connection, "p1", &outfit, &entries, &[]).unwrap(),
            Some(vec![(NeedOwner::Vpm("jp.lilxyzw.liltoon".into()), 1)])
        );
    }

    #[test]
    fn bundled_packages_are_known_from_any_walked_project() {
        let (mut f, all) = needs_fixture();
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let lil_path = f.library.join("200").join("lilToon_1.4.0.unitypackage");
        let entries = vec![String::new()];
        // まだどのプロジェクトでも lilToon を歩いていないので、同梱版とは分からない。
        assert!(
            bundled_packages(&f.connection, &lil_path, &entries)
                .unwrap()
                .is_empty()
        );
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        assert_eq!(
            bundled_packages(&f.connection, &lil_path, &entries).unwrap(),
            vec![(String::new(), "jp.lilxyzw.liltoon".to_string())]
        );
        assert!(
            bundled_packages(
                &f.connection,
                &f.library.join("100").join("Outfit.unitypackage"),
                &entries
            )
            .unwrap()
            .is_empty()
        );
        assert_eq!(
            vpm_display_names(&f.connection)
                .unwrap()
                .get("jp.lilxyzw.liltoon"),
            Some(&"lilToon".to_string())
        );
    }

    #[test]
    fn a_source_reached_by_another_path_finds_its_index_rows() {
        // 割り当てたドライブ文字・ジャンクションの代わりに、別のフォルダのハードリンクで
        // 「索引と違う文字で同じファイル」を作る。
        let (mut f, all) = needs_fixture();
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        let lil_path = f.library.join("200").join("lilToon_1.4.0.unitypackage");
        let mapped = f.library.with_file_name("mapped");
        std::fs::create_dir_all(&mapped).unwrap();
        let linked = mapped.join("LILTOON_1.4.0.unitypackage");
        std::fs::hard_link(&lil_path, &linked).unwrap();
        let entries = vec![String::new()];
        assert_eq!(
            bundled_packages(&f.connection, &linked, &entries).unwrap(),
            vec![(String::new(), "jp.lilxyzw.liltoon".to_string())]
        );
        // 同じ名前・同じ中身でも、別のファイルは索引の行にしない。
        let copied = f.library.with_file_name("copied");
        std::fs::create_dir_all(&copied).unwrap();
        let copy = copied.join("lilToon_1.4.0.unitypackage");
        std::fs::copy(&lil_path, &copy).unwrap();
        assert!(
            bundled_packages(&f.connection, &copy, &entries)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn vpm_owners_count_only_in_projects_that_have_the_package() {
        let mut f = fixture();
        let all = sources(&f.library);
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        // p1 で lilToon を歩き、持ち主を覚える。
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        // lilToon の無いプロジェクト p2 に、同梱版を Assets へ取り込んだ。同梱版ではなく、ふつうの
        // パッケージとして「導入済み」になる。
        let other = f._dir.path().join("Other");
        write_meta(
            &other.join("Assets").join("lilToon"),
            "lts.shader",
            &guid(70),
            b"shader",
        );
        write_meta(
            &other.join("Assets").join("lilToon"),
            "x.cs",
            &guid(71),
            b"cs",
        );
        scan_project(&mut f.connection, "p2", &other, &[]).unwrap();
        let contents = project_contents(&f.connection, "p2").unwrap();
        let lil = contents
            .products
            .iter()
            .find(|p| p.booth_id == "200")
            .unwrap();
        assert_eq!(lil.verdict, Verdict::Installed);
        assert_eq!(
            project_contents(&f.connection, "p1")
                .unwrap()
                .products
                .iter()
                .find(|p| p.booth_id == "200")
                .unwrap()
                .verdict,
            Verdict::Bundled
        );
    }

    #[test]
    fn absence_is_known_only_from_a_fresh_complete_scan() {
        let contents = |scanned_at: Option<i64>, complete: bool, stale: bool| ProjectContents {
            scanned_at,
            complete,
            stale,
            products: Vec::new(),
        };
        assert!(absence_known(&contents(Some(1), true, false)));
        assert!(!absence_known(&contents(None, false, false)));
        assert!(!absence_known(&contents(Some(1), false, false)));
        assert!(!absence_known(&contents(Some(1), true, true)));
    }

    #[test]
    fn vpm_folder_names_stay_inside_packages() {
        for name in [
            "jp.lilxyzw.liltoon",
            "com.vrchat.base",
            "nadena.dev.modular-avatar",
            "a_b",
        ] {
            assert!(vpm_folder_name(name), "{name}");
        }
        for name in [
            "", "..", "a/b", "a\\b", "C:", "a..b", ".hidden", "名前", "a b",
        ] {
            assert!(!vpm_folder_name(name), "{name}");
        }
    }

    #[test]
    fn new_library_files_do_not_forget_vpm_owners() {
        let mut f = fixture();
        // 先に衣装だけを索引にして調べる。lilToon の同梱版は、まだライブラリに無い。
        let all = sources(&f.library);
        let first = vec![all[0].clone()];
        refresh(&mut f.connection, &first, |_, _| {}, || false).unwrap();
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        // あとから同梱版が増える。VPM パッケージを歩き直せなくても（フォルダを消す）、持ち主は分かる。
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        assert!(project_contents(&f.connection, "p1").unwrap().stale);
        std::fs::remove_dir_all(f.project.join("Packages")).unwrap();
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        let contents = project_contents(&f.connection, "p1").unwrap();
        let lil = contents
            .products
            .iter()
            .find(|p| p.booth_id == "200")
            .unwrap();
        assert_eq!(lil.verdict, Verdict::Bundled);
    }

    #[test]
    fn missing_suggestions_require_no_matches_across_all_variants() {
        let mut f = fixture();
        let zip = f.library.join("100").join("variants.zip");
        let large = package(
            &(20..50)
                .map(|n| (guid(n), "Assets/model.fbx", Some(&b"model"[..])))
                .collect::<Vec<_>>(),
        );
        let small = package(&[(guid(50), "Assets/extra.png", Some(b"png"))]);
        write_zip(
            &zip,
            &[("A.unitypackage", &large), ("B.unitypackage", &small)],
        );
        let sources = [Source {
            booth_id: "100".into(),
            path: zip,
        }];
        refresh(&mut f.connection, &sources, |_, _| {}, || false).unwrap();
        let scan = |f: &mut Fixture| {
            scan_project(&mut f.connection, "p", &f.project, &[]).unwrap();
            project_contents(&f.connection, "p")
                .unwrap()
                .products
                .remove(0)
        };
        assert!(scan(&mut f).missing_candidate());
        let assets = f.project.join("Assets");
        write_meta(&assets, "model.fbx", &guid(20), b"model");
        let trace = scan(&mut f);
        assert_eq!(trace.verdict, Verdict::Missing); // 1/30 だけでは導入済みと断定できない。
        assert!(!trace.missing_candidate());
        write_meta(&assets, "another.fbx", &guid(21), b"model");
        let partial = scan(&mut f);
        assert_eq!(partial.verdict, Verdict::Partial);
        assert!(!partial.missing_candidate());
        // 別プロジェクトでは B だけを丸ごと取り込み、A には一致が無い。
        f.project = f._dir.path().join("OnlyB");
        write_meta(&f.project.join("Assets"), "extra.png", &guid(50), b"png");
        let installed = scan(&mut f);
        assert_eq!(installed.packages[0].verdict, Verdict::Missing);
        assert_eq!(installed.packages[1].verdict, Verdict::Installed);
        assert_eq!(installed.verdict, Verdict::Installed);
        assert!(!installed.missing_candidate());
    }

    #[test]
    fn scanning_a_project_decides_installed_bundled_and_missing() {
        let mut f = fixture();
        let all = sources(&f.library);
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let vpm = vec![("jp.lilxyzw.liltoon".to_string(), "2.4.1".to_string())];
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        let contents = project_contents(&f.connection, "p1").unwrap();
        assert!(contents.complete && !contents.stale && contents.scanned_at.is_some());
        let by_id = |id: &str| {
            contents
                .products
                .iter()
                .find(|p| p.booth_id == id)
                .unwrap()
                .clone()
        };
        let outfit = by_id("100");
        // 4 ファイル中 3 つ（d.prefab を消した）で 75%、「一部」。共有のショップフォルダは数えない。
        assert_eq!(outfit.verdict, Verdict::Partial);
        assert_eq!(
            (
                outfit.packages[0].unique_matched,
                outfit.packages[0].unique_total
            ),
            (3, 4)
        );
        let lil = by_id("200");
        assert_eq!(lil.verdict, Verdict::Bundled);
        assert_eq!(
            lil.packages[0].bundled_with.as_deref(),
            Some("jp.lilxyzw.liltoon")
        );
        assert_eq!(by_id("300").verdict, Verdict::Missing);
        // VPM パッケージは 1 回だけ歩く。
        let display: Option<String> = f
            .connection
            .query_row("SELECT display_name FROM vpm_scans", [], |row| row.get(0))
            .unwrap();
        assert_eq!(display.as_deref(), Some("lilToon"));
        assert_eq!(
            product_projects(&f.connection, "100").unwrap(),
            [("p1".to_string(), outfit.verdict)]
        );
        assert!(product_projects(&f.connection, "300").unwrap().is_empty());
        mark_project_stale(&f.connection, "p1").unwrap();
        assert!(project_contents(&f.connection, "p1").unwrap().stale);
        // 古い結果からは、プレビューの行に「入っている」と出さない。調べ直せば戻る。
        assert!(product_projects(&f.connection, "100").unwrap().is_empty());
        scan_project(&mut f.connection, "p1", &f.project, &vpm).unwrap();
        assert_eq!(product_projects(&f.connection, "100").unwrap().len(), 1);
        // 調べていないプロジェクトは空で、「入っていない」とは言わない。
        let none = project_contents(&f.connection, "other").unwrap();
        assert!(none.scanned_at.is_none() && none.products.is_empty());
    }

    #[test]
    fn two_versions_mark_the_closest_by_stable_file_sizes() {
        let mut f = fixture();
        let v2 = f.library.join("100").join("Outfit_v2.unitypackage");
        std::fs::write(
            &v2,
            package(&[
                (guid(2), "Assets/Shop/Outfit/a.fbx", Some(b"fbx-v2-longer")),
                (guid(3), "Assets/Shop/Outfit/b.png", Some(b"png-v2")),
                (guid(4), "Assets/Shop/Outfit/c.mat", Some(b"m")),
                (guid(5), "Assets/Shop/Outfit/d.prefab", Some(b"p")),
            ]),
        )
        .unwrap();
        let mut all = sources(&f.library);
        all.push(Source {
            booth_id: "100".into(),
            path: v2,
        });
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        // d.prefab も戻して、どちらの版も導入済みにする。
        std::fs::write(f.project.join("Assets/Shop/Outfit/d.prefab"), b"prefab").unwrap();
        std::fs::write(
            f.project.join("Assets/Shop/Outfit/d.prefab.meta"),
            format!("guid: {}\n", guid(5)),
        )
        .unwrap();
        scan_project(&mut f.connection, "p1", &f.project, &[]).unwrap();
        let contents = project_contents(&f.connection, "p1").unwrap();
        let outfit = contents
            .products
            .iter()
            .find(|p| p.booth_id == "100")
            .unwrap();
        assert_eq!(outfit.verdict, Verdict::Installed);
        let closest: Vec<&str> = outfit
            .packages
            .iter()
            .filter(|p| p.closest)
            .map(|p| p.name.as_str())
            .collect();
        assert_eq!(closest, ["Outfit.unitypackage"]);
        // マテリアルとプレハブは別に数える（c.mat は書き換えてある、d.prefab は v1 と同じ）。
        let sizes = |name: &str| {
            outfit
                .packages
                .iter()
                .find(|p| p.name == name)
                .map(|p| p.sizes.clone())
                .unwrap()
        };
        let v1 = sizes("Outfit.unitypackage");
        assert_eq!(
            (
                v1.stable_matched,
                v1.stable_same,
                v1.other_matched,
                v1.other_same
            ),
            (2, 2, 2, 1)
        );
        let v2 = sizes("Outfit_v2.unitypackage");
        assert_eq!(
            (
                v2.stable_matched,
                v2.stable_same,
                v2.other_matched,
                v2.other_same
            ),
            (2, 0, 2, 0)
        );
        // v2 のほうが後から上がったファイルなら、入っているのは古い版。
        let all: Vec<unity_index::PackageSizes> =
            outfit.packages.iter().map(|p| p.sizes.clone()).collect();
        let report = unity_index::version_report(&all, |path| {
            let name = path.rsplit(['\\', '/']).next().unwrap().to_string();
            Some(unity_index::FileOrder {
                variation: String::new(),
                downloadable: Some(if name.contains("v2") { 20 } else { 10 }),
                filename: name,
            })
        });
        assert_eq!(
            report,
            unity_index::VersionReport {
                note: Some(unity_index::VersionNote::Older {
                    newer: "Outfit_v2.unitypackage".into()
                }),
                adjusted: 1,
            }
        );
    }

    /// この PC のライブラリとプロジェクトを読むだけの確認。索引は一時フォルダに作る。
    /// `VRCLIBMAN_REAL_LIBRARY`（商品 ID のフォルダが並ぶ場所）と `VRCLIBMAN_REAL_PROJECT` を指定して
    /// `cargo test -- --ignored real_library_index --nocapture` で動かす。名前とパスは出さない。
    #[test]
    #[ignore]
    fn real_library_index() {
        let library =
            PathBuf::from(std::env::var("VRCLIBMAN_REAL_LIBRARY").expect("VRCLIBMAN_REAL_LIBRARY"));
        let project =
            PathBuf::from(std::env::var("VRCLIBMAN_REAL_PROJECT").expect("VRCLIBMAN_REAL_PROJECT"));
        let mut found = Vec::new();
        for entry in walkdir::WalkDir::new(&library)
            .max_depth(2)
            .into_iter()
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if entry.file_type().is_file()
                && (name.ends_with(".zip") || name.ends_with(".unitypackage"))
            {
                let booth = entry
                    .path()
                    .parent()
                    .and_then(|p| p.file_name())
                    .unwrap()
                    .to_string_lossy()
                    .to_string();
                found.push(Source {
                    booth_id: booth,
                    path: entry.path().to_path_buf(),
                });
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let mut connection = open(&dir.path().join(FILE_NAME)).unwrap();
        let started = Instant::now();
        let read = refresh(&mut connection, &found, |_, _| {}, || false).unwrap();
        let indexed = started.elapsed();
        let manifest = std::fs::read_to_string(project.join("Packages").join("vpm-manifest.json"))
            .unwrap_or_default();
        let (_, packages) = crate::unity_projects::parse_vpm_manifest(&manifest);
        let vpm: Vec<(String, String)> =
            packages.into_iter().map(|p| (p.name, p.version)).collect();
        let started = Instant::now();
        scan_project(&mut connection, "real", &project, &vpm).unwrap();
        let scanned = started.elapsed();
        let started = Instant::now();
        scan_project(&mut connection, "real", &project, &vpm).unwrap();
        let rescanned = started.elapsed();
        let contents = project_contents(&connection, "real").unwrap();
        eprintln!(
            "sources={} read={read} indexed={indexed:?} scan={scanned:?} rescan={rescanned:?} complete={}",
            found.len(),
            contents.complete
        );
        for product in &contents.products {
            let packages: Vec<String> = product
                .packages
                .iter()
                .map(|p| {
                    format!(
                        "{:?} {}/{}{}{}",
                        p.verdict,
                        p.unique_matched,
                        p.unique_total,
                        p.bundled_with
                            .as_ref()
                            .map(|o| format!(" bundled:{o}"))
                            .unwrap_or_default(),
                        if p.closest { " closest" } else { "" }
                    )
                })
                .collect();
            eprintln!(
                "  {} {:?} [{}]",
                product.booth_id,
                product.verdict,
                packages.join("; ")
            );
        }
    }

    /// 段階 3 の下調べ。`VRCLIBMAN_REAL_LIBRARY` を索引にし、ALCOM の全プロジェクトを調べたうえで、
    /// パッケージの外への参照の持ち主を数える。商品名・パスは出さない（商品 ID の末尾 4 桁だけ）。
    #[test]
    #[ignore]
    fn real_reference_owners() {
        let library =
            PathBuf::from(std::env::var("VRCLIBMAN_REAL_LIBRARY").expect("VRCLIBMAN_REAL_LIBRARY"));
        let settings = PathBuf::from(std::env::var("LOCALAPPDATA").unwrap())
            .join("VRChatCreatorCompanion")
            .join("settings.json");
        let projects = crate::unity_projects::parse_user_projects(
            &std::fs::read_to_string(settings).unwrap_or_default(),
        );
        let mut found = Vec::new();
        for entry in walkdir::WalkDir::new(&library)
            .max_depth(2)
            .into_iter()
            .flatten()
        {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if entry.file_type().is_file()
                && (name.ends_with(".zip") || name.ends_with(".unitypackage"))
            {
                let booth = entry
                    .path()
                    .parent()
                    .and_then(|p| p.file_name())
                    .unwrap()
                    .to_string_lossy()
                    .to_string();
                found.push(Source {
                    booth_id: booth,
                    path: entry.path().to_path_buf(),
                });
            }
        }
        let dir = std::env::var("VRCLIBMAN_REAL_INDEX_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| tempfile::tempdir().unwrap().keep());
        let mut connection = open(&dir.join(FILE_NAME)).unwrap();
        refresh(&mut connection, &found, |_, _| {}, || false).unwrap();
        let mut manifests: Vec<(usize, HashSet<String>)> = Vec::new();
        for (index, path) in projects.iter().enumerate() {
            let path = PathBuf::from(path);
            let manifest = std::fs::read_to_string(path.join("Packages").join("vpm-manifest.json"))
                .unwrap_or_default();
            let (_, packages) = crate::unity_projects::parse_vpm_manifest(&manifest);
            let names: HashSet<String> = packages.iter().map(|p| p.name.clone()).collect();
            let vpm: Vec<(String, String)> =
                packages.into_iter().map(|p| (p.name, p.version)).collect();
            let started = Instant::now();
            let _ = scan_project(&mut connection, &format!("p{index}"), &path, &vpm);
            eprintln!("scanned p{index} in {:?}", started.elapsed());
            manifests.push((index, names));
        }
        let owners: HashMap<Vec<u8>, String> = {
            let mut s = connection
                .prepare("SELECT guid, package_name FROM guid_owners")
                .unwrap();
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap()
                .flatten()
                .collect()
        };
        let library_owner: HashMap<Vec<u8>, HashSet<String>> = {
            let mut s = connection
                .prepare("SELECT g.guid, p.booth_id FROM package_guids g JOIN packages p ON p.id = g.package_id WHERE g.asset_size IS NOT NULL")
                .unwrap();
            let mut map: HashMap<Vec<u8>, HashSet<String>> = HashMap::new();
            for (guid, booth) in s
                .query_map([], |r| {
                    Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, String>(1)?))
                })
                .unwrap()
                .flatten()
            {
                map.entry(guid).or_default().insert(booth);
            }
            map
        };
        let packages: Vec<(i64, String, i64)> = {
            let mut s = connection
                .prepare("SELECT id, booth_id, file_count FROM packages WHERE file_count > 0")
                .unwrap();
            s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap()
                .flatten()
                .collect()
        };
        let tail = |booth: &str| booth[booth.len().saturating_sub(4)..].to_string();
        let mut unknown_all: HashMap<String, usize> = HashMap::new();
        for (id, booth, files) in &packages {
            let mut s = connection
                .prepare("SELECT guid FROM package_refs WHERE package_id = ?1")
                .unwrap();
            let refs: Vec<Vec<u8>> = s
                .query_map(params![id], |r| r.get(0))
                .unwrap()
                .flatten()
                .collect();
            let mut vpm: HashMap<String, usize> = HashMap::new();
            let mut products: HashMap<String, usize> = HashMap::new();
            let mut unknown = 0;
            for guid in &refs {
                if let Some(owner) = owners.get(guid) {
                    *vpm.entry(owner.clone()).or_default() += 1;
                } else if let Some(booths) = library_owner.get(guid) {
                    let others: Vec<String> = booths
                        .iter()
                        .filter(|b| *b != booth)
                        .map(|b| tail(b))
                        .collect();
                    let key = if others.is_empty() {
                        "self(other package)".to_string()
                    } else {
                        others.join("+")
                    };
                    *products.entry(key).or_default() += 1;
                } else {
                    unknown += 1;
                    let text: String = guid.iter().map(|b| format!("{b:02x}")).collect();
                    *unknown_all.entry(text).or_default() += 1;
                }
            }
            let mut vpm: Vec<_> = vpm.into_iter().collect();
            vpm.sort();
            let mut products: Vec<_> = products.into_iter().collect();
            products.sort();
            // VPM の持ち主のうち、入っていないプロジェクトの数。
            let lacking: Vec<String> = vpm
                .iter()
                .map(|(name, _)| {
                    let without = manifests
                        .iter()
                        .filter(|(_, names)| !names.contains(name))
                        .count();
                    format!("{name}:{without}")
                })
                .collect();
            eprintln!(
                "pkg {} files={files} refs={} vpm={:?} products={:?} unknown={unknown} lacking={:?}",
                tail(booth),
                refs.len(),
                vpm,
                products,
                lacking
            );
        }
        let mut unknown_all: Vec<_> = unknown_all.into_iter().collect();
        unknown_all.sort_by(|a, b| b.1.cmp(&a.1));
        eprintln!("unknown guids (top 40, by packages):");
        for (guid, count) in unknown_all.iter().take(40) {
            eprintln!("  {guid} {count}");
        }
        eprintln!(
            "owners known: {} guids; projects: {}",
            owners.len(),
            manifests.len()
        );
    }

    #[test]
    fn index_file_with_another_version_is_rebuilt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(FILE_NAME);
        {
            let connection = Connection::open(&path).unwrap();
            connection
                .execute_batch("CREATE TABLE old (x); PRAGMA user_version = 99;")
                .unwrap();
        }
        let connection = open(&path).unwrap();
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, INDEX_VERSION);
        let old: Option<i64> = connection
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE name = 'old'",
                [],
                |row| row.get(0),
            )
            .optional()
            .unwrap();
        assert!(old.is_none());
    }

    #[test]
    fn scan_records_stamps_and_detects_nested_assets_changes() {
        let mut f = fixture();
        let all = sources(&f.library);
        refresh(&mut f.connection, &all, |_, _| {}, || false).unwrap();
        let manifest = f.project.join("Packages").join("vpm-manifest.json");
        std::fs::create_dir_all(manifest.parent().unwrap()).unwrap();
        std::fs::write(&manifest, r#"{"locked":{}}"#).unwrap();

        assert!(scan_states(&f.connection).unwrap().is_empty());
        assert!(project_scan_state(&f.connection, "p1").unwrap().is_none());

        let before = project_stamps(&f.project);
        assert!(before.0.is_some() && before.1.is_some());
        scan_project(&mut f.connection, "p1", &f.project, &[]).unwrap();

        let state = project_scan_state(&f.connection, "p1").unwrap().unwrap();
        assert!(!state.stale && state.complete);
        assert_eq!((state.assets_stamp, state.vpm_stamp), before);
        assert_eq!(scan_states(&f.connection).unwrap().get("p1"), Some(&state));
        // 変更が無ければ同じスタンプになる。
        assert_eq!(project_stamps(&f.project), before);

        // ネストしたフォルダの奥に .meta を追加すると、Assets ルートの mtime が変わらなくてもスタンプが変わる。
        let nested_meta = f.project.join("Assets/Shop/Outfit/extra.png.meta");
        std::fs::write(&nested_meta, format!("guid: {}\n", guid(77))).unwrap();
        let after_add = project_stamps(&f.project);
        assert_ne!(after_add.0, before.0);
        assert_eq!(after_add.1, before.1);

        // 同じ .meta をその場で書き換えてもスタンプが変わる。
        std::fs::write(
            &nested_meta,
            format!("fileFormatVersion: 2\nguid: {}\n", guid(78)),
        )
        .unwrap();
        let after_edit = project_stamps(&f.project);
        assert_ne!(after_edit.0, after_add.0);

        // 削除して元に戻すと、元のスタンプと一致する。
        std::fs::remove_file(&nested_meta).unwrap();
        assert_eq!(project_stamps(&f.project).0, before.0);

        // vpm-manifest.json の変更も検知する。
        std::fs::write(
            &manifest,
            r#"{"locked":{"jp.lilxyzw.liltoon":{"version":"2.4.1"}}}"#,
        )
        .unwrap();
        assert_ne!(project_stamps(&f.project).1, before.1);

        mark_project_stale(&f.connection, "p1").unwrap();
        assert!(
            project_scan_state(&f.connection, "p1")
                .unwrap()
                .unwrap()
                .stale
        );
    }
}
