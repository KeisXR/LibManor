//! Unity のエディタ拡張（docs/unity-projects.md の段階 4）からの問い合わせ。拡張は Unity の中に
//! VRCLibMan の窓を出し、いま開いているプロジェクトに入っている商品・まだ入っていない対応アセットを並べ、
//! 押した商品のパッケージを Unity の Import 画面に渡す。
//!
//! - 受けるのは受信口の `/unity/*` だけ。`/mcp/` と同じく、`Origin` のある要求（ウェブページと
//!   ブラウザ拡張）は断り、設定でオンのとき（`unity_bridge_enabled`、既定オフ）だけ、専用のコード
//!   （`unity_bridge_token`）の Bearer で通す。コードはオンのときだけアプリデータの `unity-token` に置く。
//! - 判定・検査・取り出しはアプリの規則をそのまま使う（`unity_index`・`package_check`・
//!   `unity_handoff`）。拡張は表示と `AssetDatabase.ImportPackage` だけを持つ。
//! - プロジェクトのフォルダには書き込まない。調べるのは一覧にあるプロジェクトだけ。
use crate::db;
use crate::mcp_api::{self, constant_eq, generate_token, token_ok, write_private};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;
use tauri::AppHandle;

/// アプリデータに置く、エディタ拡張が読む認証コードのファイル名。
pub(crate) const TOKEN_FILE: &str = "unity-token";
const ENABLED_KEY: &str = "unity_bridge_enabled";
const AUTO_THUMB_KEY: &str = "unity_bridge_auto_thumb";
const TOKEN_KEY: &str = "unity_bridge_token";
pub(crate) const BODY_LIMIT: usize = 16 * 1024;
const PACKAGE_BODY_LIMIT: usize = 256 * 1024;
pub(crate) const IMPORT_PROTOCOL: u32 = 5;
/// プロジェクトのサムネイル送信（Base64 JSON）の上限。1200×900 の PNG を余裕を持って受ける。
pub(crate) const PROJECT_THUMB_BODY_LIMIT: usize = 8 * 1024 * 1024;
/// ビジュアル改変履歴の自動撮影送信（全身＋顔アップ Base64 PNG ＋スナップショット JSON）の上限。
pub(crate) const VISUAL_CAPTURE_BODY_LIMIT: usize = 16 * 1024 * 1024;
pub(crate) const PROJECTS_CHANGED_EVENT: &str = "unity-projects-changed";
/// アプリのローカルデータに写すエディタ拡張のフォルダ（ALCOM のユーザーパッケージに足す）。
pub(crate) const PACKAGE_FOLDER: &str = "unity-package";
pub(crate) const PACKAGE_NAME: &str = "app.vrclibman.unity";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    /// いまのプロジェクトについて前に調べた結果と、まだ入っていない対応アセット。調べ直さない。
    Project,
    /// プロジェクトを調べ直してから `Project` と同じものを返す。
    Scan,
    /// 商品の手元のファイルと、中の Unity パッケージ。
    Files,
    /// 渡す前の確かめ（足りないもの・要らない同梱版・もう入っている）。
    Check,
    /// 選んだパッケージを検査する。この時点ではパスを渡さない。
    Inspect,
    /// 検査結果と今回の選択を照合し、Unity が読むパスを返す。
    Prepare,
    /// 検査中・確認中の要求を、同じプロジェクトから中止する。
    Cancel,
    ImportResult,
    AvatarSet,
    AvatarPortraits,
    AvatarPortrait,
    /// ライブラリ全体を探す（MCP の `search_library` と同じ規則）。このプロジェクトに入っているかを添える。
    Search,
    /// 商品の小さいサムネイル（PNG）。ほかの問い合わせを待たせないよう、受信口は別に答える。
    Thumb,
    /// プロジェクトのサムネイルを Unity から受け取って保存する（自動取得・手動撮影）。
    ProjectThumb,
    /// アプリのメイン画面で該当商品またはプロジェクト詳細を前面に開く。
    Open,
    /// ローカル履歴（試験的）の有効状態確認。
    HistoryStatus,
    /// Unity エディタ拡張からの協調保存開始（StartAssetEditing 済み）。
    HistoryBegin,
    /// 協調保存の進行・終了待ち状態の照会。
    HistoryPoll,
    /// Unity エディタ拡張からの協調保存終了応答（StopAssetEditing 完了＋Reload 世代照合）。
    HistoryEnd,
    /// R13: 導入前保存確定後にパッケージ投入予定を導入 ID 付きで永続記録する。
    HistoryImportPlan,
    /// R13: パッケージ導入の開始・完了・キャンセル・失敗を永続記録する。
    HistoryImportMark,
    /// ビジュアル改変履歴のプロジェクト設定・アバター基準構図アンカーの照会。
    VisualConfig,
    /// ビジュアル改変履歴の隔離自動撮影結果（全身＋顔アップ・構図・スナップショット）の受信。
    VisualCapture,
}

/// 問い合わせの答え。サムネイルだけ画像、開く操作は画面ルートで返す。
pub(crate) enum BridgeReply {
    Json(Value),
    Png(Vec<u8>),
    Open { route: String },
}

pub(crate) fn route(path: &str) -> Option<Route> {
    match path {
        "/unity/project" => Some(Route::Project),
        "/unity/scan" => Some(Route::Scan),
        "/unity/files" => Some(Route::Files),
        "/unity/check" => Some(Route::Check),
        "/unity/inspect" => Some(Route::Inspect),
        "/unity/prepare" => Some(Route::Prepare),
        "/unity/cancel" => Some(Route::Cancel),
        "/unity/import-result" => Some(Route::ImportResult),
        "/unity/avatar-set" => Some(Route::AvatarSet),
        "/unity/avatar-portraits" => Some(Route::AvatarPortraits),
        "/unity/avatar-portrait" => Some(Route::AvatarPortrait),
        "/unity/search" => Some(Route::Search),
        "/unity/thumb" => Some(Route::Thumb),
        "/unity/project-thumb" => Some(Route::ProjectThumb),
        "/unity/open" => Some(Route::Open),
        "/unity/history-status" => Some(Route::HistoryStatus),
        "/unity/history-begin" => Some(Route::HistoryBegin),
        "/unity/history-poll" => Some(Route::HistoryPoll),
        "/unity/history-end" => Some(Route::HistoryEnd),
        "/unity/history-import-plan" => Some(Route::HistoryImportPlan),
        "/unity/history-import-mark" => Some(Route::HistoryImportMark),
        "/unity/visual-config" => Some(Route::VisualConfig),
        "/unity/visual-capture" => Some(Route::VisualCapture),
        _ => None,
    }
}

impl Route {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Route::Project => "project",
            Route::Scan => "scan",
            Route::Files => "files",
            Route::Check => "check",
            Route::Inspect => "inspect",
            Route::Prepare => "prepare",
            Route::Cancel => "cancel",
            Route::ImportResult => "import-result",
            Route::AvatarSet => "avatar-set",
            Route::AvatarPortraits => "avatar-portraits",
            Route::AvatarPortrait => "avatar-portrait",
            Route::Search => "search",
            Route::Thumb => "thumb",
            Route::ProjectThumb => "project-thumb",
            Route::Open => "open",
            Route::HistoryStatus => "history-status",
            Route::HistoryBegin => "history-begin",
            Route::HistoryPoll => "history-poll",
            Route::HistoryEnd => "history-end",
            Route::HistoryImportPlan => "history-import-plan",
            Route::HistoryImportMark => "history-import-mark",
            Route::VisualConfig => "visual-config",
            Route::VisualCapture => "visual-capture",
        }
    }

    pub(crate) fn body_limit(self) -> usize {
        match self {
            Route::ProjectThumb | Route::AvatarPortrait => PROJECT_THUMB_BODY_LIMIT,
            Route::VisualCapture => VISUAL_CAPTURE_BODY_LIMIT,
            // UTF-8 editor YAML plus JSON escaping. The decoded sum is capped at 32 MiB.
            Route::HistoryBegin => 64 * 1024 * 1024,
            Route::Check | Route::Inspect | Route::AvatarPortraits => PACKAGE_BODY_LIMIT,
            _ => BODY_LIMIT,
        }
    }
}

// ---- 設定と認証コード ----

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityBridgeStatus {
    pub enabled: bool,
    /// アップロード時に Unity 拡張からプロジェクトサムネイルを自動取得するか（既定オフ）。
    pub auto_thumb: bool,
    /// ALCOM のユーザーパッケージに足すフォルダ。オフのとき・用意できないときは空。
    pub folder: String,
    /// 用意したエディタ拡張の版（アプリと同じ）。
    pub version: String,
    /// 用意できなかったときの理由。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub(crate) fn enabled(connection: &Connection) -> Result<bool, String> {
    Ok(db::setting(connection, ENABLED_KEY)?.as_deref() == Some("1"))
}

pub(crate) fn auto_thumb_enabled(connection: &Connection) -> Result<bool, String> {
    Ok(db::setting(connection, AUTO_THUMB_KEY)?.as_deref() == Some("1"))
}

pub(crate) fn save_auto_thumb(connection: &Connection, on: bool) -> Result<(), String> {
    db::set_setting(connection, AUTO_THUMB_KEY, if on { "1" } else { "0" })
}

/// 保存した認証コード。無ければ作る。
fn token(connection: &Connection) -> Result<String, String> {
    if let Some(existing) = db::setting(connection, TOKEN_KEY)?
        && token_ok(&existing)
    {
        return Ok(existing);
    }
    let token = generate_token();
    db::set_setting(connection, TOKEN_KEY, &token)?;
    Ok(token)
}

pub(crate) fn stored_token(connection: &Connection) -> String {
    db::setting(connection, TOKEN_KEY)
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// 有効なときだけ認証コードのファイルを置き、無効なら消す。起動時と設定の変更のたびに呼ぶ。
pub(crate) fn sync_token_file(connection: &Connection, data_dir: &Path) -> Result<(), String> {
    let path = data_dir.join(TOKEN_FILE);
    if !enabled(connection)? {
        return match std::fs::remove_file(&path) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("Unity の連携のファイルを消せません: {err}"))
            }
            _ => Ok(()),
        };
    }
    let token = token(connection)?;
    write_private(&path, &token).map_err(|err| format!("Unity の連携のファイルを書けません: {err}"))
}

pub(crate) fn save(connection: &mut Connection, data_dir: &Path, on: bool) -> Result<(), String> {
    let transaction = connection
        .transaction()
        .map_err(|err| format!("設定を保存できません: {err}"))?;
    db::set_setting(&transaction, ENABLED_KEY, if on { "1" } else { "0" })?;
    if on {
        token(&transaction)?;
    }
    transaction
        .commit()
        .map_err(|err| format!("設定を保存できません: {err}"))?;
    sync_token_file(connection, data_dir)
}

/// 認証コードを作り直す。開いている Unity の窓は、次の問い合わせで新しいファイルを読む。
pub(crate) fn regenerate(connection: &Connection, data_dir: &Path) -> Result<(), String> {
    db::set_setting(connection, TOKEN_KEY, &generate_token())?;
    sync_token_file(connection, data_dir)
}

// ---- 同梱したエディタ拡張の用意 ----

/// 前回写したファイルの一覧（新しい版に無いものだけを消すため）。
const FILE_LIST: &str = ".vrclibman-files";

fn bundled_package(app: &AppHandle) -> Option<std::path::PathBuf> {
    use tauri::Manager;
    // 開発中は、前回のビルドで展開された古いスクリプトを優先しない。
    if cfg!(debug_assertions) {
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(match app.config().identifier.as_str() {
                crate::library_migration::NEW_ID => "../dist-artifacts/libmanor-unity",
                crate::library_migration::PREVIEW_ID => "../dist-artifacts/preview-unity",
                _ => PACKAGE_FOLDER,
            })
            .join(PACKAGE_NAME);
        return source.join("package.json").is_file().then_some(source);
    }
    app.path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join(PACKAGE_FOLDER).join(PACKAGE_NAME))
        .filter(|dir| dir.join("package.json").is_file())
}

/// 開発版と配布版の起動順で参照先のスクリプトが入れ替わらないように分ける。
pub(crate) const DEV_PACKAGE_FOLDER: &str = "unity-package-dev";

pub(crate) fn package_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    let folder = if cfg!(debug_assertions) {
        DEV_PACKAGE_FOLDER
    } else {
        PACKAGE_FOLDER
    };
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join(folder).join(PACKAGE_NAME))
        .map_err(|_| "アプリのデータフォルダが見つかりません".to_string())
}

pub(crate) fn package_version(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("package.json")).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    if value.get("name")?.as_str()? != PACKAGE_NAME {
        return None;
    }
    value.get("version")?.as_str().map(str::to_string)
}

fn package_files(source: &Path) -> Result<Vec<std::path::PathBuf>, String> {
    let mut files = Vec::new();
    for entry in walkdir::WalkDir::new(source)
        .follow_links(false)
        .min_depth(1)
    {
        let entry = entry.map_err(|_| "同梱したエディタ拡張を読めません")?;
        if !entry.file_type().is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|_| "同梱したエディタ拡張を読めません")?
            .to_path_buf();
        let hidden = relative
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with('.'));
        if !hidden {
            files.push(relative);
        }
    }
    files.sort();
    Ok(files)
}

/// `package.json` を最後に置き換え、前回写したファイルのうち新しい版に無いものだけを消す。
pub(crate) fn install_package(
    source: &Path,
    target: &Path,
    license: Option<&Path>,
) -> Result<(), String> {
    use crate::extension_package::{safe_relative, write_replacing};
    use std::collections::BTreeSet;
    use std::path::PathBuf;
    if package_version(source).is_none() {
        return Err("同梱したエディタ拡張のバージョンを読めません".into());
    }
    std::fs::create_dir_all(target).map_err(|_| "エディタ拡張のフォルダを作れません")?;
    let mut files = package_files(source)?;
    let manifest = PathBuf::from("package.json");
    files.retain(|file| file != &manifest);
    let mut written = BTreeSet::new();
    for file in &files {
        let bytes =
            std::fs::read(source.join(file)).map_err(|_| "同梱したエディタ拡張を読めません")?;
        write_replacing(&target.join(file), &bytes)?;
        written.insert(file.clone());
    }
    if let Some(license) = license
        && let Ok(bytes) = std::fs::read(license)
    {
        write_replacing(&target.join("LICENSE"), &bytes)?;
        written.insert(PathBuf::from("LICENSE"));
    }
    let manifest_bytes =
        std::fs::read(source.join(&manifest)).map_err(|_| "同梱したエディタ拡張を読めません")?;
    write_replacing(&target.join(&manifest), &manifest_bytes)?;
    written.insert(manifest);
    let list_path = target.join(FILE_LIST);
    let previous = std::fs::read_to_string(&list_path).unwrap_or_default();
    for line in previous.lines() {
        let old = PathBuf::from(line.replace('\\', "/"));
        if !safe_relative(&old) || written.contains(&old) {
            continue;
        }
        let path = target.join(&old);
        if std::fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_file()) {
            let _ = std::fs::remove_file(&path);
        }
    }
    let list: Vec<String> = written
        .iter()
        .map(|file| file.to_string_lossy().replace('\\', "/"))
        .collect();
    write_replacing(&list_path, format!("{}\n", list.join("\n")).as_bytes())
}

/// 実際に Unity が参照する版を返す。新版のファイル差分を旧版で修復しない。
fn prepare_package(
    source: &Path,
    target: &Path,
    bundled: &str,
    license: Option<&Path>,
) -> Result<String, String> {
    if let Some(installed) = package_version(target)
        && (crate::extension_package::installed_is_newer(&installed, bundled)
            || (installed == bundled && !package_files_differ(source, target)))
    {
        return Ok(installed);
    }
    install_package(source, target, license)?;
    Ok(bundled.to_string())
}

// 同じ版でも既存スクリプト・asmdef・meta の差し替えや削除を見逃さない。
fn package_files_differ(source: &Path, target: &Path) -> bool {
    let Ok(files) = package_files(source) else {
        return true;
    };
    let Ok(previous) = std::fs::read_to_string(target.join(FILE_LIST)) else {
        return true;
    };
    if previous.lines().any(|file| {
        file != "LICENSE"
            && files
                .binary_search(&std::path::PathBuf::from(file))
                .is_err()
    }) {
        return true;
    }
    files.iter().any(|file| {
        let dest = target.join(file);
        let Ok(bytes) = std::fs::read(source.join(file)) else {
            return true;
        };
        !std::fs::symlink_metadata(&dest)
            .is_ok_and(|meta| meta.is_file() && meta.len() == bytes.len() as u64)
            || !std::fs::read(dest).is_ok_and(|copy| bytes == copy)
    })
}

/// オンのとき、起動時と設定の変更時に同梱版を決まったフォルダへ用意する。
/// オフにしてもフォルダは消さない（ALCOM が参照しているかもしれないため）。
pub(crate) fn status(app: &AppHandle, on: bool, auto_thumb: bool) -> UnityBridgeStatus {
    let bundled = bundled_package(app);
    let version = bundled
        .as_deref()
        .and_then(package_version)
        .unwrap_or_default();
    if !on {
        return UnityBridgeStatus {
            enabled: false,
            auto_thumb,
            folder: String::new(),
            version,
            error: None,
        };
    }
    let prepared = (|| {
        let source =
            bundled.ok_or("同梱したエディタ拡張が見つかりません。アプリを入れ直してください")?;
        let target = package_dir(app)?;
        let license = crate::extension_package::license_file(app);
        let actual = prepare_package(&source, &target, &version, license.as_deref())?;
        Ok::<_, String>((target.display().to_string(), actual))
    })();
    match prepared {
        Ok((folder, version)) => UnityBridgeStatus {
            enabled: true,
            auto_thumb,
            folder,
            version,
            error: None,
        },
        Err(error) => UnityBridgeStatus {
            enabled: true,
            auto_thumb,
            folder: String::new(),
            version,
            error: Some(error),
        },
    }
}

/// `Packages/manifest.json` に書く `file:` 参照（Windows の `\\?\` を外し、`/` 区切りにそろえる）。
pub(crate) fn manifest_file_reference(package_dir: &Path) -> Result<String, String> {
    let raw = package_dir
        .to_str()
        .ok_or_else(|| "エディタ拡張のフォルダのパスを読み取れませんでした".to_string())?;
    let cleaned = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!("//{rest}"))
        .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_string))
        .unwrap_or_else(|| raw.to_string())
        .replace('\\', "/");
    let trimmed = cleaned.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("エディタ拡張のフォルダが見つかりません".into());
    }
    Ok(format!("file:{trimmed}"))
}

/// 書き換える `Packages/manifest.json` の大きさの上限。実際のものは数 KB。
const MAX_MANIFEST_BYTES: u64 = 4 * 1024 * 1024;

/// リンク（シンボリックリンク・ジャンクション）か。Windows の std は、名前の代わりになる再解析ポイント
/// （シンボリックリンクとジャンクション）を `is_symlink` とする。OneDrive のファイルなど、ほかの再解析
/// ポイントは普通のファイルとして扱う（同期フォルダに置いたプロジェクトを拒まないため）。
fn is_link(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

/// `manifest.json` を書き換えてよいかを確かめる。プロジェクトのフォルダ・`Packages`・`manifest.json` の
/// どれかがリンクなら、書き換えがプロジェクトの外に及ぶ（リンク先を書き換える・リンクを普通のファイルで
/// 置き換える）ので拒む。たどった先がプロジェクトの中に留まることも確かめる。
fn checked_manifest(
    project_dir: &Path,
    packages_dir: &Path,
    manifest_path: &Path,
) -> Result<std::fs::Metadata, String> {
    let linked = "プロジェクトのフォルダか Packages/manifest.json がリンクになっているため、書き換えませんでした";
    if is_link(project_dir) || is_link(packages_dir) || is_link(manifest_path) {
        return Err(linked.into());
    }
    let meta = std::fs::symlink_metadata(manifest_path)
        .ok()
        .filter(|meta| meta.file_type().is_file())
        .ok_or_else(|| "このプロジェクトに Packages/manifest.json が見つかりません".to_string())?;
    let root = std::fs::canonicalize(project_dir)
        .map_err(|_| "プロジェクトのフォルダを確認できませんでした".to_string())?;
    let target = std::fs::canonicalize(manifest_path)
        .map_err(|_| "Packages/manifest.json を確認できませんでした".to_string())?;
    if !target.starts_with(&root) || target == root {
        return Err(linked.into());
    }
    Ok(meta)
}

/// 利用者が「このプロジェクトに追加」を押したときだけ、`Packages/manifest.json` の
/// `dependencies` に `app.vrclibman.unity` の `file:` 参照を書き足す。
/// ほかの項目と並び順は変えず、一時ファイルへ書いてから置き換える。
pub(crate) fn add_to_project_manifest(
    project_dir: &Path,
    package_dir: &Path,
) -> Result<(), String> {
    update_project_manifest(project_dir, package_dir, false)
}

/// 単体の修復だけに既存キーの置き換えを許す。確認後の VPM 変更や手動導入も再検査する。
pub(crate) fn update_project_manifest(
    project_dir: &Path,
    package_dir: &Path,
    repair: bool,
) -> Result<(), String> {
    use std::io::{Read, Write};
    let packages_dir = project_dir.join("Packages");
    let manifest_path = packages_dir.join("manifest.json");
    let manifest_meta = checked_manifest(project_dir, &packages_dir, &manifest_path)?;
    let protected = "VPM または手動で導入した Unity 拡張は置き換えられません";
    if packages_dir.join(PACKAGE_NAME).try_exists().unwrap_or(true) {
        return Err(protected.into());
    }
    match std::fs::read_to_string(packages_dir.join("vpm-manifest.json")) {
        Ok(json) if crate::unity_projects::vpm_has_bridge(&json) == Some(false) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Ok(json) if crate::unity_projects::vpm_has_bridge(&json) == Some(true) => {
            return Err(protected.into());
        }
        _ => return Err("VPM の導入状況を確認できないため、参照を変更しませんでした".into()),
    }
    if manifest_meta.len() > MAX_MANIFEST_BYTES {
        return Err("Packages/manifest.json が大きすぎるため、書き換えませんでした".into());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&manifest_path)
        .and_then(|file| file.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| "Packages/manifest.json を読めませんでした".to_string())?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("Packages/manifest.json が大きすぎるため、書き換えませんでした".into());
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| "Packages/manifest.json を読めませんでした".to_string())?;
    let stripped = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let mut root: Value = serde_json::from_str(stripped).map_err(|_| {
        "Packages/manifest.json の形式を読めないため、書き換えませんでした".to_string()
    })?;
    let Some(object) = root.as_object_mut() else {
        return Err("Packages/manifest.json の形式を読めないため、書き換えませんでした".into());
    };
    let deps_entry = object
        .entry("dependencies".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    let Some(deps) = deps_entry.as_object_mut() else {
        return Err(
            "Packages/manifest.json の dependencies を読めないため、書き換えませんでした".into(),
        );
    };
    let reference = manifest_file_reference(package_dir)?;
    let previous = match (repair, deps.get(PACKAGE_NAME)) {
        (false, None) => None,
        (true, Some(Value::String(old)))
            if crate::unity_projects::foreign_bridge_reference(
                old,
                crate::unity::Os::current(),
            ) =>
        {
            Some(Value::String(old.clone()).to_string())
        }
        _ => return Err("Unity 拡張の参照が変わりました。一覧を更新して確認してください".into()),
    };
    deps.insert(PACKAGE_NAME.to_string(), Value::String(reference));
    let formatted = if let Some(old) = previous {
        // 他の依存関係の改行・空白や BOM もそのままにして参照だけを変える。
        let replacement = root["dependencies"][PACKAGE_NAME].to_string();
        let updated = text.replacen(&old, &replacement, 1);
        if serde_json::from_str::<Value>(updated.trim_start_matches('\u{feff}'))
            .ok()
            .as_ref()
            != Some(&root)
        {
            return Err("Unity 拡張の参照だけを安全に置き換えられませんでした".into());
        }
        updated
    } else {
        let mut formatted = serde_json::to_string_pretty(&root)
            .map_err(|_| "Packages/manifest.json を作れませんでした".to_string())?;
        formatted.push('\n');
        formatted
    };
    let mut temporary = tempfile::NamedTempFile::new_in(&packages_dir)
        .map_err(|_| "Packages/manifest.json に書き込めませんでした".to_string())?;
    temporary
        .write_all(formatted.as_bytes())
        .map_err(|_| "Packages/manifest.json に書き込めませんでした".to_string())?;
    checked_manifest(project_dir, &packages_dir, &manifest_path)?;
    if std::fs::read_to_string(&manifest_path).as_ref().ok() != Some(&text) {
        return Err(
            "操作中に Packages/manifest.json が変更されたため、書き込みを中止しました".into(),
        );
    }
    temporary
        .persist(&manifest_path)
        .map_err(|_| "Packages/manifest.json を置き換えられませんでした".to_string())?;
    Ok(())
}

// ---- 受信口での判定 ----

/// 受信口に `/unity/` が届いたときの判定。ブラウザは POST に Origin を必ず付けるので、
/// Origin のある要求はウェブページかブラウザ拡張であり、ここでは受けない。
pub(crate) fn gate(
    method: &str,
    path: &str,
    origin: Option<&str>,
    authorization: Option<&str>,
    enabled: bool,
    expected: &str,
    locked: bool,
) -> Result<Route, (u16, &'static str)> {
    hello_gate(method, origin, enabled)?;
    if locked {
        return Err((
            429,
            "接続の試行が多すぎます。30 秒待ってからもう一度お試しください",
        ));
    }
    let provided = authorization
        .map(str::trim)
        .and_then(|value| {
            value
                .strip_prefix("Bearer ")
                .or_else(|| value.strip_prefix("bearer "))
        })
        .map(str::trim)
        .unwrap_or("");
    if !token_ok(expected) || !constant_eq(provided.as_bytes(), expected.as_bytes()) {
        return Err((
            401,
            "接続用のコードが違います。アプリの「設定 → Unity → Unity の中から使う」を確認してください",
        ));
    }
    route(path.split('?').next().unwrap_or("")).ok_or((
        404,
        "この操作には対応していません。アプリ本体とエディタ拡張のバージョンをそろえてください",
    ))
}

/// `/unity/hello` の証明のラベル（`mcp_api::server_proof`）。エディタ拡張の Bridge.cs と同じ文字列。
pub(crate) const PROOF_LABEL: &[u8] = b"vrclibman-unity-server-proof-v1";

/// `gate` の前半（Origin・POST・設定）。コードを使わない `/unity/hello` も同じ条件で断る。
pub(crate) fn hello_gate(
    method: &str,
    origin: Option<&str>,
    enabled: bool,
) -> Result<(), (u16, &'static str)> {
    if origin.is_some() {
        return Err((403, "Unity の連携は、ブラウザからは使えません"));
    }
    if !method.eq_ignore_ascii_case("POST") {
        return Err((405, "この操作には対応していません"));
    }
    if !enabled {
        return Err((
            403,
            "アプリの「設定 → Unity」で「Unity の中から使う」をオンにしてください",
        ));
    }
    Ok(())
}

// ---- 問い合わせ ----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectBody {
    /// Unity のプロジェクトのフォルダ（`Application.dataPath` の親）。
    project: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilesBody {
    booth_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchBody {
    project: String,
    #[serde(flatten)]
    filters: mcp_api::UnitySearch,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenBody {
    #[serde(default)]
    booth_id: String,
    #[serde(default)]
    project: String,
}

/// 検索で返す数の上限（MCP と同じ）。
const SEARCH_LIMIT: usize = 50;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageBody {
    project: String,
    #[serde(default)]
    import_protocol: u32,
    #[serde(default)]
    request_id: String,
    /// 手元のファイル（`/unity/files` が返したもの）。ライブラリかリモートの中だけ受ける。
    #[serde(default)]
    path: String,
    #[serde(default)]
    entries: Vec<String>,
    /// `inspect` で、複数のファイルから続けて取り出すとき（`path` と `entries` の代わり）。
    /// 1 回で取り出し、別の zip の同じ名前のパッケージが前のものを上書きしないようにする。
    #[serde(default)]
    files: Vec<PackageFileBody>,
    #[serde(default)]
    booth_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PackageFileBody {
    path: String,
    #[serde(default)]
    entries: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectThumbBody {
    project: String,
    /// `"manual"`（窓のボタンから撮影）または `"auto"`（アップロード時の自動取得）。
    #[serde(default)]
    mode: String,
    /// 真のときは画像を送らず、取得を受け付けるかだけ確認する。
    #[serde(default)]
    check_only: bool,
    /// アプリの画面で選んだサムネイルを、Unity 窓からの撮影で置き換えてよいか（利用者が確認済みなら真）。
    /// この欄を送らない古い版の Unity 拡張は確認の流れを持たないため、従来どおり置き換える。
    #[serde(default)]
    overwrite: Option<bool>,
    #[serde(default)]
    image_base64: String,
}

/// Unity 窓からの撮影が、アプリで選んだサムネイルを置き換えてよいか。自動取得では常に偽。
fn allow_manual_thumb_overwrite(manual: bool, overwrite: Option<bool>) -> bool {
    manual && overwrite.unwrap_or(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseBody {
    import_protocol: u32,
    project: String,
    operation_id: String,
    #[serde(default)]
    indices: Vec<usize>,
    #[serde(default)]
    confirmed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelBody {
    import_protocol: u32,
    project: String,
    request_id: String,
}

fn check_protocol(protocol: u32, id: &str) -> Result<(), (u16, String)> {
    if protocol != IMPORT_PROTOCOL {
        let action = if protocol < IMPORT_PROTOCOL {
            "本体の「設定 → Unity」で手順を確認して拡張を更新してください。ALCOM や VCC で追加した場合は、そちらで更新してください。"
        } else {
            "本体を更新してください。"
        };
        return Err(bad_request(&format!(
            "取り込み手順のバージョンが異なります（本体 {IMPORT_PROTOCOL}、拡張 {protocol}）。Unity を閉じて{action}"
        )));
    }
    if !crate::mcp_api::token_ok(id) {
        return Err(bad_request("操作の識別子を読めません"));
    }
    Ok(())
}

fn bad_request(message: &str) -> (u16, String) {
    (400, message.to_string())
}

fn internal(error: String) -> (u16, String) {
    (500, error)
}

/// プロジェクトを一覧から探す。一覧に無いプロジェクトは調べない（任意のフォルダを歩かない）。
fn find_project(
    app: &AppHandle,
    folder: &str,
) -> Result<crate::unity_projects::UnityProject, (u16, String)> {
    if folder.trim().is_empty() {
        return Err(bad_request("プロジェクトのフォルダを読めません"));
    }
    let projects = crate::commands::unity_project_list_blocking(app)
        .map_err(internal)?
        .projects;
    find_project_in(projects, folder)
}

/// プロジェクトの一覧から、そのフォルダのものを選ぶ。一覧に無ければ 404。
fn find_project_in(
    projects: Vec<crate::unity_projects::UnityProject>,
    folder: &str,
) -> Result<crate::unity_projects::UnityProject, (u16, String)> {
    if folder.trim().is_empty() {
        return Err(bad_request("プロジェクトのフォルダを読めません"));
    }
    let id = crate::unity_projects::project_id(folder, crate::unity::Os::current());
    projects
        .into_iter()
        .find(|project| project.id == id)
        .ok_or_else(|| {
            (
                404,
                "このプロジェクトはアプリのプロジェクト一覧にありません。ALCOM に登録するか、アプリの「プロジェクト」の「フォルダを選んで追加」から追加してください"
                    .to_string(),
            )
        })
}

/// `/unity/open` の行き先。商品は ID を確かめて登録済み・除外していないものだけ、
/// プロジェクトは一覧にあるものだけ（行き先はアプリが組み立てる）。
/// `product_route` は商品 ID から行き先を返し（無ければ `None`）、`projects` はプロジェクトの一覧を返す。
fn open_route(
    body: &str,
    product_route: impl FnOnce(&str) -> Result<Option<String>, (u16, String)>,
    projects: impl FnOnce() -> Result<Vec<crate::unity_projects::UnityProject>, (u16, String)>,
) -> Result<String, (u16, String)> {
    let body: OpenBody =
        serde_json::from_str(body).map_err(|_| bad_request("開く対象を読めません"))?;
    let booth_id = body.booth_id.trim();
    let project_folder = body.project.trim();
    if !booth_id.is_empty() {
        if !mcp_api::valid_id(booth_id) {
            return Err(bad_request("商品IDを読めません"));
        }
        return product_route(booth_id)?.ok_or_else(|| {
            (
                404,
                crate::display_text(
                    "この商品は VRCLibMan に登録されていないか、除外しているため開けません",
                )
                .into_owned(),
            )
        });
    }
    if !project_folder.is_empty() {
        let project = find_project_in(projects()?, project_folder)?;
        return Ok(format!("#/projects/{}", project.id));
    }
    Err(bad_request("開く対象を指定してください"))
}

/// `/unity/check` で、足りないものを確かめられたか。`entries` の空の名前はファイルそのものを指す。
/// 単体のファイル（画像・音声・モデルなど）は外のものを指さないので、プロジェクトの結果が新しければ確かめられる。
fn needs_known_for(
    connection: &Connection,
    project_id: &str,
    path: &str,
    entries: &[String],
) -> Result<crate::unity_index_store::NeedsKnown, String> {
    use crate::unity_index_store::NeedsKnown;
    let source = Path::new(path);
    let loose = (!entries.is_empty()
        && entries
            .iter()
            .all(|entry| crate::unity_wrap::is_loose_entry(entry)))
        || entries.iter().all(String::is_empty)
            && source
                .file_name()
                .is_some_and(|name| crate::unity_wrap::is_loose_name(&name.to_string_lossy()));
    if loose {
        return Ok(
            if crate::unity_index_store::scan_usable(connection, project_id)? {
                NeedsKnown::Checked
            } else {
                NeedsKnown::ProjectUnknown
            },
        );
    }
    crate::unity_index_store::needs_known(connection, project_id, source, entries)
}

/// `/unity/check` の応答。言うことが無いときも同じ形で返し（Unity の `JsonUtility` は null を読めない）、
/// 確かめられたか（`checked`）と、確かめられなかったわけ（`uncheckedReason`: `"project"`・`"package"`）を添える。
/// エディタ拡張は `checked` が真で言うことが無いときだけ、確認画面で止めずに Import 画面を開く
/// （この欄を返さない古いアプリでは偽と読まれ、止まる側に倒れる）。
fn check_reply(check: Option<Value>, known: crate::unity_index_store::NeedsKnown) -> Value {
    use crate::unity_index_store::NeedsKnown;
    let mut reply =
        check.unwrap_or_else(|| json!({ "installed": false, "missing": [], "bundled": [] }));
    if let Some(object) = reply.as_object_mut() {
        object.insert("checked".into(), json!(known == NeedsKnown::Checked));
        object.insert(
            "uncheckedReason".into(),
            json!(match known {
                NeedsKnown::Checked => "",
                NeedsKnown::ProjectUnknown => "project",
                NeedsKnown::PackageUnknown => "package",
            }),
        );
    }
    reply
}

/// 版の知らせの言い方。画面（`src/unityProjects.ts` の `versionLines`）と同じ文。
pub(crate) fn version_text(note: &crate::unity_index::VersionNote) -> String {
    use crate::unity_index::VersionNote;
    match note {
        VersionNote::Older { newer } => {
            format!("古いバージョンが入っています。新しいファイル（{newer}）があります")
        }
        VersionNote::Differs { files, versions } if *versions >= 2 => format!(
            "ローカルのどのバージョンとも違うテクスチャ・モデルなどが {files} 個あります。改変したか、ローカルにないバージョンです"
        ),
        VersionNote::Differs { files, .. } => format!(
            "ローカルのファイルと違うテクスチャ・モデルなどが {files} 個あります。古いバージョンか、改変した可能性があります"
        ),
    }
}

fn verdict_name(verdict: crate::unity_index::Verdict) -> &'static str {
    use crate::unity_index::Verdict;
    match verdict {
        Verdict::Installed => "installed",
        Verdict::Partial => "partial",
        Verdict::Missing => "missing",
        Verdict::Unknown => "unknown",
        Verdict::Bundled => "bundled",
    }
}

/// 年齢制限の商品の代わりに出す題。
const ADULT_TITLE: &str = "年齢制限のある商品";

/// Unity の窓に出す題。年齢制限の商品は題を出さない（サムネイルの受信口が返さないのと同じ）。
fn shown_title(title: &str, adult: bool) -> String {
    if adult {
        ADULT_TITLE.to_string()
    } else {
        title.to_string()
    }
}

/// `ids` のうち、年齢制限の商品。
fn adult_ids(
    connection: &Connection,
    ids: &[String],
) -> Result<std::collections::HashSet<String>, String> {
    let mut statement = connection
        .prepare("SELECT 1 FROM products WHERE booth_id = ?1 AND IFNULL(is_adult, 0) != 0")
        .map_err(|error| format!("商品を読めません: {error}"))?;
    let mut found = std::collections::HashSet::new();
    for id in ids {
        let adult = statement
            .exists([id])
            .map_err(|error| format!("商品を読めません: {error}"))?;
        if adult {
            found.insert(id.clone());
        }
    }
    Ok(found)
}

/// いまのプロジェクトについて言えること。調べていない・古い・途中までのときは「入っていない」を言わない。
fn project_reply(
    app: &AppHandle,
    project: &crate::unity_projects::UnityProject,
) -> Result<Value, (u16, String)> {
    let contents = crate::unity_index_jobs::read(app, |connection| {
        crate::unity_index_store::project_contents(connection, &project.id)
    })
    .map_err(internal)?;
    // 裏の再走査が挟まっても、導入済みと未導入は同じ結果から組み立てる。
    let suggestions = crate::commands::project_suggestions(app, project, &contents);
    let view = crate::commands::project_contents_view(app, contents).map_err(internal)?;
    // 年齢制限の商品は、サムネイルの受信口と同じく題を出さない（並びと件数・取り込みは変えない）。
    let adult = {
        use tauri::Manager;
        let ids: Vec<String> = view
            .products
            .iter()
            .map(|product| product.booth_id.clone())
            .collect();
        let state = app.state::<crate::AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| internal("データベースをロックできません".into()))?;
        adult_ids(&connection, &ids).map_err(internal)?
    };
    let products: Vec<Value> = view
        .products
        .iter()
        .filter(|product| {
            matches!(
                product.verdict,
                crate::unity_index::Verdict::Installed | crate::unity_index::Verdict::Partial
            )
        })
        .map(|product| {
            json!({
                "boothId": product.booth_id,
                "title": shown_title(&product.title, adult.contains(&product.booth_id)),
                "verdict": verdict_name(product.verdict),
                "note": product.version.as_ref().map(version_text).unwrap_or_default(),
                "adjusted": product.adjusted,
            })
        })
        .collect();
    let missing: Vec<Value> = suggestions
        .items
        .iter()
        .map(|item| {
            json!({
                "boothId": item.booth_id,
                "title": shown_title(&item.title, item.is_adult),
                "files": crate::view::available_local_file_count(item),
            })
        })
        .collect();
    Ok(json!({
        "project": {
            "name": project.name,
            "version": project.version,
            "kind": project.kind,
            "avatars": project.avatars.iter().map(|avatar| avatar.name.clone()).collect::<Vec<_>>(),
        },
        "scannedAt": view.scanned_at.unwrap_or(0),
        "complete": view.complete,
        "stale": view.stale,
        "products": products,
        "missing": missing,
        "missingKnown": suggestions.scanned,
    }))
}

/// `finish_files` の結果のうち、手元にあって中に Unity パッケージがあるファイル、または
/// `unity_wrap::LOOSE_EXTENSIONS` の単体ファイル（`.png` / `.mp3` / `.fbx` 等）。
/// Unity の窓が `JsonUtility` で読めるよう、省略や null の無い形にする。
pub(crate) fn importable_files(listed: &Value) -> Value {
    let mut truncated = false;
    let files: Vec<Value> = listed
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|file| {
            let path = file.get("path")?.as_str()?;
            // 一覧上限で調べなかった書庫や候補 0 件の読み取り失敗も、商品全体では「候補 1 件」と見なせない。
            let source = Path::new(path);
            truncated |= file["unityPackagesTruncated"] == true
                || file.get("unityPackagesError").is_some()
                || (!file["unityPackages"].is_array()
                    && (crate::archive::supported(source)
                        || source.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("unitypackage"))));
            let filename = file.get("filename").and_then(Value::as_str).unwrap_or("");
            let variation = file.get("variation").and_then(Value::as_str).unwrap_or("");
            let mut packages: Vec<Value> = file
                .get("unityPackages")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|package| {
                    let entry = package.get("entry").and_then(Value::as_str).unwrap_or("");
                    let label = if entry.is_empty() {
                        package.get("name").and_then(Value::as_str).unwrap_or("")
                    } else {
                        entry
                    };
                    json!({
                        "entry": entry,
                        "name": crate::file_browser::display_zip_path(label.to_owned()),
                        "size": package.get("size").and_then(Value::as_u64).unwrap_or(0),
                        "loose": package.get("entry").and_then(Value::as_str).is_some_and(crate::unity_wrap::is_loose_entry),
                    })
                })
                .collect();
            if packages.is_empty() {
                let loose_name = Path::new(path)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .filter(|name| crate::unity_wrap::is_loose_name(name))
                    .or_else(|| {
                        crate::unity_wrap::is_loose_name(filename).then(|| filename.to_string())
                    });
                if let Some(name) = loose_name {
                    packages.push(json!({
                        "entry": "",
                        "name": name,
                        "size": file.get("sizeBytes").and_then(Value::as_u64).unwrap_or(0),
                        "loose": true,
                    }));
                }
            }
            if packages.is_empty() {
                return None;
            }
            Some(json!({
                "filename": filename,
                "variation": variation,
                "path": path,
                "packages": packages,
            }))
        })
        .collect();
    json!({
        "title": listed.get("title").and_then(Value::as_str).unwrap_or(""),
        "truncated": truncated,
        "files": files,
    })
}

// ---- サムネイル ----

/// Unity の窓に渡すサムネイルの一辺（ピクセル）。
const THUMB_SIZE: u32 = 96;
/// 覚えておくサムネイルの数。超えたら全部捨てて覚え直す。
const THUMB_CACHE: usize = 500;

static THUMBS: std::sync::Mutex<Option<std::collections::HashMap<String, Vec<u8>>>> =
    std::sync::Mutex::new(None);

/// 商品の小さいサムネイルを PNG で返す。保存してあればそれを、無ければアプリの画面と同じく
/// BOOTH の画像サーバーから Cookie なしで取る（保存はしない）。Unity は webp を読めないので、
/// どれも縮めて PNG にする。年齢制限の商品と除外した商品は返さない。
fn thumbnail(app: &AppHandle, booth_id: &str) -> Result<Vec<u8>, (u16, String)> {
    use tauri::Manager;
    if !mcp_api::valid_id(booth_id) {
        return Err(bad_request("商品IDを読めません"));
    }
    if let Some(bytes) = THUMBS
        .lock()
        .ok()
        .and_then(|cache| cache.as_ref().and_then(|map| map.get(booth_id).cloned()))
    {
        return Ok(bytes);
    }
    let state = app.state::<crate::AppState>();
    let (saved, remote) = {
        let connection = state
            .db
            .lock()
            .map_err(|_| internal("データベースをロックできません".into()))?;
        let row: Option<(i64, Option<String>, Option<String>, i64)> = connection
            .query_row(
                "SELECT IFNULL(is_adult, 0), thumbnail_path, thumbnail_url,
                        EXISTS (SELECT 1 FROM product_exclusions e WHERE e.booth_id = products.booth_id)
                 FROM products WHERE booth_id = ?1",
                [booth_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .ok();
        let Some((adult, saved, remote, excluded)) = row else {
            return Err((404, "この商品はライブラリにありません".into()));
        };
        if adult != 0 || excluded != 0 {
            return Err((404, "サムネイルはありません".into()));
        }
        (saved, remote)
    };
    let saved_bytes = saved
        .map(std::path::PathBuf::from)
        .filter(|path| path.starts_with(&state.thumbs_dir))
        .and_then(|path| std::fs::read(path).ok());
    let bytes = match saved_bytes {
        Some(bytes) => bytes,
        None => {
            let url = remote
                .filter(|url| !url.trim().is_empty())
                .ok_or_else(|| (404, "サムネイルはありません".to_string()))?;
            let client = crate::thumb::download_client().map_err(internal)?;
            tauri::async_runtime::block_on(crate::thumb::fetch_card_image(&client, &url))
                .map_err(|error| (502, error))?
                .0
        }
    };
    let png = small_png(&bytes).ok_or_else(|| (415, "サムネイルを読めません".to_string()))?;
    if let Ok(mut cache) = THUMBS.lock() {
        let map = cache.get_or_insert_with(std::collections::HashMap::new);
        if map.len() >= THUMB_CACHE {
            map.clear();
        }
        map.insert(booth_id.to_string(), png.clone());
    }
    Ok(png)
}

/// 画像（png・jpeg・webp）を一辺 `THUMB_SIZE` 以下に縮めて PNG にする。
pub(crate) fn small_png(bytes: &[u8]) -> Option<Vec<u8>> {
    let image = image::load_from_memory(bytes).ok()?;
    let small = image.thumbnail(THUMB_SIZE, THUMB_SIZE);
    let mut out = std::io::Cursor::new(Vec::new());
    small.write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

/// MCP の検索の結果を、Unity の窓が `JsonUtility` で読める形にする（null と省略を無くす）。
/// `installed` は、このプロジェクトに入っている商品の判定（`installed`・`partial`）。
pub(crate) fn search_items(
    found: &Value,
    installed: &std::collections::HashMap<String, &str>,
) -> Value {
    let text = |item: &Value, key: &str| {
        item.get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let flag = |item: &Value, key: &str| item.get(key).and_then(Value::as_bool).unwrap_or(false);
    let items: Vec<Value> = found
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|item| {
            let booth_id = text(item, "boothId");
            let avatars: Vec<String> = item
                .get("compatibleAvatars")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect();
            let adult = flag(item, "adult");
            json!({
                "boothId": booth_id,
                "title": shown_title(&text(item, "title"), adult),
                "shop": text(item, "shop"),
                "category": text(item, "category"),
                "genre": text(item, "genre"),
                "avatars": avatars,
                "generic": flag(item, "generic"),
                "hasFiles": flag(item, "hasLocalFiles"),
                "adult": adult,
                "installed": installed.get(&booth_id).copied().unwrap_or(""),
            })
        })
        .collect();
    json!({
        "total": found.get("total").and_then(Value::as_u64).unwrap_or(0),
        "offset": found.get("offset").and_then(Value::as_u64).unwrap_or(0),
        "genres": found["genres"].as_array().map(Vec::as_slice).unwrap_or_default(),
        "avatars": found["avatars"].as_array().map(Vec::as_slice).unwrap_or_default(),
        "items": items,
    })
}

/// 受信口がデータベースのロックの外で呼ぶ。プロジェクトの一覧・索引・zip を読む。
pub(crate) fn handle(
    app: &AppHandle,
    route: Route,
    body: &str,
) -> Result<BridgeReply, (u16, String)> {
    if route == Route::Thumb {
        let body: FilesBody =
            serde_json::from_str(body).map_err(|_| bad_request("商品IDを読めません"))?;
        return thumbnail(app, body.booth_id.trim()).map(BridgeReply::Png);
    }
    if route == Route::Open {
        let route = open_route(
            body,
            |booth_id| {
                use tauri::Manager;
                let state = app.state::<crate::AppState>();
                let connection = state
                    .db
                    .lock()
                    .map_err(|_| internal("データベースをロックできません".into()))?;
                crate::extension_library::app_route(&connection, booth_id).map_err(internal)
            },
            || {
                crate::commands::unity_project_list_blocking(app)
                    .map(|list| list.projects)
                    .map_err(internal)
            },
        )?;
        return Ok(BridgeReply::Open { route });
    }
    handle_json(app, route, body).map(BridgeReply::Json)
}

fn handle_json(app: &AppHandle, route: Route, body: &str) -> Result<Value, (u16, String)> {
    match route {
        Route::Thumb | Route::Open => Err(bad_request("この操作には対応していません")),
        Route::HistoryStatus
        | Route::HistoryBegin
        | Route::HistoryPoll
        | Route::HistoryEnd
        | Route::HistoryImportPlan
        | Route::HistoryImportMark
        | Route::VisualConfig
        | Route::VisualCapture => crate::local_history::handle_unity_route(app, route, body),
        Route::Project => {
            let body: ProjectBody = serde_json::from_str(body)
                .map_err(|_| bad_request("プロジェクトのフォルダを読めません"))?;
            let project = find_project(app, &body.project)?;
            project_reply(app, &project)
        }
        Route::Scan => {
            let body: ProjectBody = serde_json::from_str(body)
                .map_err(|_| bad_request("プロジェクトのフォルダを読めません"))?;
            let project = find_project(app, &body.project)?;
            if project.state != "ok" {
                return Err((409, "プロジェクトのフォルダを読めません".to_string()));
            }
            let vpm: Vec<(String, String)> = project
                .packages
                .iter()
                .map(|package| (package.name.clone(), package.version.clone()))
                .collect();
            crate::unity_index_jobs::scan_project(
                app,
                &project.id,
                Path::new(&project.path),
                &vpm,
                true,
            )
            .map_err(internal)?;
            project_reply(app, &project)
        }
        Route::Files => {
            let body: FilesBody =
                serde_json::from_str(body).map_err(|_| bad_request("商品IDを読めません"))?;
            let id = body.booth_id.trim().to_string();
            if !mcp_api::valid_id(&id) {
                return Err(bad_request("商品IDを読めません"));
            }
            let reply = {
                use tauri::Manager;
                let state = app.state::<crate::AppState>();
                let connection = state
                    .db
                    .lock()
                    .map_err(|_| internal("データベースをロックできません".into()))?;
                // 自分の PC の Unity の窓なので、年齢制限の商品もアプリの画面と同じく並べる。
                mcp_api::product_files(&connection, id, true).map_err(internal)?
            };
            match reply {
                mcp_api::Reply::Files(pending) => {
                    Ok(importable_files(&mcp_api::finish_files(pending)))
                }
                mcp_api::Reply::Json { status, body } => Err((
                    status,
                    body.get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("ファイルを読めません")
                        .to_string(),
                )),
                _ => Err(internal("ファイルを読めません".into())),
            }
        }
        Route::Check => {
            let body: PackageBody =
                serde_json::from_str(body).map_err(|_| bad_request("指定を読めません"))?;
            let project = find_project(app, &body.project)?;
            // ファイルそのもの（zip でない .unitypackage や単体のファイル）は、索引では名前が空のものとして見る。
            let entries = if body.entries.is_empty() {
                vec![String::new()]
            } else {
                body.entries
            };
            let check = crate::commands::package_check(
                app,
                &project,
                &body.path,
                &entries,
                body.booth_id.as_deref(),
            )
            .map_err(internal)?;
            let known = crate::unity_index_jobs::read(app, |connection| {
                needs_known_for(connection, &project.id, &body.path, &entries)
            })
            .map_err(internal)?;
            Ok(check_reply(
                check.and_then(|check| serde_json::to_value(check).ok()),
                known,
            ))
        }
        Route::Search => {
            let body: SearchBody =
                serde_json::from_str(body).map_err(|_| bad_request("検索の指定を読めません"))?;
            // 打つたびに呼ばれるので、プロジェクトの一覧は読み直さない。フォルダから id を決め、
            // 索引の結果を読むだけ（プロジェクトのフォルダは歩かない）。
            if body.project.trim().is_empty() {
                return Err(bad_request("プロジェクトのフォルダを読めません"));
            }
            let project_id =
                crate::unity_projects::project_id(&body.project, crate::unity::Os::current());
            let reply = {
                use tauri::Manager;
                let state = app.state::<crate::AppState>();
                let connection = state
                    .db
                    .lock()
                    .map_err(|_| internal("データベースをロックできません".into()))?;
                // 自分の PC の Unity の窓なので、年齢制限の商品もアプリの画面と同じく並べる。
                mcp_api::search_library_page(&connection, &body.filters, SEARCH_LIMIT)
                    .map_err(internal)?
            };
            let found = match reply {
                mcp_api::Reply::Json { status: 200, body } => body,
                mcp_api::Reply::Json { status, body } => {
                    return Err((
                        status,
                        body.get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("探せませんでした")
                            .to_string(),
                    ));
                }
                _ => return Err(internal("探せませんでした".into())),
            };
            // このプロジェクトに入っているか（前に調べた結果。古い・調べていないときは何も言わない）。
            let contents = crate::unity_index_jobs::read(app, |connection| {
                crate::unity_index_store::project_contents(connection, &project_id)
            })
            .map_err(internal)?;
            let mut installed = std::collections::HashMap::new();
            if contents.scanned_at.is_some() && !contents.stale {
                for product in &contents.products {
                    if matches!(
                        product.verdict,
                        crate::unity_index::Verdict::Installed
                            | crate::unity_index::Verdict::Partial
                    ) {
                        installed.insert(product.booth_id.clone(), verdict_name(product.verdict));
                    }
                }
            }
            Ok(search_items(&found, &installed))
        }
        Route::Inspect => {
            let body: PackageBody =
                serde_json::from_str(body).map_err(|_| bad_request("指定を読めません"))?;
            check_protocol(body.import_protocol, &body.request_id)?;
            let project = find_project(app, &body.project)?;
            if body
                .booth_id
                .as_deref()
                .is_some_and(|id| !mcp_api::valid_id(id))
            {
                return Err(bad_request("商品IDを読めません"));
            }
            let files: Vec<(String, Vec<String>)> = if body.files.is_empty() {
                vec![(body.path, body.entries)]
            } else {
                body.files
                    .into_iter()
                    .map(|file| (file.path, file.entries))
                    .collect()
            };
            let review = crate::unity_handoff::review(
                app,
                crate::unity_handoff::Owner::Extension(project.id),
                Some(body.request_id.clone()),
                &files,
                body.booth_id.as_deref(),
            )
            .map_err(|e| (409, e))?;
            let mut reply = json!(review);
            reply["importProtocol"] = json!(IMPORT_PROTOCOL);
            reply["requestId"] = json!(body.request_id);
            Ok(reply)
        }
        Route::AvatarPortraits => {
            let body: crate::avatar_portrait::Query = serde_json::from_str(body)
                .map_err(|_| bad_request("撮影するアバターの情報を読み取れません"))?;
            let id = crate::unity_projects::project_id(&body.project, crate::unity::Os::current());
            if body.project.trim().is_empty()
                || !crate::commands::registered_portrait_project(app, &id).map_err(internal)?
            {
                return Err((404, "登録済みの Unity プロジェクトを開いてください".into()));
            }
            let capture = crate::avatar_portrait::query(app, &id, &body.avatars)
                .map_err(|msg| bad_request(&msg))?;
            Ok(json!({"capture": capture}))
        }
        Route::AvatarPortrait => {
            let body: crate::avatar_portrait::Photo = serde_json::from_str(body)
                .map_err(|_| bad_request("アバターの画像を読み取れません"))?;
            let id = crate::unity_projects::project_id(&body.project, crate::unity::Os::current());
            crate::avatar_portrait::receive(app, &id, body).map_err(|msg| bad_request(&msg))?;
            Ok(json!({"ok":true}))
        }
        Route::AvatarSet => {
            crate::avatar_set::receive(app, body, |folder| {
                let p = find_project(app, folder)?;
                Ok((p.id, p.name))
            })?;
            Ok(json!({"ok":true}))
        }
        Route::ImportResult => {
            use tauri::Manager;
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Receipt {
                stamp: String,
                pid: u32,
                outcome: crate::unity_handoff::ImportOutcome,
            }
            let receipt: Receipt =
                serde_json::from_str(body).map_err(|_| bad_request("取り込み結果を読めません"))?;
            if receipt.pid == 0 || !token_ok(&receipt.stamp) {
                return Err(bad_request("取り込み結果を確認できません"));
            }
            // A receipt never launches a file. Only the waiting main window may request the next one.
            app.state::<crate::unity_handoff::Registry>().report_import(
                receipt.pid,
                &receipt.stamp,
                receipt.outcome,
            );
            Ok(json!({"ok":true}))
        }
        Route::Cancel => {
            use crate::unity_handoff::{Owner, Registry};
            use tauri::Manager;
            let body: CancelBody =
                serde_json::from_str(body).map_err(|_| bad_request("中止する検査を読めません"))?;
            check_protocol(body.import_protocol, &body.request_id)?;
            if body.project.trim().is_empty() {
                return Err(bad_request("プロジェクトのフォルダを読めません"));
            }
            // 登録解除後にも中止できるよう、重い一覧の再取得はせず検査時と同じ ID で照合する。
            let id = crate::unity_projects::project_id(&body.project, crate::unity::Os::current());
            app.state::<Registry>()
                .cancel_request(&Owner::Extension(id), &body.request_id);
            Ok(json!({ "importProtocol": IMPORT_PROTOCOL }))
        }
        Route::Prepare => {
            use crate::unity_handoff::{Owner, Registry};
            use tauri::Manager;
            let body: ReleaseBody = serde_json::from_str(body)
                .map_err(|_| bad_request("Unity 拡張を更新してから、もう一度選んでください"))?;
            check_protocol(body.import_protocol, &body.operation_id)?;
            let project = find_project(app, &body.project)?;
            let status = crate::local_history::handle_unity_route(
                app,
                Route::HistoryStatus,
                &json!({"project": project.path}).to_string(),
            )?;
            let history_state = match status["projectState"].as_str() {
                Some(state @ ("active" | "disabled" | "paused" | "untracked")) => state,
                _ => {
                    return Err((
                        409,
                        "履歴の追跡状態を確認してから、もう一度取り込んでください".into(),
                    ));
                }
            };
            let owner = Owner::Extension(project.id.clone());
            let registry = app.state::<Registry>();
            let batch = registry
                .take(&body.operation_id, &owner, &body.indices, body.confirmed)
                .map_err(|err| (409, err))?;
            let expires_at_ms = batch.expires_at_ms();
            let result = batch.release(&body.indices);
            registry.cancel(&body.operation_id, &owner);
            let prepared = result.map_err(|err| (409, err))?;
            crate::unity_index_jobs::mark_project_stale(app, project.id);
            Ok(json!({
                "importProtocol": IMPORT_PROTOCOL,
                "operationId": body.operation_id,
                "expiresAtMs": expires_at_ms,
                "historyState": history_state,
                "historyTrackingId": status["trackingId"],
                "packages": prepared,
            }))
        }
        Route::ProjectThumb => {
            use tauri::{Emitter, Manager};
            let body: ProjectThumbBody =
                serde_json::from_str(body).map_err(|_| bad_request("指定を読めません"))?;
            let manual = body.mode.trim() == "manual";
            let allow_overwrite = allow_manual_thumb_overwrite(manual, body.overwrite);
            let project = find_project(app, &body.project)?;
            let state = app.state::<crate::AppState>();
            let (auto_on, current_source) = {
                let connection = state
                    .db
                    .lock()
                    .map_err(|_| internal("データベースをロックできません".into()))?;
                (
                    if manual {
                        true
                    } else {
                        auto_thumb_enabled(&connection).map_err(internal)?
                    },
                    db::unity_project_thumbnail_source(&connection, &project.id)
                        .map_err(internal)?,
                )
            };
            if !manual && !auto_on {
                return Ok(json!({ "accept": false, "saved": false, "reason": "disabled" }));
            }
            let source = if manual {
                crate::project_thumb::SOURCE_UNITY_MANUAL
            } else {
                crate::project_thumb::SOURCE_UNITY
            };
            if crate::project_thumb::keeps_current(
                current_source.as_deref(),
                source,
                allow_overwrite,
            ) {
                return Ok(json!({ "accept": false, "saved": false, "reason": "manual" }));
            }
            if body.check_only {
                return Ok(json!({ "accept": true, "saved": false, "reason": "" }));
            }
            let raw = crate::project_thumb::decode_base64(
                &body.image_base64,
                crate::project_thumb::MAX_BRIDGE_BYTES,
            )
            .map_err(|error| bad_request(&error))?;
            let prepared =
                crate::project_thumb::prepare_bytes(&raw).map_err(|error| bad_request(&error))?;
            let outcome = {
                let mut connection = state
                    .db
                    .lock()
                    .map_err(|_| internal("データベースをロックできません".into()))?;
                crate::project_thumb::store(
                    &mut connection,
                    &state.project_thumbs_dir,
                    &project.id,
                    &project.path,
                    &prepared,
                    source,
                    allow_overwrite,
                )
                .map_err(internal)?
            };
            match outcome {
                crate::project_thumb::StoreOutcome::Saved(_) => {
                    let _ = app.emit(PROJECTS_CHANGED_EVENT, ());
                    Ok(json!({ "accept": true, "saved": true, "reason": "" }))
                }
                crate::project_thumb::StoreOutcome::SkippedManual => {
                    Ok(json!({ "accept": false, "saved": false, "reason": "manual" }))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODE: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn gate_takes_only_the_unity_code_without_an_origin() {
        let bearer = format!("Bearer {CODE}");
        let ok = |path: &str| gate("POST", path, None, Some(&bearer), true, CODE, false);
        assert_eq!(ok("/unity/project"), Ok(Route::Project));
        assert_eq!(ok("/unity/inspect"), Ok(Route::Inspect));
        assert_eq!(ok("/unity/cancel"), Ok(Route::Cancel));
        assert_eq!(ok("/unity/import-result"), Ok(Route::ImportResult));
        assert_eq!(ok("/unity/avatar-set"), Ok(Route::AvatarSet));
        assert_eq!(ok("/unity/avatar-portraits"), Ok(Route::AvatarPortraits));
        assert_eq!(ok("/unity/avatar-portrait"), Ok(Route::AvatarPortrait));
        assert_eq!(Route::AvatarPortrait.body_limit(), PROJECT_THUMB_BODY_LIMIT);
        assert_eq!(Route::AvatarPortraits.body_limit(), PACKAGE_BODY_LIMIT);
        assert_eq!(Route::AvatarSet.body_limit(), BODY_LIMIT);
        assert_eq!(Route::Inspect.body_limit(), 256 * 1024);
        assert_eq!(Route::Check.body_limit(), 256 * 1024);
        assert_eq!(Route::Cancel.body_limit(), BODY_LIMIT);
        assert_eq!(Route::HistoryBegin.body_limit(), 64 * 1024 * 1024);
        assert_eq!(Route::HistoryEnd.body_limit(), BODY_LIMIT);
        assert!(check_protocol(IMPORT_PROTOCOL, CODE).is_ok());
        // v4 clients ignore the required history decision. Reject before registry.take.
        assert!(
            check_protocol(4, CODE)
                .unwrap_err()
                .1
                .contains("拡張を更新")
        );
        let old = check_protocol(IMPORT_PROTOCOL - 1, CODE).unwrap_err();
        assert_eq!(old.0, 400);
        assert!(old.1.contains("ALCOM"));
        let newer = check_protocol(IMPORT_PROTOCOL + 1, CODE).unwrap_err();
        assert_eq!(newer.0, 400);
        assert!(newer.1.contains("本体を更新"));
        assert!(check_protocol(IMPORT_PROTOCOL, "").is_err());
        assert_eq!(ok("/unity/prepare?x=1"), Ok(Route::Prepare));
        assert!(
            serde_json::from_str::<ReleaseBody>(r#"{"project":"P","path":"pack.unitypackage"}"#)
                .is_err()
        );
        assert_eq!(ok("/unity/project-thumb"), Ok(Route::ProjectThumb));
        assert_eq!(Route::ProjectThumb.body_limit(), PROJECT_THUMB_BODY_LIMIT);
        assert_eq!(Route::Project.body_limit(), BODY_LIMIT);
        assert_eq!(ok("/unity/other").unwrap_err().0, 404);
        // ウェブページとブラウザ拡張（Origin がある）は、コードが合っていても断る。
        assert_eq!(
            gate(
                "POST",
                "/unity/project",
                Some("https://example.com"),
                Some(&bearer),
                true,
                CODE,
                false
            )
            .unwrap_err()
            .0,
            403
        );
        assert_eq!(
            gate(
                "GET",
                "/unity/project",
                None,
                Some(&bearer),
                true,
                CODE,
                false
            )
            .unwrap_err()
            .0,
            405
        );
        // オフ・コード違い・コード未作成・試行が多すぎる。
        assert_eq!(
            gate(
                "POST",
                "/unity/project",
                None,
                Some(&bearer),
                false,
                CODE,
                false
            )
            .unwrap_err()
            .0,
            403
        );
        assert_eq!(
            gate(
                "POST",
                "/unity/project",
                None,
                Some("Bearer nope"),
                true,
                CODE,
                false
            )
            .unwrap_err()
            .0,
            401
        );
        assert_eq!(
            gate(
                "POST",
                "/unity/project",
                None,
                Some(&bearer),
                true,
                "",
                false
            )
            .unwrap_err()
            .0,
            401
        );
        assert_eq!(
            gate(
                "POST",
                "/unity/project",
                None,
                Some(&bearer),
                true,
                CODE,
                true
            )
            .unwrap_err()
            .0,
            429
        );
    }

    #[test]
    fn token_file_follows_the_switch() {
        let dir = tempfile::tempdir().unwrap();
        let mut connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
            .unwrap();
        save(&mut connection, dir.path(), true).unwrap();
        let written = std::fs::read_to_string(dir.path().join(TOKEN_FILE)).unwrap();
        assert!(token_ok(&written));
        assert_eq!(written, stored_token(&connection));
        // MCP のコードとは別のもの。
        assert_ne!(
            dir.path().join(TOKEN_FILE),
            dir.path().join(mcp_api::TOKEN_FILE)
        );
        regenerate(&connection, dir.path()).unwrap();
        let renewed = std::fs::read_to_string(dir.path().join(TOKEN_FILE)).unwrap();
        assert_ne!(written, renewed);
        save(&mut connection, dir.path(), false).unwrap();
        assert!(!dir.path().join(TOKEN_FILE).exists());
        // 自動サムネ取得は既定オフ。
        assert!(!auto_thumb_enabled(&connection).unwrap());
        save_auto_thumb(&connection, true).unwrap();
        assert!(auto_thumb_enabled(&connection).unwrap());
        save_auto_thumb(&connection, false).unwrap();
        assert!(!auto_thumb_enabled(&connection).unwrap());
    }

    #[test]
    fn importable_files_keep_only_local_packages_without_nulls() {
        let listed = json!({
            "boothId": "1234",
            "title": "衣装",
            "files": [
                { "filename": "a.zip", "variation": "", "sizeBytes": null, "state": "local",
                  "path": "L/1234/a.zip",
                  "unityPackages": [{ "entry": "x/a.unitypackage", "name": "a.unitypackage", "size": 10 }] },
                { "filename": "b.zip", "variation": "", "sizeBytes": 5, "state": "notDownloaded" },
                { "filename": "readme.pdf", "variation": "", "sizeBytes": 5, "state": "local", "path": "L/1234/readme.pdf" },
                { "filename": "c.zip", "variation": "", "sizeBytes": 5, "state": "local", "path": "L/1234/c.zip", "unityPackages": [] },
                { "filename": "tex.png", "variation": "PNG", "sizeBytes": 2048, "state": "local", "path": "L/1234/tex.png" },
                { "filename": "bgm.mp3", "variation": "", "sizeBytes": 4096, "state": "local", "path": "L/1234/bgm.mp3" },
                { "filename": "prop.fbx", "variation": "", "sizeBytes": 8192, "state": "local", "path": "L/1234/prop.fbx" },
                { "filename": "eyes.zip", "path": "L/1234/eyes.zip",
                  "unityPackages": [{ "entry": "青/eye.PNG", "name": "青/eye.PNG", "size": 10 }] }
            ]
        });
        let files = importable_files(&listed);
        assert_eq!(files["truncated"], false);
        assert_eq!(files["title"], "衣装");
        let list = files["files"].as_array().unwrap();
        assert_eq!(list.len(), 5);
        assert_eq!(list[0]["path"], "L/1234/a.zip");
        assert_eq!(list[0]["packages"][0]["entry"], "x/a.unitypackage");
        assert_eq!(list[0]["packages"][0]["loose"], false);
        assert_eq!(list[1]["path"], "L/1234/tex.png");
        assert_eq!(list[1]["packages"][0]["entry"], "");
        assert_eq!(list[1]["packages"][0]["name"], "tex.png");
        assert_eq!(list[1]["packages"][0]["size"], 2048);
        assert_eq!(list[1]["packages"][0]["loose"], true);
        assert_eq!(list[2]["packages"][0]["name"], "bgm.mp3");
        assert_eq!(list[2]["packages"][0]["loose"], true);
        assert_eq!(list[3]["packages"][0]["name"], "prop.fbx");
        assert_eq!(list[3]["packages"][0]["loose"], true);
        assert_eq!(list[4]["packages"][0]["entry"], "青/eye.PNG");
        assert_eq!(list[4]["packages"][0]["loose"], true);
        assert!(!files.to_string().contains("null"));
    }

    #[test]
    fn incomplete_lists_never_look_like_a_unique_choice() {
        let long = format!("{}/a.unitypackage", "衣".repeat(450));
        for other in [
            json!({"path":"L/b.zip", "unityPackagesTruncated":true, "unityPackages":[]}),
            json!({"path":"L/b.7z", "unityPackagesError":"読めません"}),
            json!({"path":"L/b.rar"}),
        ] {
            let reply = importable_files(&json!({"files":[
                {"path":"L/a.zip", "unityPackages":[{"entry":long,"name":"a.unitypackage"}]},
                other,
            ]}));
            assert_eq!(reply["truncated"], true);
            assert_eq!(reply["files"].as_array().unwrap().len(), 1);
            let package = &reply["files"][0]["packages"][0];
            assert_eq!(package["entry"], long);
            assert_eq!(package["name"], format!("{}…", "衣".repeat(400)));
        }
    }

    #[test]
    fn open_route_requires_unity_gate_and_empty_search_supports_offset() {
        let bearer = format!("Bearer {CODE}");
        assert_eq!(
            gate(
                "POST",
                "/unity/open",
                None,
                Some(&bearer),
                true,
                CODE,
                false
            ),
            Ok(Route::Open)
        );
        assert_eq!(
            gate(
                "POST",
                "/unity/open",
                Some("chrome-extension://abc"),
                Some(&bearer),
                true,
                CODE,
                false
            )
            .unwrap_err()
            .0,
            403
        );
        let dir = tempfile::tempdir().unwrap();
        let connection = db::open(&dir.path().join("test.sqlite")).unwrap();
        connection
            .execute_batch(
                "DELETE FROM product_avatars; DELETE FROM products; DELETE FROM avatars;
                 INSERT INTO products(booth_id,title,shop,category,genre,imported_at,updated_at) VALUES
                   ('1001','衣装A','店','outfit','outfit','2026-01-01','2026-01-01'),
                   ('1002','衣装B','店','outfit','outfit','2026-01-02','2026-01-02'),
                   ('1003','衣装C','店','outfit','outfit','2026-01-03','2026-01-03'),
                   ('1004','ワールドA','店','world','world','2026-01-04','2026-01-04');",
            )
            .unwrap();
        // 空検索で種類別ブラウズと offset ページングができる。
        let page = |offset| {
            let body: SearchBody = serde_json::from_value(json!({
                "project": "p", "query": "", "kind": "asset", "offset": offset
            }))
            .unwrap();
            mcp_api::search_library_page(&connection, &body.filters, 2).unwrap()
        };
        let first = match page(0) {
            mcp_api::Reply::Json { status: 200, body } => body,
            other => panic!("unexpected reply: {other:?}"),
        };
        assert_eq!(first["total"], 3);
        assert_eq!(first["offset"], 0);
        assert_eq!(first["items"].as_array().unwrap().len(), 2);

        let second = match page(2) {
            mcp_api::Reply::Json { status: 200, body } => body,
            other => panic!("unexpected reply: {other:?}"),
        };
        assert_eq!(second["total"], 3);
        assert_eq!(second["offset"], 2);
        assert_eq!(second["items"].as_array().unwrap().len(), 1);
        // 続きのページは前のページと重ならず、合わせると全件（種類の違うワールドは入らない）。
        let ids = |page: &Value| -> Vec<String> {
            page["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["boothId"].as_str().unwrap().to_string())
                .collect()
        };
        let mut all = ids(&first);
        for id in ids(&second) {
            assert!(!all.contains(&id), "{id} が 2 つのページに出ています");
            all.push(id);
        }
        all.sort();
        assert_eq!(all, ["1001", "1002", "1003"]);
        // 全件より先を頼むと空（同じ商品を繰り返さない）。
        let beyond = match page(4) {
            mcp_api::Reply::Json { status: 200, body } => body,
            other => panic!("unexpected reply: {other:?}"),
        };
        assert_eq!(beyond["items"].as_array().unwrap().len(), 0);
        let mapped = search_items(&second, &std::collections::HashMap::new());
        assert_eq!(mapped["offset"], 2);
        assert_eq!(mapped["total"], 3);
        assert!(!mapped.to_string().contains("null"));
    }

    #[test]
    fn unity_search_combines_filters_before_counting_and_paging() {
        let dir = tempfile::tempdir().unwrap();
        let db = db::open(&dir.path().join("test.sqlite")).unwrap();
        db.execute_batch(
            "INSERT INTO avatars(id,display_name,owned) VALUES
               ('sample','見本',1),('unowned','未所持',0);
             INSERT INTO products(booth_id,title,shop,category,genre,imported_at,updated_at) VALUES
               ('1100','見本本体','店','avatar',NULL,'t','t'),
               ('1101','白い靴','店','outfit','shoes_socks','t','t'),
               ('1102','白い服','店','outfit','outfit','t','t'),
               ('1103','白い靴下','店','outfit','shoes_socks','t','t'),
               ('1104','白い靴','別店','outfit','shoes_socks','t','t'),
               ('1105','白い靴の衣装','店','hair','hair','t','t'),
               ('1106','白い靴','店','outfit','shoes_socks','t','t'),
               ('1107','空','店','world','skybox','t','t'),
               ('1108','その他','店',NULL,NULL,'t','t'),
               ('1109','黒い靴','店','outfit','shoes_socks','t','t');
             INSERT INTO product_avatars(product_id,avatar_id,source)
               SELECT booth_id,'sample','rule' FROM products WHERE booth_id != '1104';
             INSERT INTO product_exclusions(booth_id,excluded_at) VALUES ('1106','t');",
        )
        .unwrap();
        let search = |request: Value| {
            let body: SearchBody = serde_json::from_value(request).unwrap();
            match mcp_api::search_library_page(&db, &body.filters, 1).unwrap() {
                mcp_api::Reply::Json { status: 200, body } => {
                    search_items(&body, &Default::default())
                }
                other => panic!("unexpected reply: {other:?}"),
            }
        };
        let category = search(json!({"project":"p", "category":"outfit"}));
        assert_eq!(category["total"], 5);
        assert_eq!(
            category["avatars"],
            json!([{"key":"sample","label":"見本"}])
        );
        assert!(
            category["genres"]
                .as_array()
                .unwrap()
                .contains(&json!({"category":"world","key":"skybox","label":"Skybox"}))
        );
        let page = |offset| {
            search(json!({
                "project":"p", "kind":"asset", "category":"outfit", "genre":"shoes_socks",
                "avatar":"sample", "query":"白い　店", "offset":offset,
            }))
        };
        assert_eq!(page(0)["total"], 2);
        assert_eq!(page(0)["items"][0]["boothId"], "1101");
        assert_eq!(page(1)["items"][0]["boothId"], "1103");
        assert_eq!(page(2)["items"], json!([]));
        assert_eq!(
            search(json!({"project":"p", "kind":"world", "genre":"skybox"}))["total"],
            1
        );
        assert_eq!(
            search(json!({"project":"p", "category":"uncategorized"}))["total"],
            1
        );
        assert_eq!(
            search(json!({"project":"p", "category":"hair", "genre":"outfit"}))["total"],
            0
        );
    }

    #[test]
    fn the_bundled_package_is_copied_and_updated_in_place() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("bundle");
        let target = root.path().join("data").join(PACKAGE_NAME);
        let license = root.path().join("LICENSE");
        std::fs::write(&license, "MPL").unwrap();
        let bundle = |version: &str, files: &[(&str, &str)]| {
            std::fs::create_dir_all(source.join("Editor")).unwrap();
            std::fs::write(
                source.join("package.json"),
                format!(r#"{{"name":"{PACKAGE_NAME}","version":"{version}"}}"#),
            )
            .unwrap();
            for (name, text) in files {
                std::fs::write(source.join(name), text).unwrap();
            }
        };
        bundle("0.9.2", &[("Editor/A.cs", "old"), ("Editor/Gone.cs", "x")]);
        install_package(&source, &target, Some(&license)).unwrap();
        assert_eq!(package_version(&target).as_deref(), Some("0.9.2"));
        assert!(target.join("LICENSE").is_file());
        assert!(target.join("Editor/Gone.cs").is_file());
        assert!(!package_files_differ(&source, &target));
        bundle("0.9.2", &[("Editor/AvatarSetTransfer.cs", "menu")]);
        assert!(package_files_differ(&source, &target));
        install_package(&source, &target, Some(&license)).unwrap();
        assert!(target.join("Editor/AvatarSetTransfer.cs").is_file());
        assert!(!package_files_differ(&source, &target));
        // 同じ版・ファイル名・バイト数のまま変更しても更新する。
        bundle("0.9.2", &[("Editor/A.cs", "new")]);
        assert!(package_files_differ(&source, &target));
        install_package(&source, &target, Some(&license)).unwrap();
        assert_eq!(std::fs::read(target.join("Editor/A.cs")).unwrap(), b"new");
        assert!(!package_files_differ(&source, &target));
        // 利用者が置いたファイルは消さず、前回写して新しい版に無いファイルだけを消す。
        std::fs::write(target.join("notes.txt"), "mine").unwrap();
        std::fs::remove_file(source.join("Editor/Gone.cs")).unwrap();
        assert!(package_files_differ(&source, &target));
        bundle("0.9.3", &[("Editor/A.cs", "new")]);
        install_package(&source, &target, Some(&license)).unwrap();
        assert_eq!(package_version(&target).as_deref(), Some("0.9.3"));
        assert_eq!(
            std::fs::read_to_string(target.join("Editor/A.cs")).unwrap(),
            "new"
        );
        assert!(!target.join("Editor/Gone.cs").exists());
        assert!(target.join("notes.txt").is_file());
        // ほかのパッケージの package.json は、この拡張の版として読まない。
        std::fs::write(
            source.join("package.json"),
            r#"{"name":"other","version":"1.0.0"}"#,
        )
        .unwrap();
        assert!(install_package(&source, &target, None).is_err());
    }

    #[test]
    fn automatic_preparation_preserves_a_newer_package_but_repairs_its_own_version() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join(PACKAGE_NAME);
        let prepare = |version: &str, script: &str| {
            let source = root.path().join(version);
            std::fs::create_dir_all(source.join("Editor")).unwrap();
            std::fs::write(
                source.join("package.json"),
                format!(r#"{{"name":"{PACKAGE_NAME}","version":"{version}"}}"#),
            )
            .unwrap();
            std::fs::write(source.join("Editor/A.cs"), script).unwrap();
            prepare_package(&source, &target, version, None).unwrap()
        };
        let script = target.join("Editor/A.cs");
        assert_eq!(prepare("2.2.9", "old"), "2.2.9");
        assert_eq!(prepare("2.2.10", "new"), "2.2.10");
        assert_eq!(prepare("2.2.9", "old"), "2.2.10");
        assert_eq!(package_version(&target).as_deref(), Some("2.2.10"));
        assert_eq!(std::fs::read(&script).unwrap(), b"new");
        std::fs::write(&script, "bad").unwrap();
        assert_eq!(prepare("2.2.10", "new"), "2.2.10");
        assert_eq!(std::fs::read(&script).unwrap(), b"new");
    }

    #[test]
    fn the_package_in_the_repository_matches_the_app_version() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(PACKAGE_FOLDER)
            .join(PACKAGE_NAME);
        assert_eq!(
            package_version(&dir).as_deref(),
            Some(env!("CARGO_PKG_VERSION"))
        );
        // Unity は、パッケージのファイルに .meta が無いと読み込みのたびに作ろうとする。
        for entry in walkdir::WalkDir::new(&dir).min_depth(1) {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".meta") || name.starts_with('.') {
                continue;
            }
            let meta = entry.path().with_file_name(format!("{name}.meta"));
            assert!(meta.is_file(), "{name} has no .meta");
        }
        // LICENSE は用意するときに写すので、.meta だけを置いている。
        assert!(dir.join("LICENSE.meta").is_file());
    }

    #[test]
    fn search_items_have_no_nulls_and_mark_what_is_installed() {
        let found = json!({
            "total": 3,
            "returned": 2,
            "items": [
                { "boothId": "1111", "title": "髪", "shop": "店", "category": "hair", "genre": null,
                  "compatibleAvatars": ["しなの"], "generic": false, "hasLocalFiles": true },
                { "boothId": "2222", "title": "R", "shop": null, "category": null, "genre": null,
                  "compatibleAvatars": [], "generic": true, "hasLocalFiles": false, "adult": true }
            ]
        });
        let installed = std::collections::HashMap::from([("1111".to_string(), "installed")]);
        let items = search_items(&found, &installed);
        assert_eq!(items["total"], 3);
        assert_eq!(items["items"][0]["installed"], "installed");
        assert_eq!(items["items"][0]["avatars"][0], "しなの");
        assert_eq!(items["items"][0]["hasFiles"], true);
        assert_eq!(items["items"][1]["installed"], "");
        assert_eq!(items["items"][1]["adult"], true);
        assert!(!items.to_string().contains("null"));
        assert_eq!(route("/unity/search"), Some(Route::Search));
    }

    #[test]
    fn thumbnails_become_small_pngs() {
        let mut big = image::RgbImage::new(300, 200);
        big.put_pixel(0, 0, image::Rgb([255, 0, 0]));
        let mut jpeg = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(big)
            .write_to(&mut jpeg, image::ImageFormat::Jpeg)
            .unwrap();
        let png = small_png(jpeg.get_ref()).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let decoded = image::load_from_memory(&png).unwrap();
        assert!(decoded.width() <= THUMB_SIZE && decoded.height() <= THUMB_SIZE);
        assert_eq!(decoded.width(), THUMB_SIZE);
        assert!(small_png(b"not an image").is_none());
        assert_eq!(route("/unity/thumb"), Some(Route::Thumb));
    }

    #[test]
    fn version_text_matches_the_screen() {
        use crate::unity_index::VersionNote;
        assert!(
            version_text(&VersionNote::Older {
                newer: "v2.zip".into()
            })
            .contains("v2.zip")
        );
        assert!(
            version_text(&VersionNote::Differs {
                files: 2,
                versions: 1
            })
            .contains("古いバージョンか、改変した可能性")
        );
        assert!(
            version_text(&VersionNote::Differs {
                files: 1,
                versions: 3
            })
            .contains("どのバージョンとも違う")
        );
    }

    #[test]
    fn only_a_foreign_managed_reference_can_be_repaired_and_only_explicitly() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        let packages = project.join("Packages");
        std::fs::create_dir(&packages).unwrap();
        let manifest = packages.join("manifest.json");
        let package = project.join("unity-package-dev").join(PACKAGE_NAME);
        let mac = "file:/Users/kei/Library/Application Support/app.vrclibman.desktop/unity-package/app.vrclibman.unity";
        let win = "file:C:/Users/kei/AppData/Local/app.vrclibman.desktop/unity-package-dev/app.vrclibman.unity";
        let old = if cfg!(target_os = "macos") { win } else { mac };
        let original = format!(
            "\u{feff}{{\"dependencies\": {{\"other\": \"3.0.1\", \"{PACKAGE_NAME}\": \"{old}\"}}}}\r\n"
        );
        std::fs::write(&manifest, &original).unwrap();
        assert!(add_to_project_manifest(project, &package).is_err());
        assert_eq!(std::fs::read_to_string(&manifest).unwrap(), original);
        let vpm = packages.join("vpm-manifest.json");
        for json in [
            "{",
            r#"{"dependencies":{"app.vrclibman.unity":{}},"locked":{}}"#,
            r#"{"locked":{"app.vrclibman.unity":{}}}"#,
        ] {
            std::fs::write(&vpm, json).unwrap();
            assert!(update_project_manifest(project, &package, true).is_err());
        }
        std::fs::remove_file(vpm).unwrap();
        std::fs::create_dir(packages.join(PACKAGE_NAME)).unwrap();
        assert!(update_project_manifest(project, &package, true).is_err());
        std::fs::remove_dir(packages.join(PACKAGE_NAME)).unwrap();
        assert_eq!(std::fs::read_to_string(&manifest).unwrap(), original);
        update_project_manifest(project, &package, true).unwrap();
        let fixed = original.replace(old, &manifest_file_reference(&package).unwrap());
        assert_eq!(std::fs::read_to_string(&manifest).unwrap(), fixed);
        for other in [
            "file:../dev",
            "file:/custom",
            "https://example.test/pkg.git",
            "1.2.3",
        ] {
            let manual = original.replace(old, other);
            std::fs::write(&manifest, &manual).unwrap();
            assert!(update_project_manifest(project, &package, true).is_err());
            assert!(add_to_project_manifest(project, &package).is_err());
            assert_eq!(std::fs::read_to_string(&manifest).unwrap(), manual);
        }
    }

    #[test]
    fn adding_to_project_manifest_preserves_other_entries_and_rejects_broken_json() {
        let root = tempfile::tempdir().unwrap();
        let project = root.path().join("Plum");
        std::fs::create_dir_all(project.join("Packages")).unwrap();
        let pkg = Path::new(
            r"\\?\C:\Users\you\AppData\Local\app.vrclibman.desktop\unity-package\app.vrclibman.unity",
        );
        assert_eq!(
            manifest_file_reference(pkg).unwrap(),
            "file:C:/Users/you/AppData/Local/app.vrclibman.desktop/unity-package/app.vrclibman.unity"
        );

        let manifest = project.join("Packages/manifest.json");
        std::fs::write(
            &manifest,
            "{\n  \"dependencies\": {\n    \"com.unity.ugui\": \"1.0.0\"\n  },\n  \"scopedRegistries\": []\n}\n",
        )
        .unwrap();
        add_to_project_manifest(&project, pkg).unwrap();
        let parsed: Value =
            serde_json::from_str(&std::fs::read_to_string(&manifest).unwrap()).unwrap();
        assert_eq!(parsed["dependencies"]["com.unity.ugui"], "1.0.0");
        assert_eq!(
            parsed["dependencies"][PACKAGE_NAME],
            "file:C:/Users/you/AppData/Local/app.vrclibman.desktop/unity-package/app.vrclibman.unity"
        );
        assert!(parsed["scopedRegistries"].is_array());

        // 壊れた JSON は書き換えずに拒否する。
        std::fs::write(&manifest, "{ broken").unwrap();
        assert!(add_to_project_manifest(&project, pkg).is_err());
        assert_eq!(std::fs::read_to_string(&manifest).unwrap(), "{ broken");

        // 大きすぎる manifest.json は読まずに拒む。
        let mut huge = String::from("{\"dependencies\":{},\"pad\":\"");
        huge.push_str(&"x".repeat(MAX_MANIFEST_BYTES as usize));
        huge.push_str("\"}");
        std::fs::write(&manifest, &huge).unwrap();
        let error = add_to_project_manifest(&project, pkg).unwrap_err();
        assert!(error.contains("大きすぎる"), "{error}");
        assert_eq!(
            std::fs::metadata(&manifest).unwrap().len(),
            huge.len() as u64
        );
    }

    #[test]
    fn search_titles_hide_adult_products() {
        let found = json!({"total": 2, "offset": 0, "items": [
            {"boothId": "8301", "title": "普通の衣装", "adult": false},
            {"boothId": "8302", "title": "大人の衣装", "adult": true},
        ]});
        let items = search_items(&found, &std::collections::HashMap::new());
        assert_eq!(items["items"][0]["title"], "普通の衣装");
        assert_eq!(items["items"][1]["title"], ADULT_TITLE);
        assert_eq!(items["items"][1]["adult"], true);
        assert_eq!(items["items"][1]["boothId"], "8302");
        assert_eq!(items["total"], 2);
    }

    #[test]
    fn project_reply_titles_hide_adult_products() {
        let connection = db::open_memory().unwrap();
        connection
            .execute_batch(
                "INSERT INTO products (booth_id, title, category, genre, is_adult, imported_at, updated_at) VALUES ('8201', '普通の衣装', 'outfit', 'outfit', 0, 't', 't');
                 INSERT INTO products (booth_id, title, category, genre, is_adult, imported_at, updated_at) VALUES ('8202', '大人の衣装', 'outfit', 'outfit', 1, 't', 't');",
            )
            .unwrap();
        let ids = vec!["8201".to_string(), "8202".to_string(), "8203".to_string()];
        let adult = adult_ids(&connection, &ids).unwrap();
        assert_eq!(adult.len(), 1);
        assert!(adult.contains("8202"));
        assert_eq!(
            shown_title("大人の衣装", adult.contains("8202")),
            ADULT_TITLE
        );
        assert_eq!(
            shown_title("普通の衣装", adult.contains("8201")),
            "普通の衣装"
        );
        assert!(!ADULT_TITLE.contains("大人"));
    }

    #[cfg(unix)]
    #[test]
    fn adding_to_project_manifest_refuses_links_out_of_the_project() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let pkg = Path::new("/opt/vrclibman/app.vrclibman.unity");
        let original = "{\n  \"dependencies\": {}\n}\n";
        let outside = root.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("manifest.json"), original).unwrap();

        // Packages がプロジェクトの外を指すリンク。
        let linked_packages = root.path().join("LinkedPackages");
        std::fs::create_dir_all(&linked_packages).unwrap();
        symlink(&outside, linked_packages.join("Packages")).unwrap();
        let error = add_to_project_manifest(&linked_packages, pkg).unwrap_err();
        assert!(error.contains("リンク"), "{error}");
        assert_eq!(
            std::fs::read_to_string(outside.join("manifest.json")).unwrap(),
            original
        );

        // manifest.json そのものがリンク。普通のファイルで置き換えない。
        let linked_manifest = root.path().join("LinkedManifest");
        std::fs::create_dir_all(linked_manifest.join("Packages")).unwrap();
        let link = linked_manifest.join("Packages/manifest.json");
        symlink(outside.join("manifest.json"), &link).unwrap();
        assert!(add_to_project_manifest(&linked_manifest, pkg).is_err());
        assert!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            std::fs::read_to_string(outside.join("manifest.json")).unwrap(),
            original
        );

        // プロジェクトのフォルダそのものがリンク。
        let real = root.path().join("Real");
        std::fs::create_dir_all(real.join("Packages")).unwrap();
        std::fs::write(real.join("Packages/manifest.json"), original).unwrap();
        let alias = root.path().join("Alias");
        symlink(&real, &alias).unwrap();
        assert!(add_to_project_manifest(&alias, pkg).is_err());
        assert_eq!(
            std::fs::read_to_string(real.join("Packages/manifest.json")).unwrap(),
            original
        );
        // リンクでなければ書ける（同じフォルダを本来のパスで）。
        add_to_project_manifest(&real, pkg).unwrap();
    }

    fn listed_project(path: &Path) -> crate::unity_projects::UnityProject {
        let path = path.display().to_string();
        crate::unity_projects::UnityProject {
            id: crate::unity_projects::project_id(&path, crate::unity::Os::current()),
            name: "P".into(),
            path,
            state: "ok",
            version: "2022.3.22f1".into(),
            kind: "avatar",
            packages: Vec::new(),
            source: "alcom",
            hidden: false,
            running: "open",
            editor_available: true,
            avatars: Vec::new(),
            modified: None,
            thumbnail_path: None,
            thumbnail_version: None,
            thumbnail_source: None,
            installed_count: None,
            bridge_installed: true,
            bridge_needs_repair: false,
        }
    }

    #[test]
    fn open_checks_the_product_id_registration_and_project_list() {
        let dir = tempfile::tempdir().unwrap();
        let connection = db::open(&dir.path().join("test.sqlite")).unwrap();
        connection
            .execute_batch(
                "DELETE FROM product_avatars; DELETE FROM products; DELETE FROM avatars;
                 INSERT INTO products(booth_id,title,shop,category,genre,imported_at,updated_at) VALUES
                   ('1001','衣装A','店','outfit','outfit','2026-01-01','2026-01-01'),
                   ('1002','衣装B','店','outfit','outfit','2026-01-02','2026-01-02');
                 INSERT INTO product_exclusions(booth_id, excluded_at) VALUES ('1002','t');",
            )
            .unwrap();
        let listed = dir.path().join("Listed");
        let projects = || Ok(vec![listed_project(&listed)]);
        let product = |id: &str| {
            crate::extension_library::app_route(&connection, id).map_err(|error| (500, error))
        };
        let open = |body: &str| open_route(body, product, projects);

        assert_eq!(
            open(r#"{"boothId":"1001"}"#),
            Ok("#/assets/item/1001".into())
        );
        // 数字でない ID は、データベースを見る前に断る。
        let never = |_: &str| -> Result<Option<String>, (u16, String)> {
            panic!("不正な ID でデータベースを見ています")
        };
        for bad in [
            r#"{"boothId":"abc"}"#,
            r##"{"boothId":"#/settings"}"##,
            r#"{"boothId":"1001/../x"}"#,
        ] {
            assert_eq!(
                open_route(bad, never, projects).unwrap_err().0,
                400,
                "{bad}"
            );
        }
        // 未登録と除外した商品は 404。
        assert_eq!(open(r#"{"boothId":"9999"}"#).unwrap_err().0, 404);
        let excluded = open(r#"{"boothId":"1002"}"#).unwrap_err();
        assert_eq!(excluded.0, 404);
        assert_eq!(
            excluded.1,
            format!(
                "この商品は {} に登録されていないか、除外しているため開けません",
                crate::product_name()
            )
        );
        // プロジェクトは一覧にあるものだけ。行き先はアプリが組み立てる。
        let id = crate::unity_projects::project_id(
            &listed.display().to_string(),
            crate::unity::Os::current(),
        );
        let body = json!({ "project": listed.display().to_string() }).to_string();
        assert_eq!(open(&body), Ok(format!("#/projects/{id}")));
        let other =
            json!({ "project": dir.path().join("Other").display().to_string() }).to_string();
        assert_eq!(open(&other).unwrap_err().0, 404);
        // 指定が無い・読めないものは 400。
        assert_eq!(open("{}").unwrap_err().0, 400);
        assert_eq!(
            open(r#"{"boothId":"  ","project":" "}"#).unwrap_err().0,
            400
        );
        assert_eq!(open("not json").unwrap_err().0, 400);
    }

    #[test]
    fn check_says_whether_needs_were_checked() {
        use crate::unity_index_store::NeedsKnown;
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("Project");
        std::fs::create_dir_all(project.join("Assets")).unwrap();
        let mut connection = crate::unity_index_store::open_memory();
        let png = dir.path().join("library").join("1234").join("tex.png");
        let none = || -> Option<Value> { None };
        // 単体のファイル: プロジェクトを調べていないうちは確かめられない。
        let known = needs_known_for(
            &connection,
            "p1",
            &png.display().to_string(),
            &[String::new()],
        )
        .unwrap();
        assert_eq!(known, NeedsKnown::ProjectUnknown);
        let reply = check_reply(none(), known);
        assert_eq!(reply["checked"], false);
        assert_eq!(reply["uncheckedReason"], "project");
        assert_eq!(reply["installed"], false);
        assert!(reply["missing"].as_array().unwrap().is_empty());
        assert!(!reply.to_string().contains("null"));
        // 調べたあとは、単体のファイルは外を指さないので確かめられる。
        crate::unity_index_store::scan_project(&mut connection, "p1", &project, &[]).unwrap();
        let known = needs_known_for(
            &connection,
            "p1",
            &png.display().to_string(),
            &[String::new()],
        )
        .unwrap();
        assert_eq!(known, NeedsKnown::Checked);
        let reply = check_reply(none(), known);
        assert_eq!(reply["checked"], true);
        assert_eq!(reply["uncheckedReason"], "");
        // 索引で読んでいない .unitypackage は、言うことが無くても確かめられたとしない。
        let package = dir
            .path()
            .join("library")
            .join("1234")
            .join("a.unitypackage");
        let known = needs_known_for(
            &connection,
            "p1",
            &package.display().to_string(),
            &[String::new()],
        )
        .unwrap();
        assert_eq!(known, NeedsKnown::PackageUnknown);
        assert_eq!(check_reply(none(), known)["uncheckedReason"], "package");
        // 言うことがあるときも欄を足す。
        let reply = check_reply(
            Some(json!({ "installed": true, "missing": [], "bundled": [] })),
            NeedsKnown::Checked,
        );
        assert_eq!(reply["installed"], true);
        assert_eq!(reply["checked"], true);
        // 取り込んだあと（古い結果）は、もう一度確かめられなくなる。
        crate::unity_index_store::mark_project_stale(&connection, "p1").unwrap();
        assert_eq!(
            needs_known_for(
                &connection,
                "p1",
                &png.display().to_string(),
                &[String::new()]
            )
            .unwrap(),
            NeedsKnown::ProjectUnknown
        );
    }

    #[test]
    fn a_loose_file_is_wrapped_for_prepare() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("library");
        std::fs::create_dir_all(library.join("1234")).unwrap();
        let png = library.join("1234").join("tex.png");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\nbody").unwrap();
        let cache = dir.path().join("cache");
        let library_root = library.display().to_string();
        let prepare = |path: &Path| {
            crate::unity_handoff::prepare_for_test(
                &library_root,
                &cache,
                "衣装",
                &path.display().to_string(),
                &[],
            )
        };
        let prepared = prepare(&png).unwrap();
        assert_eq!(prepared.len(), 1);
        let wrapped = Path::new(&prepared[0].path);
        // 単体のファイルは Unity パッケージに包んで、キャッシュに置く（ライブラリのファイルは書き換えない）。
        // 一時フォルダは短い名前やリンクで返ることがあるので、実体の場所どうしで比べる。
        assert!(
            std::fs::canonicalize(wrapped)
                .unwrap()
                .starts_with(std::fs::canonicalize(&cache).unwrap()),
            "{}",
            wrapped.display()
        );
        assert!(wrapped.is_file());
        assert!(
            prepared[0]
                .path
                .to_ascii_lowercase()
                .ends_with(".unitypackage")
        );
        assert_eq!(std::fs::read(&png).unwrap(), b"\x89PNG\r\n\x1a\nbody");
        // ライブラリの外のファイルは渡さない。
        let outside = dir.path().join("tex.png");
        std::fs::write(&outside, b"png").unwrap();
        assert!(prepare(&outside).is_err());
    }

    #[test]
    fn manual_thumb_overwrite_follows_confirmation_and_old_extensions() {
        // 今の Unity 拡張は確認の結果を必ず送る。
        let unconfirmed: ProjectThumbBody =
            serde_json::from_str(r#"{"project":"C:/Plum","mode":"manual","overwrite":false}"#)
                .unwrap();
        assert!(!allow_manual_thumb_overwrite(true, unconfirmed.overwrite));
        assert!(allow_manual_thumb_overwrite(true, Some(true)));
        // 欄を送らない古い版は確認の流れを持たないので、撮影が何も起きないままにしない。
        let old_extension: ProjectThumbBody =
            serde_json::from_str(r#"{"project":"C:/Plum","mode":"manual"}"#).unwrap();
        assert_eq!(old_extension.overwrite, None);
        assert!(allow_manual_thumb_overwrite(true, old_extension.overwrite));
        // 自動取得は確認の有無によらず置き換えない。
        assert!(!allow_manual_thumb_overwrite(false, Some(true)));
        assert!(!allow_manual_thumb_overwrite(false, None));
    }
}
