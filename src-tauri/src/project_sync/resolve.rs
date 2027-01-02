//! 「プロジェクト同期」の競合の解決・同期の途中で Unity が開かれたときの復帰・履歴から過去に戻す
//! （docs/project-sync.md の段階 4）。
//!
//! 競合と復帰は、同期エンジンのデスクトップ画面（vcc-git-sync の `apps/desktop/src/main.rs` の
//! `conflict_view` / `conflict_apply` / `recover_view` / `recover_apply`）を写したもの。履歴と戻す操作は
//! エンジンの `AppService::history` / `restore_view` / `restore_apply_expecting`（画面はエンジンに無い）を呼ぶ。
//! 判断はすべてエンジンが行い、ここは [`super::projects`] と同じ確かめだけを足す。
//!
//! - どのコマンドも、オフの間は「プロジェクト同期はオフです」で断る（`sync.require()?`）。
//! - 書き換えるコマンド（解決の確定・復帰・戻す）はメイン画面からだけ受け付ける。
//! - プロジェクトのパスは、エンジンの一覧にある行のパスだけを扱う（`listed`）。
//! - 戻す時点は、履歴の id（16 進の 4〜64 文字）だけを受け取る（[`commit_id`]）。
//! - 戻すときは、画面で確かめた確認の `head`（完全な id。16 進の 40 か 64 文字）も受け取り（[`plan_head`]）、
//!   エンジンの `restore_apply_expecting` に渡す。エンジンは、確認のあとに履歴の先頭が動いていたときと、
//!   戻す前の同期でほかの PC の変更を受け取ったときは、戻さずに断る（`outcome: refused`）。確認を
//!   受け取らない `restore_apply` は使わない。
//! - 戻すファイル・フォルダと、競合で選んだファイルは、プロジェクトの中の相対パスだけを受け取る
//!   （[`relative_paths`]。空・絶対パス・`:` を含むもの・先頭の `-`・NUL・`..`・`.`・空の区切り（末尾の
//!   1 つを除く）は断る。画面の `relativePathProblem` も同じものを断る）。エンジンも `..`・`.`・空の区切り・
//!   先頭の `/` や `-`・NUL を「パスが不正です」として止め、どちらの時点にも無いパスも止めるが、エンジンは
//!   先頭の `./` を落としてから確かめ、ドライブ（`C:`）や `:` は確かめないので、`.\C:\…` のような書き方も
//!   含めてここで先に断る。
//! - エンジンを呼ぶ処理は `spawn_blocking` で UI スレッドの外で動かす。エンジンのエラーの文はそのまま返す。

use std::path::Path;

use tauri::State;
use vcc_git_sync::conflict::{Choice, ConflictView};
use vcc_git_sync::engine::{
    EngineReport, HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT, HistoryReport, NameChoice,
    NameRepairPlan, NameRepairReport, RestorePlan, RestoreReport,
};
use vcc_git_sync::service::RecoverView;

use super::projects::{listed, main_only, text};
use super::{ProjectSyncState, blocking};

const EMPTY_PATH: &str = "ファイル・フォルダのパスが空です。";
const BAD_TARGET: &str = "戻す時点が分かりません。履歴から選び直してください。";
const BAD_HEAD: &str = "確かめたときの履歴の先頭が分からないため、戻していません。もう一度「この時点といまを比べる」から確かめてください。";
const BAD_FINGERPRINT: &str = "確かめた内容が分からないため、まとめていません。もう一度「名前の重複を直す…」から確かめてください。";

fn not_relative(path: &str) -> String {
    format!("プロジェクトのフォルダの中の相対パスで指定してください: {path}")
}

fn parent_dir(path: &str) -> String {
    format!("「..」を含むパスは使えません: {path}")
}

fn dot_or_empty(path: &str) -> String {
    format!("「.」や空の区切りを含むパスは使えません: {path}")
}

fn leading_dash(path: &str) -> String {
    format!("「-」で始まるパスは使えません: {path}")
}

/// 履歴の id。16 進の 4〜64 文字だけ（エンジンの `resolve_commit` と同じ範囲）。
fn commit_id(target: &str) -> Result<String, String> {
    let target = target.trim();
    if (4..=64).contains(&target.len()) && target.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(target.to_string())
    } else {
        Err(BAD_TARGET.into())
    }
}

/// 画面で確かめた確認（エンジンの `restore_view` が返した `RestorePlan::head`）の履歴の先頭。完全な id
/// （16 進の 40 か 64 文字）だけ。短い id や名前（`HEAD`・`main`）は、エンジンもエラーにする。
pub(crate) fn plan_head(head: &str) -> Result<String, String> {
    let head = head.trim();
    if matches!(head.len(), 40 | 64) && head.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(head.to_string())
    } else {
        Err(BAD_HEAD.into())
    }
}

/// 名前の重複の確認（エンジンの `name_repair_view` が返した `NameRepairPlan::fingerprint`）。16 進の 64 文字だけ。
pub(crate) fn repair_fingerprint(fingerprint: &str) -> Result<String, String> {
    let fingerprint = fingerprint.trim();
    if fingerprint.len() == 64 && fingerprint.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(fingerprint.to_string())
    } else {
        Err(BAD_FINGERPRINT.into())
    }
}

/// 残す方として選んだファイル。パスは確認（エンジンの `name_repair_view`）が出した候補で、エンジンが候補に
/// あるかを確かめる。ここでは相対パスであることだけを確かめる。
pub(crate) fn repair_choices(choices: Vec<NameChoice>) -> Result<Vec<NameChoice>, String> {
    for choice in &choices {
        relative_path(&choice.id)?;
        relative_path(&choice.take)?;
    }
    Ok(choices)
}

/// Windows のドライブ（`C:`）か、区切りで始まるパス。どの OS で動いていても断る。
fn looks_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    Path::new(path).is_absolute()
        || path.starts_with(['/', '\\'])
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

/// プロジェクトの中の相対パス 1 つ。書き方（`\` 区切りなど）の正規化はエンジンが行う。
/// 画面の `relativePathProblem`（src/projectSyncResolve.ts）と同じものを、同じ順で断る。
fn relative_path(raw: &str) -> Result<String, String> {
    let path = raw.trim();
    if path.is_empty() {
        return Err(EMPTY_PATH.into());
    }
    // `:` はドライブ（`.\C:\…` のように前に何か付いても）と NTFS の代替データストリーム。
    if path.contains('\0') || path.contains(':') || looks_absolute(path) {
        return Err(not_relative(path));
    }
    if path.starts_with('-') {
        return Err(leading_dash(path));
    }
    // フォルダを表す末尾の区切りは 1 つだけ認める。
    let body = path.strip_suffix(['/', '\\']).unwrap_or(path);
    if body.split(['/', '\\']).any(|part| part.trim() == "..") {
        return Err(parent_dir(path));
    }
    if body
        .split(['/', '\\'])
        .any(|part| matches!(part.trim(), "" | "."))
    {
        return Err(dot_or_empty(path));
    }
    Ok(path.to_string())
}

/// 戻すファイル・フォルダ。空の一覧はプロジェクト全体。
pub(crate) fn relative_paths(paths: Vec<String>) -> Result<Vec<String>, String> {
    paths.iter().map(|path| relative_path(path)).collect()
}

/// 競合で選んだファイル。パスは競合の画面（エンジンの `conflict_view`）が出したもの。
pub(crate) fn conflict_choices(choices: Vec<Choice>) -> Result<Vec<Choice>, String> {
    choices
        .into_iter()
        .map(|choice| {
            Ok(Choice {
                path: relative_path(&choice.path)?,
                take: choice.take,
            })
        })
        .collect()
}

/// 履歴の 1 ページの件数。既定はエンジンの既定（20 件）、上限はエンジンの上限。
pub(crate) fn page_limit(limit: Option<u32>) -> u32 {
    limit
        .unwrap_or(HISTORY_DEFAULT_LIMIT)
        .clamp(1, HISTORY_MAX_LIMIT)
}

/// 競合の画面。ファイルごとに両方の側で何が起きたかと、片側だけの変更の既定の採用。書き換えない。
#[tauri::command]
pub async fn project_sync_conflict_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<ConflictView, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.conflict_view(&path).map_err(text)
    })
    .await
}

/// 選んだ内容で競合を確定する。採用しない側も退避ブランチと履歴に残る（エンジンの `conflict_apply`）。
#[tauri::command]
pub async fn project_sync_conflict_apply(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    choices: Vec<Choice>,
) -> Result<EngineReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let choices = conflict_choices(choices)?;
        let path = listed(&service, &path)?;
        service.conflict_apply(&path, &choices).map_err(text)
    })
    .await
}

/// 同期の途中で Unity が開かれたときの復帰の画面。作業フォルダは変えない。
#[tauri::command]
pub async fn project_sync_recover_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<RecoverView, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.recover_view(&path).map_err(text)
    })
    .await
}

/// `choice` は `retry`（同期をやり直す）か `record`（この状態を記録する）。Unity が開いている間は
/// エンジンが断る。
#[tauri::command]
pub async fn project_sync_recover_open(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    choice: String,
) -> Result<EngineReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.recover_open(&path, &choice).map_err(text)
    })
    .await
}

/// `main` の履歴（新しい順）。この PC が取り込んだものだけを読む（サーバーには問い合わせない）。
/// `skip` は前のページの `next_skip`。
#[tauri::command]
pub async fn project_sync_history(
    sync: State<'_, ProjectSyncState>,
    path: String,
    skip: Option<u32>,
    limit: Option<u32>,
) -> Result<HistoryReport, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service
            .history(&path, skip.unwrap_or(0), page_limit(limit))
            .map_err(text)
    })
    .await
}

/// ある時点に戻すと、いまと比べて何が増え・減り・変わるか。`paths` が空ならプロジェクト全体。書き換えない。
#[tauri::command]
pub async fn project_sync_restore_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
    target: String,
    paths: Vec<String>,
) -> Result<RestorePlan, String> {
    let service = sync.require()?;
    blocking(move || {
        let target = commit_id(&target)?;
        let paths = relative_paths(paths)?;
        let path = listed(&service, &path)?;
        service.restore_view(&path, &target, &paths).map_err(text)
    })
    .await
}

/// ある時点（の一部）に戻す。`expected_head` は、画面で確かめた確認の `head`。エンジンは先にいつもの同期を
/// 行い、できないとき・確認のあとに履歴の先頭が動いていたとき・その同期でほかの PC の変更を受け取ったときは、
/// 戻さずに理由を返す。戻した結果は新しい記録として積み、履歴は書き換えない。
#[tauri::command]
pub async fn project_sync_restore_apply(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    target: String,
    paths: Vec<String>,
    expected_head: String,
) -> Result<RestoreReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let target = commit_id(&target)?;
        let paths = relative_paths(paths)?;
        let expected_head = plan_head(&expected_head)?;
        let path = listed(&service, &path)?;
        service
            .restore_apply_expecting(&path, &target, &paths, &expected_head)
            .map_err(text)
    })
    .await
}

/// Windows や macOS で同じ名前に見えるファイル（濁点などの文字コードや大文字・小文字だけが違う名前）を
/// 1 つにまとめると、何が起きるか。書き換えない。
#[tauri::command]
pub async fn project_sync_name_repair_view(
    sync: State<'_, ProjectSyncState>,
    path: String,
) -> Result<NameRepairPlan, String> {
    let service = sync.require()?;
    blocking(move || {
        let path = listed(&service, &path)?;
        service.name_repair_view(&path).map_err(text)
    })
    .await
}

/// 確かめた内容（`fingerprint`）のとおりにまとめる。中身が違うものは `choices` で残す方を受け取る。外すファイルは
/// エンジンが `.git` の中に写してから消し、結果は 1 つの記録になる（次の同期で送る）。確認のあとにフォルダが
/// 変わっていたときは、何もせずに `outcome: refused` を返す。
#[tauri::command]
pub async fn project_sync_name_repair_apply(
    view: tauri::Webview,
    sync: State<'_, ProjectSyncState>,
    path: String,
    fingerprint: String,
    choices: Vec<NameChoice>,
) -> Result<NameRepairReport, String> {
    main_only(&view)?;
    let service = sync.require()?;
    blocking(move || {
        let fingerprint = repair_fingerprint(&fingerprint)?;
        let choices = repair_choices(choices)?;
        let path = listed(&service, &path)?;
        service
            .name_repair_apply(&path, &fingerprint, &choices)
            .map_err(text)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use vcc_git_sync::conflict::Take;
    use vcc_git_sync::registry::registry_options;
    use vcc_git_sync::service::AppService;

    /// 利用者のエンジン設定・VCC のフォルダ・資格情報ストア・ネットワークに触れない。
    fn isolated(dir: &Path) -> Arc<AppService> {
        Arc::new(AppService::new(
            registry_options(Some(&dir.join("config.toml")), Some(&dir.join("vcc"))),
            dir.join("app.exe"),
        ))
    }

    #[test]
    fn name_repair_takes_only_a_full_fingerprint_and_relative_choices() {
        let good = "a".repeat(64);
        assert_eq!(repair_fingerprint(&good).unwrap(), good);
        for bad in ["", "abc", &"g".repeat(64), &"a".repeat(40)] {
            assert_eq!(
                repair_fingerprint(bad).unwrap_err(),
                BAD_FINGERPRINT,
                "{bad}"
            );
        }
        let choice = |id: &str, take: &str| NameChoice {
            id: id.to_string(),
            take: take.to_string(),
        };
        assert!(repair_choices(vec![choice("Assets/a.png", "Assets/A.png")]).is_ok());
        assert!(repair_choices(vec![choice("Assets/a.png", "C:/x/a.png")]).is_err());
        assert!(repair_choices(vec![choice("../a.png", "Assets/a.png")]).is_err());
    }

    #[test]
    fn restore_paths_must_be_relative_inside_the_project() {
        for bad in [
            "C:\\Example\\MyWorld\\Assets",
            "C:/Example/x",
            "c:x",
            "/Assets/x",
            "\\Assets\\x",
        ] {
            assert_eq!(relative_path(bad).unwrap_err(), not_relative(bad), "{bad}");
        }
        for bad in [
            "..",
            "../MyWorld",
            "Assets/../../x",
            "Assets\\..\\x",
            "Assets/ .. /x",
        ] {
            assert!(relative_path(bad).unwrap_err().contains(".."), "{bad}");
        }
        for bad in ["", "   ", "\t"] {
            assert_eq!(relative_path(bad).unwrap_err(), EMPTY_PATH, "{bad:?}");
        }
        assert_eq!(
            relative_path("Assets/a\0b").unwrap_err(),
            not_relative("Assets/a\0b")
        );
        // What the engine normalizes itself is passed on as typed (trimmed).
        assert_eq!(relative_path(" Assets/Prefabs ").unwrap(), "Assets/Prefabs");
        assert_eq!(
            relative_path("Assets\\note.txt").unwrap(),
            "Assets\\note.txt"
        );
        assert_eq!(relative_path("Assets/a..b.txt").unwrap(), "Assets/a..b.txt");
        assert_eq!(relative_path("Assets/Prefabs/").unwrap(), "Assets/Prefabs/");
        assert_eq!(
            relative_path("Assets\\Prefabs\\").unwrap(),
            "Assets\\Prefabs\\"
        );
        // Names with Japanese characters, spaces, and dots or dashes inside stay usable.
        for good in [
            "Assets/アバター/衣装 A.prefab",
            "Assets/My World/Scene 1.unity",
            "Assets/.hidden/x.txt",
            "Assets/-dash.txt",
            "Assets/x.prefab.meta",
            "Packages/vpm-manifest.json",
        ] {
            assert_eq!(relative_path(good).unwrap(), good, "{good}");
        }
        // A drive behind `./` or `.\` (the engine strips a leading `./` before its own check and
        // does not look for drives), any `:`, a leading `-`, and `.` or empty segments are refused
        // before the engine is asked.
        for bad in [
            "./C:\\Windows",
            ".\\C:\\Windows\\System32",
            ".\\C:foo",
            "./C:foo",
            "Assets/a:b",
            "Assets/x.txt:stream",
        ] {
            assert_eq!(relative_path(bad).unwrap_err(), not_relative(bad), "{bad}");
        }
        for bad in ["-foo", "--all", " -foo"] {
            assert_eq!(
                relative_path(bad).unwrap_err(),
                leading_dash(bad.trim()),
                "{bad}"
            );
        }
        for bad in [
            ".",
            "./",
            "./Assets",
            "Assets/./x",
            "Assets\\.\\x",
            "Assets//x",
            "Assets\\\\x",
            "Assets/x//",
            "Assets/ /x",
        ] {
            assert_eq!(relative_path(bad).unwrap_err(), dot_or_empty(bad), "{bad}");
        }
        // One bad path refuses the whole list; an empty list is the whole project.
        assert!(relative_paths(vec!["Assets/note.txt".into(), "../x".into()]).is_err());
        assert_eq!(relative_paths(Vec::new()).unwrap(), Vec::<String>::new());
    }

    #[test]
    fn a_point_in_time_is_a_history_id_only() {
        let full = "ca6f5e6aa1b2c3d4e5f60718293a4b5c6d7e8f90";
        assert_eq!(commit_id(full).unwrap(), full);
        assert_eq!(commit_id(" ca6f5e6 ").unwrap(), "ca6f5e6");
        for bad in [
            "",
            "abc",
            "HEAD",
            "HEAD~1",
            "--all",
            "main",
            "ca6f5e6^",
            &"a".repeat(65),
        ] {
            assert_eq!(commit_id(bad).unwrap_err(), BAD_TARGET, "{bad}");
        }
    }

    #[test]
    fn the_confirmed_head_is_a_full_history_id_only() {
        let sha1 = "20177a5c0000000000000000000000000000beef";
        assert_eq!(plan_head(sha1).unwrap(), sha1);
        assert_eq!(plan_head(&format!(" {sha1}\n")).unwrap(), sha1);
        let sha256 = "c".repeat(64);
        assert_eq!(plan_head(&sha256).unwrap(), sha256);
        // Short ids, names, options and wrong lengths are not a plan's head (the engine refuses
        // them too, but they are stopped before the engine is asked).
        for bad in [
            "",
            "   ",
            "20177a5",
            &sha1[..39],
            &format!("{sha1}0"),
            &"c".repeat(63),
            &"c".repeat(65),
            &"g".repeat(40),
            "HEAD",
            "main",
            "--all",
        ] {
            assert_eq!(plan_head(bad).unwrap_err(), BAD_HEAD, "{bad:?}");
        }
    }

    #[test]
    fn restoring_passes_the_confirmed_head_and_checks_it_before_the_engine_is_asked() {
        let source = include_str!("resolve.rs").replace("\r\n", "\n");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        let start = code
            .find("pub async fn project_sync_restore_apply(")
            .unwrap();
        let body = &code[start..];
        let body = &body[..body.find("\n}\n").unwrap()];
        assert!(
            body.contains("expected_head: String,"),
            "the command takes the plan's head"
        );
        let checked = body
            .find("let expected_head = plan_head(&expected_head)?;")
            .expect("the head is checked");
        let looked_up = body.find("listed(&service, &path)?").unwrap();
        let sent = body
            .find(".restore_apply_expecting(&path, &target, &paths, &expected_head)")
            .expect("the checked head goes to the engine");
        assert!(
            checked < looked_up && looked_up < sent,
            "checked before the engine is asked"
        );
        // The engine's restore that does not take the confirmed head is not used.
        assert!(!code.contains(".restore_apply("));
    }

    #[test]
    fn conflict_choices_take_only_relative_paths() {
        let ok = conflict_choices(vec![Choice {
            path: "Assets/note.txt".into(),
            take: Take::Remote,
        }])
        .unwrap();
        assert_eq!(ok[0].path, "Assets/note.txt");
        assert_eq!(ok[0].take, Take::Remote);
        // Paths as the engine's conflict view reports them (git paths: `/`-separated, relative,
        // without `.`, `..` or empty segments) pass unchanged.
        for good in [
            "Assets/Scenes/Main.unity",
            "Assets/アバター/衣装 A.prefab",
            "Assets/My World/.gitkeep",
            "Packages/manifest.json",
            ".gitattributes",
        ] {
            let ok = conflict_choices(vec![Choice {
                path: good.into(),
                take: Take::Local,
            }])
            .unwrap();
            assert_eq!(ok[0].path, good);
        }
        for bad in [
            "C:\\Example\\note.txt",
            "../note.txt",
            "",
            "./C:\\Windows",
            "Assets/./note.txt",
            "Assets/a:b",
        ] {
            assert!(
                conflict_choices(vec![Choice {
                    path: bad.into(),
                    take: Take::Local,
                }])
                .is_err(),
                "{bad}"
            );
        }
        // The screen sends `{ path, take: "local" | "remote" }`.
        let parsed: Vec<Choice> =
            serde_json::from_str(r#"[{"path":"Assets/a.txt","take":"local"}]"#).unwrap();
        assert_eq!(parsed[0].take, Take::Local);
        assert!(serde_json::from_str::<Vec<Choice>>(r#"[{"path":"a","take":"both"}]"#).is_err());
    }

    #[test]
    fn history_pages_default_to_the_engine_default_and_stay_in_range() {
        assert_eq!(page_limit(None), HISTORY_DEFAULT_LIMIT);
        assert_eq!(HISTORY_DEFAULT_LIMIT, 20);
        assert_eq!(page_limit(Some(0)), 1);
        assert_eq!(page_limit(Some(100_000)), HISTORY_MAX_LIMIT);
    }

    #[test]
    fn an_unlisted_project_is_refused_before_the_engine_is_asked() {
        let dir = tempfile::tempdir().unwrap();
        let service = isolated(dir.path());
        let elsewhere = dir.path().join("MyWorld");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let err = listed(&service, &elsewhere.display().to_string()).unwrap_err();
        assert_eq!(err, "一覧にないフォルダです");
        // Nothing was written next to the isolated config.
        assert!(!dir.path().join("config.toml").exists());
    }

    #[test]
    fn every_command_refuses_while_off_runs_off_the_ui_thread_and_checks_its_input() {
        let source = include_str!("resolve.rs").replace("\r\n", "\n");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        let mutating = [
            "project_sync_conflict_apply",
            "project_sync_recover_open",
            "project_sync_restore_apply",
            "project_sync_name_repair_apply",
        ];
        let mut names = Vec::new();
        for (at, _) in code.match_indices("#[tauri::command]") {
            let body = &code[at..];
            let body = &body[..body.find("\n}\n").unwrap()];
            let name = body
                .split("pub async fn ")
                .nth(1)
                .and_then(|rest| rest.split('(').next())
                .expect("commands are async");
            names.push(name);
            assert!(body.contains("sync.require()?"), "{name} refuses while off");
            assert!(body.contains("blocking("), "{name} uses spawn_blocking");
            assert!(
                body.contains("listed(&service, &path)?"),
                "{name} checks the project against the list"
            );
            assert!(
                body.contains(".map_err(text)"),
                "{name} keeps the engine's text"
            );
            if mutating.contains(&name) {
                assert!(
                    body.contains("main_only(&view)?"),
                    "{name} is main-window only"
                );
            } else {
                assert!(!body.contains("view: tauri::Webview"), "{name} only reads");
            }
            if body.contains("paths: Vec<String>") {
                assert!(
                    body.contains("relative_paths(paths)?"),
                    "{name} checks paths"
                );
                assert!(
                    body.contains("commit_id(&target)?"),
                    "{name} checks the point"
                );
            }
            if body.contains("choices: Vec<NameChoice>") {
                assert!(
                    body.contains("repair_choices(choices)?"),
                    "{name} checks the chosen paths"
                );
                assert!(
                    body.contains("repair_fingerprint(&fingerprint)?"),
                    "{name} checks the confirmed plan"
                );
            }
            if body.contains("choices: Vec<Choice>") {
                assert!(
                    body.contains("conflict_choices(choices)?"),
                    "{name} checks paths"
                );
            }
        }
        assert_eq!(
            names,
            [
                "project_sync_conflict_view",
                "project_sync_conflict_apply",
                "project_sync_recover_view",
                "project_sync_recover_open",
                "project_sync_history",
                "project_sync_restore_view",
                "project_sync_restore_apply",
                "project_sync_name_repair_view",
                "project_sync_name_repair_apply",
            ]
        );
        // Every command is registered.
        let lib = include_str!("../lib.rs");
        for name in names {
            assert!(
                lib.contains(&format!("project_sync::resolve::{name},")),
                "{name} is registered"
            );
        }
    }
}
