//! AI エージェント連携（MCP）の問い合わせ。`VRCLibMan --mcp`（`mcp_stdio`）が受信口の `/mcp/*` へ
//! 送ってきたものに答える。読むだけで、データベースにもファイルにも書かない。
//! 返さないもの: 除外した商品、設定で許していない R-18 の商品、R-18 の説明、URL、金額、
//! トークン、ライブラリかリモートのフォルダの外のパス。並べ方と分け方は画面と同じ `view` を使う。
use crate::model::{Category, Product};
use crate::{db, file_browser, unity_import, view};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// アプリデータに置く、`--mcp` のプロセスが読む認証コードのファイル名。
pub(crate) const TOKEN_FILE: &str = "mcp-token";
const ENABLED_KEY: &str = "mcp_enabled";
/// ライブラリの閲覧（検索・アバター一覧・対応アセット）。未設定はオン。
const LIBRARY_KEY: &str = "mcp_allow_library";
/// 手元ファイル・パスの閲覧（`product_files`）。未設定はオン。
const FILES_KEY: &str = "mcp_allow_files";
/// Unity プロジェクト情報の閲覧（`unity_project`）。未設定はオン。
const UNITY_PROJECT_KEY: &str = "mcp_allow_unity_project";
const ADULT_KEY: &str = "mcp_include_adult";
/// AI エージェントからの 1 ファイルのダウンロードの許可段階（`off` / `ask` / `auto`、既定 `off`）。
const DOWNLOAD_MODE_KEY: &str = "mcp_download_mode";
/// 旧キー（`0` / `1`）。`mcp_download_mode` が未設定のときだけフォールバックで読む。
const DOWNLOAD_KEY: &str = "mcp_allow_download";
/// AI エージェントからの Unity へのインポート（Import 画面への受け渡し、既定オフ）。
const UNITY_IMPORT_KEY: &str = "mcp_allow_unity_import";
const TOKEN_KEY: &str = "mcp_token";
const SNIPPET_CHARS: usize = 300;
const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;
/// 1 回の `product_files` で目次を読む zip の数。受信口は 1 本のスレッドなので長く止めない。
const MAX_LISTED_ARCHIVES: usize = 8;
/// 1 回の `import_to_unity` で指定できる zip 内パッケージ数の上限。
const MAX_IMPORT_ENTRIES: usize = 20;
pub(crate) const BODY_LIMIT: usize = 4096;
const WRONG_TOKEN_ERROR: &str =
    "接続用のコードが違います。VRCLibMan の「設定 → AI エージェント」を確かめてください";
const DISABLED_ERROR: &str = "VRCLibMan の設定で「AI エージェント連携」をオンにしてください";

use crate::{format_product_text, product_name};

fn static_product_text(
    slot: &'static std::sync::OnceLock<String>,
    template: &'static str,
) -> &'static str {
    slot.get_or_init(|| format_product_text(template, product_name()).into_owned())
        .as_str()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    Search,
    Avatars,
    AvatarAssets,
    ProductFiles,
    /// 設定で許したときだけ。1 回の呼び出しで 1 ファイル。
    DownloadFile,
    /// 設定で許したときだけ。手元のパッケージを Unity の Import 画面へ渡す。
    ImportToUnity,
    CancelUnityImport,
    /// `tools/list` のために、今使えるツールを返す。
    Capabilities,
    /// Unity プロジェクトに入っている商品（docs/unity-projects.md の段階 2）。読むだけ。
    UnityProject,
}

pub(crate) fn route(path: &str) -> Option<Route> {
    match path {
        "/mcp/search_library" => Some(Route::Search),
        "/mcp/list_avatars" => Some(Route::Avatars),
        "/mcp/avatar_assets" => Some(Route::AvatarAssets),
        "/mcp/product_files" => Some(Route::ProductFiles),
        "/mcp/download_file" => Some(Route::DownloadFile),
        "/mcp/cancel_unity_import" => Some(Route::CancelUnityImport),
        "/mcp/import_to_unity" => Some(Route::ImportToUnity),
        "/mcp/capabilities" => Some(Route::Capabilities),
        "/mcp/unity_project" => Some(Route::UnityProject),
        _ => None,
    }
}

impl Route {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Route::Search => "search_library",
            Route::Avatars => "list_avatars",
            Route::AvatarAssets => "avatar_assets",
            Route::ProductFiles => "product_files",
            Route::DownloadFile => "download_file",
            Route::ImportToUnity => "import_to_unity",
            Route::CancelUnityImport => "cancel_unity_import",
            Route::Capabilities => "capabilities",
            Route::UnityProject => "unity_project",
        }
    }
}

// ---- 設定と認証コード ----

/// AI エージェントからの BOOTH ダウンロードの許可段階。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DownloadPermission {
    /// 許可しない（既定）。
    #[default]
    Off,
    /// 会話で商品名とファイル名を示して同意を得てから 1 件ずつ許可。
    Ask,
    /// 会話での確認なしで 1 件ずつ許可（取得した文の指示では呼ばず、R-18・除外は対象外）。
    Auto,
}

impl DownloadPermission {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            DownloadPermission::Off => "off",
            DownloadPermission::Ask => "ask",
            DownloadPermission::Auto => "auto",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "off" => Some(DownloadPermission::Off),
            "ask" => Some(DownloadPermission::Ask),
            "auto" => Some(DownloadPermission::Auto),
            _ => None,
        }
    }

    pub(crate) fn is_allowed(self) -> bool {
        !matches!(self, DownloadPermission::Off)
    }
}

/// AI エージェントに許可する操作ごとの権限。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPermissions {
    pub allow_library: bool,
    pub allow_files: bool,
    pub allow_unity_project: bool,
    pub download: DownloadPermission,
    pub allow_unity_import: bool,
    pub include_adult: bool,
}

impl Default for McpPermissions {
    fn default() -> Self {
        Self {
            allow_library: true,
            allow_files: true,
            allow_unity_project: true,
            download: DownloadPermission::Off,
            allow_unity_import: false,
            include_adult: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub enabled: bool,
    pub permissions: McpPermissions,
    /// エージェントの MCP 設定に書く実行ファイル。分からないときは空。
    pub command: String,
}

fn flag(connection: &Connection, key: &str) -> Result<bool, String> {
    Ok(db::setting(connection, key)?.as_deref() == Some("1"))
}

fn flag_default_on(connection: &Connection, key: &str) -> Result<bool, String> {
    Ok(db::setting(connection, key)?.as_deref() != Some("0"))
}

pub(crate) fn require_import_enabled(
    connection: &Connection,
    requires_adult: bool,
) -> Result<(), String> {
    let perms = permissions(connection)?;
    if enabled(connection)? && perms.allow_unity_import && (!requires_adult || perms.include_adult)
    {
        Ok(())
    } else {
        Err("AI エージェント連携または Unity へのインポート許可が取り消されました".into())
    }
}

pub(crate) fn enabled(connection: &Connection) -> Result<bool, String> {
    flag(connection, ENABLED_KEY)
}

pub(crate) fn include_adult(connection: &Connection) -> Result<bool, String> {
    flag(connection, ADULT_KEY)
}

pub(crate) fn download_permission(connection: &Connection) -> Result<DownloadPermission, String> {
    if let Some(raw) = db::setting(connection, DOWNLOAD_MODE_KEY)?
        && let Some(parsed) = DownloadPermission::parse(&raw)
    {
        return Ok(parsed);
    }
    if flag(connection, DOWNLOAD_KEY)? {
        Ok(DownloadPermission::Ask)
    } else {
        Ok(DownloadPermission::Off)
    }
}

pub(crate) fn permissions(connection: &Connection) -> Result<McpPermissions, String> {
    Ok(McpPermissions {
        allow_library: flag_default_on(connection, LIBRARY_KEY)?,
        allow_files: flag_default_on(connection, FILES_KEY)?,
        allow_unity_project: flag_default_on(connection, UNITY_PROJECT_KEY)?,
        download: download_permission(connection)?,
        allow_unity_import: flag(connection, UNITY_IMPORT_KEY)?,
        include_adult: include_adult(connection)?,
    })
}

pub(crate) fn status(connection: &Connection) -> Result<McpStatus, String> {
    Ok(McpStatus {
        enabled: enabled(connection)?,
        permissions: permissions(connection)?,
        command: command_path(),
    })
}

/// エージェントが起動する実行ファイル。AppImage は展開先が起動のたびに変わるので、外側のファイルを使う。
pub(crate) fn command_path() -> String {
    // The package directory includes the version. The MSIX execution alias survives upgrades.
    #[cfg(windows)]
    if crate::distribution::is_store() {
        let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("LibManor.exe"));
        let alias = exe.file_name().unwrap_or_else(|| "LibManor.exe".as_ref());
        return std::env::var_os("LOCALAPPDATA")
            .map(|base| {
                PathBuf::from(base)
                    .join(r"Microsoft\WindowsApps")
                    .join(alias)
            })
            .unwrap_or_else(|| PathBuf::from(alias))
            .display()
            .to_string();
    }
    #[cfg(target_os = "linux")]
    if let Some(image) = std::env::var_os("APPIMAGE").filter(|value| !value.is_empty()) {
        return std::path::PathBuf::from(image).display().to_string();
    }
    std::env::current_exe()
        .map(|path| path.display().to_string())
        .unwrap_or_default()
}

pub(crate) fn token_ok(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub(crate) fn generate_token() -> String {
    let mut buf = [0u8; 16];
    getrandom::fill(&mut buf).expect("OS entropy");
    buf.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 保存した認証コード。無ければ作る。
pub(crate) fn token(connection: &Connection) -> Result<String, String> {
    if let Some(existing) = db::setting(connection, TOKEN_KEY)?
        && token_ok(&existing)
    {
        return Ok(existing);
    }
    let token = generate_token();
    db::set_setting(connection, TOKEN_KEY, &token)?;
    Ok(token)
}

/// 有効なときだけ認証コードのファイルを置き、無効なら消す。起動時と設定の変更のたびに呼ぶ。
pub(crate) fn sync_token_file(connection: &Connection, data_dir: &Path) -> Result<(), String> {
    let path = data_dir.join(TOKEN_FILE);
    if !enabled(connection)? {
        return match std::fs::remove_file(&path) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("AI エージェント連携のファイルを消せません: {err}"))
            }
            _ => Ok(()),
        };
    }
    let token = token(connection)?;
    write_private(&path, &token)
        .map_err(|err| format!("AI エージェント連携のファイルを書けません: {err}"))
}

pub(crate) fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    use std::io::Write;
    // Exclusively create a private sibling. Never truncate a pre-existing
    // .tmp entry, and clean up only the file we created on failure.
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(text.as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(path).map(|_| ()).map_err(|err| err.error)
}

pub(crate) fn save(
    connection: &mut Connection,
    data_dir: &Path,
    enabled: bool,
    perms: &McpPermissions,
) -> Result<(), String> {
    let bit = |on: bool| if on { "1" } else { "0" };
    let transaction = connection
        .transaction()
        .map_err(|err| format!("設定を保存できません: {err}"))?;
    db::set_setting(&transaction, ENABLED_KEY, bit(enabled))?;
    db::set_setting(&transaction, LIBRARY_KEY, bit(perms.allow_library))?;
    db::set_setting(&transaction, FILES_KEY, bit(perms.allow_files))?;
    db::set_setting(
        &transaction,
        UNITY_PROJECT_KEY,
        bit(perms.allow_unity_project),
    )?;
    db::set_setting(&transaction, ADULT_KEY, bit(perms.include_adult))?;
    db::set_setting(&transaction, DOWNLOAD_MODE_KEY, perms.download.as_str())?;
    db::set_setting(&transaction, DOWNLOAD_KEY, bit(perms.download.is_allowed()))?;
    db::set_setting(
        &transaction,
        UNITY_IMPORT_KEY,
        bit(perms.allow_unity_import),
    )?;
    if enabled {
        token(&transaction)?;
    }
    transaction
        .commit()
        .map_err(|err| format!("設定を保存できません: {err}"))?;
    sync_token_file(connection, data_dir)
}

/// 認証コードを作り直す。今つながっているエージェントは、次の問い合わせで新しいファイルを読む。
pub(crate) fn regenerate(connection: &Connection, data_dir: &Path) -> Result<(), String> {
    db::set_setting(connection, TOKEN_KEY, &generate_token())?;
    sync_token_file(connection, data_dir)
}

// ---- 受信口での判定 ----

/// 受信口に `/mcp/` が届いたときの判定。ブラウザは POST に Origin を必ず付けるので、
/// Origin のある要求はウェブページか拡張であり、ここでは受けない。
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
        static MESSAGE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        return Err((401, static_product_text(&MESSAGE, WRONG_TOKEN_ERROR)));
    }
    let path = path.split('?').next().unwrap_or("");
    route(path).ok_or((
        404,
        "この操作には対応していません。アプリを更新してください",
    ))
}

/// `gate` の前半（Origin・POST・設定）。コードを使わない `/mcp/hello` も同じ条件で断る。
pub(crate) fn hello_gate(
    method: &str,
    origin: Option<&str>,
    enabled: bool,
) -> Result<(), (u16, &'static str)> {
    if origin.is_some() {
        return Err((403, "AI エージェント連携は、ブラウザからは使えません"));
    }
    if !method.eq_ignore_ascii_case("POST") {
        return Err((405, "この操作には対応していません"));
    }
    if !enabled {
        static MESSAGE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        return Err((403, static_product_text(&MESSAGE, DISABLED_ERROR)));
    }
    Ok(())
}

// ---- 受信口が本物であることの証明（`/mcp/hello`・`/unity/hello`） ----
//
// アプリが止まっている間は、同じ PC の別のプロセス（別の OS ユーザーも含む）が 17321 番を先に開けられる。
// `--mcp` と Unity のエディタ拡張は、コードを Bearer で送る前に、乱数（nonce）を送って
// `HMAC-SHA256(鍵 = コードの文字列のバイト列, 文 = ラベル || nonce)` を返させ、合うときだけコードを送る。
// コードは 128 ビットの乱数なので、HMAC を見せても総当たりの手がかりにはならない（拡張の 40 ビットの
// ペアリングコードには、この経路を作らない）。

/// `/mcp/hello` の証明のラベル。Unity とは別にして、片方の証明をもう片方に使い回させない。
pub(crate) const PROOF_LABEL: &[u8] = b"vrclibman-mcp-server-proof-v1";
/// nonce のバイト数（送るときは 16 進数 64 文字）。
pub(crate) const NONCE_BYTES: usize = 32;

/// HMAC-SHA256（RFC 2104）。sha2 はすでに依存に入っているので、hmac の crate は足さない。
pub(crate) fn hmac_sha256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut block = [0u8; 64];
    if key.len() > block.len() {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|byte| byte ^ 0x36));
    for part in parts {
        inner.update(part);
    }
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(block.map(|byte| byte ^ 0x5c));
    outer.update(inner);
    outer.finalize().into()
}

/// 受信口が返す証明。`token` は保存してあるコードの文字列そのまま。
pub(crate) fn server_proof(label: &[u8], token: &str, nonce: &[u8; NONCE_BYTES]) -> [u8; 32] {
    hmac_sha256(token.as_bytes(), &[label, nonce])
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 16 進数 64 文字を 32 バイトに戻す。長さか文字が違えば `None`。
pub(crate) fn decode_hex32(text: &str) -> Option<[u8; 32]> {
    let bytes = text.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let digit = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
    let mut out = [0u8; 32];
    for (index, pair) in bytes.chunks_exact(2).enumerate() {
        out[index] = digit(pair[0])? << 4 | digit(pair[1])?;
    }
    Some(out)
}

pub(crate) fn constant_eq(left: &[u8], right: &[u8]) -> bool {
    let mut diff = u8::from(left.len() != right.len());
    for index in 0..left.len().max(right.len()) {
        diff |= left.get(index).copied().unwrap_or(0) ^ right.get(index).copied().unwrap_or(0);
    }
    diff == 0
}

// ---- 問い合わせ ----

/// `handle` の結果。ファイルの一覧は、データベースのロックを外してからパスを確かめる。
#[derive(Debug)]
pub(crate) enum Reply {
    Json {
        status: u16,
        body: Value,
    },
    Files(PendingFiles),
    /// 受信口がデータベースのロックを外してから、`browser::download_one_file` で受け取る。
    Download(DownloadPlan),
    /// 受信口がデータベースのロックを外してから、Unity の Import 画面へ渡す（`commands::agent_import_to_unity`）。
    ImportToUnity(UnityImportPlan),
    CancelUnityImport(String),
    /// 受信口がデータベースのロックを外してから、プロジェクトの一覧と索引を読む（`unity_project_reply`）。
    /// 値は、エージェントが渡したプロジェクトのフォルダか名前。
    UnityProject(String),
}

/// AI エージェントから頼まれた 1 ファイル。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DownloadPlan {
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
}

/// AI エージェントから頼まれた Unity への取り込み。ファイルの場所確認と取り出しはロックの外で行う。
#[derive(Debug)]
pub(crate) struct UnityImportPlan {
    pub requires_adult: bool,
    pub request_id: Option<String>,
    pub booth_id: String,
    pub title: String,
    pub filename: String,
    pub variation: Option<String>,
    pub entries: Vec<String>,
    pub project: Option<String>,
    pub library: String,
    pub remote: String,
    pub snapshot: view::Snapshot,
}

impl Reply {
    fn ok(body: Value) -> Self {
        Reply::Json { status: 200, body }
    }

    fn error(status: u16, message: &str) -> Self {
        Reply::Json {
            status,
            body: json!({ "error": message }),
        }
    }
}

#[derive(Debug)]
pub(crate) struct PendingFiles {
    booth_id: String,
    title: String,
    library: String,
    remote: String,
    /// この商品のダウンロード行とファイルだけを残した写し。
    snapshot: view::Snapshot,
}

struct FileRow {
    filename: String,
    variation: String,
    size: Option<u64>,
    /// 実在を確かめた場所と、その種類（`local` か `remote`）。
    found: Option<(String, &'static str)>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchBody {
    #[serde(default)]
    query: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    genre: Option<String>,
    #[serde(default)]
    avatar: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AvatarBody {
    avatar: String,
    #[serde(default)]
    genre: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DownloadBody {
    booth_id: String,
    filename: String,
    #[serde(default)]
    variation: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ImportToUnityBody {
    request_id: Option<String>,
    booth_id: String,
    filename: String,
    #[serde(default)]
    variation: Option<String>,
    #[serde(default, deserialize_with = "explicit_entries")]
    entries: Option<Vec<String>>,
    #[serde(default)]
    project: Option<String>,
}

// 省略時にだけ単一候補を推定する。明示された null は空の選択に変換しない。
fn explicit_entries<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<Vec<String>>, D::Error> {
    Vec::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FilesBody {
    booth_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UnityProjectBody {
    project: String,
}

pub(crate) fn valid_id(id: &str) -> bool {
    (4..=12).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

pub(crate) fn handle(connection: &Connection, route: Route, body: &str) -> Result<Reply, String> {
    handle_for_product(connection, route, body, product_name())
}

fn handle_for_product(
    connection: &Connection,
    route: Route,
    body: &str,
    product: &str,
) -> Result<Reply, String> {
    let perms = permissions(connection)?;
    let adult_ok = perms.include_adult;
    let body = if body.trim().is_empty() { "{}" } else { body };
    match route {
        Route::Capabilities => Ok(Reply::ok(json!({
            "allowLibrary": perms.allow_library,
            "allowFiles": perms.allow_files,
            "allowUnityProject": perms.allow_unity_project,
            "download": perms.download,
            "downloadFile": perms.download.is_allowed(),
            "allowUnityImport": perms.allow_unity_import,
            "includeAdult": perms.include_adult,
        }))),
        Route::UnityProject => {
            if !perms.allow_unity_project {
                let message = format_product_text(
                    "VRCLibMan の設定で「Unity プロジェクト情報の閲覧」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let Some(project) = serde_json::from_str::<UnityProjectBody>(body)
                .ok()
                .map(|body| body.project.trim().to_string())
                .filter(|project| !project.is_empty() && project.chars().count() <= 1024)
            else {
                return Ok(Reply::error(
                    400,
                    "プロジェクトの指定を読めません。プロジェクトのフォルダか名前を渡してください",
                ));
            };
            Ok(Reply::UnityProject(project))
        }
        Route::DownloadFile => {
            if !perms.download.is_allowed() {
                let message = format_product_text(
                    "VRCLibMan の設定で「BOOTH からのダウンロード」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let Ok(body) = serde_json::from_str::<DownloadBody>(body) else {
                return Ok(Reply::error(400, "ダウンロードの指定を読めません"));
            };
            plan_download(connection, body, product)
        }
        Route::CancelUnityImport => {
            let Ok(id) = serde_json::from_str::<String>(body) else {
                return Ok(Reply::error(400, "中止の指定を読めません"));
            };
            if !token_ok(&id) {
                return Ok(Reply::error(400, "中止の指定が正しくありません"));
            }
            Ok(Reply::CancelUnityImport(id))
        }
        Route::ImportToUnity => {
            if !perms.allow_unity_import {
                let message = format_product_text(
                    "VRCLibMan の設定で「Unity へのインポート」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let Ok(body) = serde_json::from_str::<ImportToUnityBody>(body) else {
                return Ok(Reply::error(400, "インポートの指定を読めません"));
            };
            plan_unity_import(connection, body, adult_ok)
        }
        Route::Search => {
            if !perms.allow_library {
                let message = format_product_text(
                    "VRCLibMan の設定で「ライブラリの閲覧」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let Ok(body) = serde_json::from_str::<SearchBody>(body) else {
                return Ok(Reply::error(400, "検索の指定を読めません"));
            };
            search(connection, body, adult_ok)
        }
        Route::Avatars => {
            if !perms.allow_library {
                let message = format_product_text(
                    "VRCLibMan の設定で「ライブラリの閲覧」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let snapshot = visible_snapshot(connection, adult_ok)?;
            let avatars: Vec<Value> = view::panel_library(&snapshot)
                .avatars
                .into_iter()
                .map(|avatar| {
                    let record = snapshot.avatars.iter().find(|row| row.id == avatar.id);
                    let base = record
                        .and_then(|row| row.base_body.as_deref())
                        .and_then(|id| snapshot.base_bodies.iter().find(|body| body.id == id))
                        .map(|body| body.display_name.clone());
                    json!({
                        "id": avatar.id,
                        "name": avatar.display_name,
                        "aliases": record.map(|row| row.aliases.clone()).unwrap_or_default(),
                        "owned": avatar.owned,
                        "baseBody": base,
                        "itemCount": avatar.item_count,
                    })
                })
                .collect();
            Ok(Reply::ok(json!({ "avatars": avatars })))
        }
        Route::AvatarAssets => {
            if !perms.allow_library {
                let message = format_product_text(
                    "VRCLibMan の設定で「ライブラリの閲覧」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let Ok(body) = serde_json::from_str::<AvatarBody>(body) else {
                return Ok(Reply::error(400, "アバターの指定を読めません"));
            };
            let snapshot = visible_snapshot(connection, adult_ok)?;
            let Some(avatar) = find_avatar(&snapshot, &body.avatar) else {
                return Ok(Reply::error(
                    404,
                    "アバターが見つかりません。list_avatars で名前を確かめてください",
                ));
            };
            let Some(sections) = view::panel_avatar_sections(&snapshot, &avatar.id) else {
                return Ok(Reply::error(404, "アバターが見つかりません"));
            };
            let facts = Facts::new(&snapshot);
            let wanted = body
                .genre
                .as_deref()
                .map(str::trim)
                .filter(|g| !g.is_empty());
            let sections: Vec<Value> = sections
                .into_iter()
                .filter(|section| wanted.is_none_or(|g| section.key == g || section.label == g))
                .map(|section| {
                    let items: Vec<Value> = section
                        .items
                        .iter()
                        .filter(|item| adult_ok || !item.is_adult)
                        .filter_map(|item| facts.products.get(item.booth_id.as_str()))
                        .map(|product| {
                            let mut value = facts.item(product);
                            if let Some(via) = section
                                .items
                                .iter()
                                .find(|item| item.booth_id == product.booth_id)
                                .map(|item| item.via_base_body)
                            {
                                value["viaBaseBody"] = json!(via);
                            }
                            value
                        })
                        .collect();
                    json!({ "key": section.key, "label": section.label, "items": items })
                })
                .filter(|section| {
                    section["items"]
                        .as_array()
                        .is_some_and(|items| !items.is_empty())
                })
                .collect();
            Ok(Reply::ok(json!({
                "avatar": { "id": avatar.id, "name": avatar.display_name },
                "sections": sections,
            })))
        }
        Route::ProductFiles => {
            if !perms.allow_files {
                let message = format_product_text(
                    "VRCLibMan の設定で「手元ファイル・パスの閲覧」がオフです",
                    product,
                );
                return Ok(Reply::error(403, &message));
            }
            let Some(id) = serde_json::from_str::<FilesBody>(body)
                .ok()
                .map(|body| body.booth_id)
                .filter(|id| valid_id(id))
            else {
                return Ok(Reply::error(400, "商品IDを読めません"));
            };
            product_files(connection, id, adult_ok)
        }
    }
}

/// 商品のファイル（`product_files`）。場所を確かめて中の Unity パッケージを並べるのは `finish_files` で、
/// データベースのロックの外で行う。Unity のエディタ拡張（`unity_bridge`）も使う。
pub(crate) fn product_files(
    connection: &Connection,
    id: String,
    adult_ok: bool,
) -> Result<Reply, String> {
    let snapshot = db::load_snapshot(connection)?;
    let facts = Facts::new(&snapshot);
    let Some(product) = facts.products.get(id.as_str()) else {
        return Ok(Reply::error(404, "この商品はライブラリにありません"));
    };
    if !adult_ok && facts.adult.contains(id.as_str()) {
        return Ok(Reply::error(404, "この商品はライブラリにありません"));
    }
    let settings = db::settings(connection)?;
    let title = product.title.clone();
    drop(facts);
    // 場所の判定は画面と同じ `library_files::fill_places`。この商品の行だけを残して渡す。
    let mut snapshot = snapshot;
    snapshot.download_rows.retain(|row| row.booth_id == id);
    snapshot
        .files
        .retain(|file| !file.is_dir && file.linked_product_id.as_deref() == Some(&id));
    Ok(Reply::Files(PendingFiles {
        booth_id: id,
        title,
        library: settings.library_folder,
        remote: settings.remote_library_folder,
        snapshot,
    }))
}

/// 頼まれた 1 ファイルを、ライブラリのファイル行から 1 つに決める。R-18 と除外した商品は、設定によらず受けない。
fn plan_download(
    connection: &Connection,
    body: DownloadBody,
    product: &str,
) -> Result<Reply, String> {
    let id = body.booth_id.trim().to_string();
    if !valid_id(&id) {
        return Ok(Reply::error(400, "商品IDを読めません"));
    }
    let snapshot = db::load_snapshot(connection)?;
    let facts = Facts::new(&snapshot);
    if !facts.products.contains_key(id.as_str()) {
        return Ok(Reply::error(404, "この商品はライブラリにありません"));
    }
    if facts.adult.contains(id.as_str()) {
        let message = format_product_text(
            "年齢制限のある商品は、AI エージェントからはダウンロードできません。VRCLibMan の画面から取得してください",
            product,
        );
        return Ok(Reply::error(403, &message));
    }
    let filename = body.filename.trim();
    let wanted = body.variation.as_deref().map(str::trim);
    let rows: Vec<_> = snapshot
        .download_rows
        .iter()
        .filter(|row| row.booth_id == id && row.filename == filename)
        .filter(|row| wanted.is_none_or(|variation| row.variation == variation))
        .collect();
    match rows.as_slice() {
        [] => Ok(Reply::error(
            404,
            "そのファイルはこの商品のダウンロード一覧にありません。product_files で名前を確かめてください",
        )),
        [row] => Ok(Reply::Download(DownloadPlan {
            booth_id: id,
            variation: row.variation.clone(),
            filename: row.filename.clone(),
        })),
        _ => Ok(Reply::error(
            400,
            "同じ名前のファイルが複数のバリエーションにあります。variation を指定してください",
        )),
    }
}

/// Unity の Import 画面に渡すファイルの計画を作る。実際のパス確認と取り出しはデータベースのロックの外で行う。
fn plan_unity_import(
    connection: &Connection,
    body: ImportToUnityBody,
    adult_ok: bool,
) -> Result<Reply, String> {
    let id = body.booth_id.trim().to_string();
    if !valid_id(&id) {
        return Ok(Reply::error(400, "商品IDを読めません"));
    }
    let filename = body.filename.trim().to_string();
    if filename.is_empty() {
        return Ok(Reply::error(400, "ファイル名を指定してください"));
    }
    if body.entries.is_some() && !crate::archive::supported(std::path::Path::new(&filename)) {
        return Ok(Reply::error(
            400,
            "単体ファイルには entries を指定できません",
        ));
    }
    let entries = body.entries.unwrap_or_default();
    if entries.iter().any(|e| e.trim().is_empty()) {
        return Ok(Reply::error(400, "空の項目は指定できません"));
    }
    if entries.len() > MAX_IMPORT_ENTRIES {
        return Ok(Reply::error(
            400,
            "一度に渡せるパッケージが多すぎます（上限 20 件）",
        ));
    }
    let project = match body.project {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                None
            } else if trimmed.chars().count() > 1024 {
                return Ok(Reply::error(400, "プロジェクトの指定が長すぎます"));
            } else {
                Some(trimmed)
            }
        }
        None => None,
    };
    let snapshot = db::load_snapshot(connection)?;
    let facts = Facts::new(&snapshot);
    let Some(product) = facts.products.get(id.as_str()) else {
        return Ok(Reply::error(404, "この商品はライブラリにありません"));
    };
    let requires_adult = facts.adult.contains(id.as_str());
    if !adult_ok && requires_adult {
        return Ok(Reply::error(404, "この商品はライブラリにありません"));
    }
    let settings = db::settings(connection)?;
    let title = product.title.clone();
    drop(facts);
    let mut snapshot = snapshot;
    snapshot.download_rows.retain(|row| row.booth_id == id);
    snapshot
        .files
        .retain(|file| !file.is_dir && file.linked_product_id.as_deref() == Some(&id));
    if body.request_id.as_deref().is_some_and(|id| !token_ok(id)) {
        return Ok(Reply::error(400, "操作の指定が正しくありません"));
    }
    Ok(Reply::ImportToUnity(UnityImportPlan {
        request_id: body.request_id,
        requires_adult,
        booth_id: id,
        title,
        filename,
        variation: body.variation.map(|value| value.trim().to_string()),
        entries,
        project,
        library: settings.library_folder,
        remote: settings.remote_library_folder,
        snapshot,
    }))
}

/// データベースのロックの外で、インポート対象のファイルがライブラリかリモートの中にあることを確かめる。
pub(crate) fn resolve_import_source(plan: &UnityImportPlan) -> Result<PathBuf, (u16, String)> {
    use crate::model::FilePlace;
    let roots: Vec<PathBuf> = [
        file_browser::optional_root(&plan.library),
        file_browser::optional_root(&plan.remote),
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut snapshot = plan.snapshot.clone();
    crate::library_files::fill_places(&mut snapshot, &plan.remote);
    let mut rows: Vec<FileRow> = snapshot
        .placed_downloads
        .iter()
        .map(|placed| FileRow {
            filename: placed.filename.clone(),
            variation: placed.variation.clone(),
            size: placed.size_bytes,
            found: match placed.state {
                FilePlace::Local => placed.local_path.clone().map(|path| (path, "local")),
                FilePlace::Remote => placed.remote_path.clone().map(|path| (path, "remote")),
                _ => None,
            },
        })
        .collect();
    let placed_names: HashSet<&str> = snapshot
        .placed_downloads
        .iter()
        .map(|placed| placed.filename.as_str())
        .collect();
    rows.extend(
        snapshot
            .files
            .iter()
            .filter(|file| !placed_names.contains(file.filename.as_str()))
            .map(|file| FileRow {
                filename: file.filename.clone(),
                variation: String::new(),
                size: Some(file.size),
                found: Some((file.path.clone(), "local")),
            }),
    );
    let wanted = plan.variation.as_deref();
    let matched: Vec<&FileRow> = rows
        .iter()
        .filter(|row| row.filename == plan.filename)
        .filter(|row| wanted.is_none_or(|variation| row.variation == variation))
        .collect();
    let row = match matched.as_slice() {
        [] => {
            return Err((
                404,
                "そのファイルはこの商品に見つかりません。product_files で名前を確かめてください"
                    .into(),
            ));
        }
        [one] => *one,
        _ => {
            return Err((
                400,
                "同じ名前のファイルが複数のバリエーションにあります。variation を指定してください"
                    .into(),
            ));
        }
    };
    let Some((raw, _)) = row.found.as_ref() else {
        return Err((404, "このファイルはまだ手元にありません".into()));
    };
    inside_roots(raw, &roots).ok_or_else(|| {
        (
            403,
            "ライブラリ（またはリモートライブラリ）の中のファイルだけを Unity に渡せます".into(),
        )
    })
}

/// 受け取ったファイルの場所と、中の Unity パッケージ。
pub(crate) fn downloaded(plan: &DownloadPlan, path: &str) -> Value {
    let mut value = json!({
        "boothId": plan.booth_id,
        "filename": plan.filename,
        "variation": plan.variation,
        "path": path,
    });
    let file = Path::new(path);
    if has_extension(file, "unitypackage") || crate::archive::supported(file) {
        match unity_import::list_packages(file) {
            Ok(list) => value["unityPackages"] = json!(list.packages),
            Err(error) => value["unityPackagesError"] = json!(error),
        }
    }
    value
}

/// データベースのロックの外で呼ぶ。パスを確かめ、zip と .unitypackage の中の Unity パッケージを並べる。
pub(crate) fn finish_files(pending: PendingFiles) -> Value {
    use crate::model::FilePlace;
    let roots: Vec<PathBuf> = [
        file_browser::optional_root(&pending.library),
        file_browser::optional_root(&pending.remote),
    ]
    .into_iter()
    .flatten()
    .collect();
    let mut snapshot = pending.snapshot;
    crate::library_files::fill_places(&mut snapshot, &pending.remote);
    let mut rows: Vec<FileRow> = snapshot
        .placed_downloads
        .iter()
        .map(|placed| FileRow {
            filename: placed.filename.clone(),
            variation: placed.variation.clone(),
            size: placed.size_bytes,
            found: match placed.state {
                FilePlace::Local => placed.local_path.clone().map(|path| (path, "local")),
                FilePlace::Remote => placed.remote_path.clone().map(|path| (path, "remote")),
                _ => None,
            },
        })
        .collect();
    // ダウンロード行の無い、スキャンで結び付けたファイル。
    let placed_names: HashSet<&str> = snapshot
        .placed_downloads
        .iter()
        .map(|placed| placed.filename.as_str())
        .collect();
    rows.extend(
        snapshot
            .files
            .iter()
            .filter(|file| !placed_names.contains(file.filename.as_str()))
            .map(|file| FileRow {
                filename: file.filename.clone(),
                variation: String::new(),
                size: Some(file.size),
                found: Some((file.path.clone(), "local")),
            }),
    );
    let mut listed = 0usize;
    let files: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            let inside = row
                .found
                .as_ref()
                .and_then(|(raw, place)| inside_roots(raw, &roots).map(|path| (path, *place)));
            let state = match (&inside, &row.found) {
                (Some((_, place)), _) => *place,
                (None, Some(_)) => "outsideLibrary",
                (None, None) => "notDownloaded",
            };
            let mut value = json!({
                "filename": row.filename,
                "variation": row.variation,
                "sizeBytes": row.size,
                "state": state,
            });
            if let Some((path, _)) = inside {
                value["path"] = json!(path.display().to_string());
                let package =
                    has_extension(&path, "unitypackage") || crate::archive::supported(&path);
                if package && listed < MAX_LISTED_ARCHIVES {
                    listed += 1;
                    match unity_import::list_packages(&path) {
                        Ok(list) => {
                            value["unityPackages"] = json!(list.packages);
                            if list.truncated {
                                value["unityPackagesTruncated"] = json!(true);
                            }
                        }
                        Err(error) => value["unityPackagesError"] = json!(error),
                    }
                }
            }
            value
        })
        .collect();
    json!({ "boothId": pending.booth_id, "title": pending.title, "files": files })
}

fn has_extension(path: &Path, extension: &str) -> bool {
    path.extension()
        .is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case(extension))
}

/// ライブラリかリモートのフォルダの中にあるとき、解決したパスを返す。
fn inside_roots(raw: &str, roots: &[PathBuf]) -> Option<PathBuf> {
    if roots.is_empty() {
        return None;
    }
    let requested = file_browser::requested_path(raw, "").ok()?;
    if !requested.is_absolute() {
        return None;
    }
    let resolved = file_browser::resolve(&requested).ok()?;
    roots
        .iter()
        .any(|root| resolved.starts_with(root) && resolved != *root)
        .then_some(resolved)
}

/// 検索や一覧の 1 件に添える事実。
struct Facts<'a> {
    products: HashMap<&'a str, &'a Product>,
    adult: HashSet<&'a str>,
    avatars_of: HashMap<&'a str, Vec<&'a str>>,
    has_files: HashSet<&'a str>,
}

impl<'a> Facts<'a> {
    fn new(snapshot: &'a view::Snapshot) -> Self {
        let names: HashMap<&str, &str> = snapshot
            .avatars
            .iter()
            .map(|avatar| (avatar.id.as_str(), avatar.display_name.as_str()))
            .collect();
        let mut avatars_of: HashMap<&str, Vec<&str>> = HashMap::new();
        for link in &snapshot.links {
            if let Some(name) = names.get(link.avatar_id.as_str()) {
                avatars_of
                    .entry(link.product_id.as_str())
                    .or_default()
                    .push(name);
            }
        }
        let has_files = snapshot
            .download_rows
            .iter()
            .filter(|row| {
                row.local_path
                    .as_deref()
                    .is_some_and(|path| !path.is_empty())
            })
            .map(|row| row.booth_id.as_str())
            .chain(
                snapshot
                    .files
                    .iter()
                    .filter(|file| !file.is_dir)
                    .filter_map(|file| file.linked_product_id.as_deref()),
            )
            .collect();
        Facts {
            products: snapshot
                .products
                .iter()
                .map(|product| (product.booth_id.as_str(), product))
                .collect(),
            adult: snapshot
                .product_flags
                .iter()
                .filter(|flag| flag.is_adult == Some(true))
                .map(|flag| flag.booth_id.as_str())
                .collect(),
            avatars_of,
            has_files,
        }
    }

    fn item(&self, product: &Product) -> Value {
        let adult = self.adult.contains(product.booth_id.as_str());
        let genre = product.genre.as_deref().map(genre_label);
        let mut value = json!({
            "boothId": product.booth_id,
            "title": product.title,
            "shop": product.shop,
            "category": product.category.map(Category::as_str),
            "genre": genre,
            "compatibleAvatars": self.avatars_of.get(product.booth_id.as_str()).cloned().unwrap_or_default(),
            "generic": product.is_generic,
            "hasLocalFiles": self.has_files.contains(product.booth_id.as_str()),
        });
        if adult {
            value["adult"] = json!(true);
        } else if !product.description_snippet.is_empty() {
            value["snippet"] = json!(
                product
                    .description_snippet
                    .chars()
                    .take(SNIPPET_CHARS)
                    .collect::<String>()
            );
        }
        value
    }
}

/// AI エージェントに見せてよい商品だけの写し。R-18 を許していないときは、R-18 の商品とその結び付きを除く。
/// 一覧の件数や、R-18 の商品だけが指すアバター・R-18 の本体による所持から、見せない商品が漏れないようにするため。
/// `unity_project` の答え。入っている商品と、結び付けたアバターに対応していて入っていないと分かった商品。
/// 除外した商品と（設定でオフなら）R-18 の商品は出さない。パスは返さない。
pub(crate) fn unity_project_reply(
    connection: &Connection,
    project: &crate::unity_projects::UnityProject,
    contents: &crate::unity_index_store::ProjectContents,
    missing: &[String],
) -> Result<Value, String> {
    unity_project_reply_for_product(connection, project, contents, missing, product_name())
}

fn unity_project_reply_for_product(
    connection: &Connection,
    project: &crate::unity_projects::UnityProject,
    contents: &crate::unity_index_store::ProjectContents,
    missing: &[String],
    product: &str,
) -> Result<Value, String> {
    use crate::unity_index::Verdict;
    let adult_ok = include_adult(connection)?;
    let snapshot = visible_snapshot(connection, adult_ok)?;
    let facts = Facts::new(&snapshot);
    let verdict_name = |verdict: Verdict| match verdict {
        Verdict::Installed => "installed",
        Verdict::Partial => "partial",
        Verdict::Missing => "missing",
        Verdict::Unknown => "unknown",
        Verdict::Bundled => "bundled",
    };
    // 古い結果（調べたあとに索引が変わった）からは、入っている商品を言わない（画面のプレビューの行と同じ）。
    let installed: Vec<Value> = contents
        .products
        .iter()
        .filter(|_| !contents.stale)
        .filter(|product| matches!(product.verdict, Verdict::Installed | Verdict::Partial))
        .filter_map(|product| {
            let found = facts.products.get(product.booth_id.as_str())?;
            let mut value = facts.item(found);
            value["installed"] = json!(verdict_name(product.verdict));
            Some(value)
        })
        .collect();
    let not_installed: Vec<Value> = missing
        .iter()
        .filter_map(|id| facts.products.get(id.as_str()))
        .map(|product| facts.item(product))
        .collect();
    let mut value = json!({
        "project": {
            "name": project.name,
            "unityVersion": project.version,
            "kind": project.kind,
            "avatars": project.avatars.iter().map(|avatar| avatar.name.clone()).collect::<Vec<_>>(),
        },
        "scannedAt": contents.scanned_at,
        "installed": installed,
        "notInstalledCompatible": not_installed,
    });
    match contents.scanned_at {
        None => {
            value["note"] = json!(
                format_product_text(
                    "このプロジェクトはまだ調べていません。VRCLibMan の「プロジェクト」でこのプロジェクトを開くと調べます。調べるまでは、入っていないとは言えません。",
                    product,
                )
                .as_ref()
            )
        }
        Some(_) if contents.stale => {
            value["note"] = json!(
                format_product_text(
                    "前に調べたあとにライブラリかプロジェクトが変わったので、入っている商品は返していません。VRCLibMan の「プロジェクト」でこのプロジェクトを開くと調べ直します。",
                    product,
                )
                .as_ref()
            )
        }
        Some(_) if !contents.complete => {
            value["note"] = json!(
                "プロジェクトが大きいか読めないファイルがあり、途中までしか調べられませんでした。installed に無い商品も、入っていないとは限りません。"
            )
        }
        _ => {}
    }
    Ok(value)
}

fn visible_snapshot(connection: &Connection, adult_ok: bool) -> Result<view::Snapshot, String> {
    let mut snapshot = db::load_snapshot(connection)?;
    if adult_ok {
        return Ok(snapshot);
    }
    let adult: HashSet<String> = snapshot
        .product_flags
        .iter()
        .filter(|flag| flag.is_adult == Some(true))
        .map(|flag| flag.booth_id.clone())
        .collect();
    if adult.is_empty() {
        return Ok(snapshot);
    }
    snapshot
        .products
        .retain(|product| !adult.contains(&product.booth_id));
    snapshot
        .links
        .retain(|link| !adult.contains(&link.product_id));
    snapshot
        .download_rows
        .retain(|row| !adult.contains(&row.booth_id));
    snapshot.files.retain(|file| {
        !file
            .linked_product_id
            .as_ref()
            .is_some_and(|id| adult.contains(id))
    });
    let bodies: HashSet<&str> = snapshot
        .products
        .iter()
        .filter(|product| product.category == Some(Category::Avatar))
        .map(|product| product.booth_id.as_str())
        .collect();
    let owned: HashSet<String> = snapshot
        .links
        .iter()
        .filter(|link| bodies.contains(link.product_id.as_str()))
        .map(|link| link.avatar_id.clone())
        .collect();
    for avatar in &mut snapshot.avatars {
        avatar.owned = avatar.owned && owned.contains(&avatar.id);
    }
    Ok(snapshot)
}

fn genre_label(key: &str) -> String {
    crate::genre::ASSET_GENRES
        .iter()
        .chain(crate::genre::WORLD_GENRES)
        .find(|(known, _)| *known == key)
        .map(|(_, label)| label.to_string())
        .unwrap_or_else(|| key.to_string())
}

fn find_avatar<'a>(snapshot: &'a view::Snapshot, raw: &str) -> Option<&'a crate::model::Avatar> {
    let raw = raw.trim();
    if raw.is_empty() || raw.chars().count() > 200 {
        return None;
    }
    snapshot
        .avatars
        .iter()
        .find(|avatar| avatar.id == raw)
        .or_else(|| {
            snapshot
                .avatars
                .iter()
                .find(|avatar| avatar.display_name == raw)
        })
        .or_else(|| crate::resolve::resolve_name(raw, &snapshot.avatars))
}

/// Unity では空の検索語でも一覧できる。MCP の入力形式と件数制限は変えない。
#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct UnitySearch {
    pub query: String,
    pub kind: String,
    pub category: String,
    pub genre: String,
    pub avatar: String,
    pub offset: usize,
}

pub(crate) fn search_library_page(
    connection: &Connection,
    filters: &UnitySearch,
    limit: usize,
) -> Result<Reply, String> {
    let category = filters.category.trim();
    if !matches!(category, "" | "uncategorized") && Category::parse(category).is_none() {
        return Ok(Reply::error(400, "カテゴリを読めません"));
    }
    search_inner(
        connection,
        SearchBody {
            query: filters.query.clone(),
            kind: Some(filters.kind.clone()),
            genre: Some(filters.genre.clone()),
            avatar: Some(filters.avatar.clone()),
            limit: Some(limit),
        },
        true,
        Some((category, filters.offset)),
    )
}

fn search(connection: &Connection, body: SearchBody, adult_ok: bool) -> Result<Reply, String> {
    search_inner(connection, body, adult_ok, None)
}

fn search_inner(
    connection: &Connection,
    body: SearchBody,
    adult_ok: bool,
    unity_page: Option<(&str, usize)>,
) -> Result<Reply, String> {
    let (category_filter, offset) = unity_page.unwrap_or_default();
    let snapshot = visible_snapshot(connection, adult_ok)?;
    let facts = Facts::new(&snapshot);
    let query = body.query.trim();
    let avatar = match body
        .avatar
        .as_deref()
        .map(str::trim)
        .filter(|a| !a.is_empty())
    {
        Some(raw) if unity_page.is_some() => {
            // 選択後に削除された ID を別のアバターの別名として解決しない。
            let Some(avatar) = snapshot.avatars.iter().find(|a| a.owned && a.id == raw) else {
                return Ok(Reply::error(
                    400,
                    "所持アバターが見つかりません。絞り込みを解除してください",
                ));
            };
            Some(avatar)
        }
        Some(raw) => match find_avatar(&snapshot, raw) {
            Some(avatar) => Some(avatar),
            None => {
                return Ok(Reply::error(
                    404,
                    "アバターが見つかりません。list_avatars で名前を確かめてください",
                ));
            }
        },
        None => None,
    };
    let kind = body
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty());
    if kind.is_some_and(|kind| !matches!(kind, "asset" | "world" | "avatar")) {
        return Ok(Reply::error(
            400,
            "kind は asset・world・avatar のどれかです",
        ));
    }
    let genre = body
        .genre
        .as_deref()
        .map(str::trim)
        .filter(|g| !g.is_empty());
    if unity_page.is_none() && query.is_empty() && avatar.is_none() && genre.is_none() {
        return Ok(Reply::error(
            400,
            "query・avatar・genre のどれかを指定してください",
        ));
    }
    let ids: Vec<String> = if query.is_empty() {
        snapshot
            .products
            .iter()
            .map(|product| product.booth_id.clone())
            .collect()
    } else {
        crate::search::product_ids(connection, query)?
    };
    // アバターの絞り込みは、アバター詳細と同じ並び（素体経由・汎用・対応版未設定を含む）。
    let for_avatar: Option<HashMap<String, bool>> = avatar.and_then(|avatar| {
        view::panel_avatar_sections(&snapshot, &avatar.id).map(|sections| {
            sections
                .into_iter()
                .flat_map(|section| section.items)
                .map(|item| (item.booth_id, item.via_base_body))
                .collect()
        })
    });
    let limit = body.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let mut total = 0usize;
    let mut items = Vec::new();
    for id in &ids {
        let Some(product) = facts.products.get(id.as_str()) else {
            continue;
        };
        if !adult_ok && facts.adult.contains(id.as_str()) {
            continue;
        }
        let category = product.category;
        let kind_ok = match kind {
            None => true,
            Some("avatar") => category == Some(Category::Avatar),
            Some("world") => category == Some(Category::World),
            Some(_) => !matches!(category, Some(Category::Avatar) | Some(Category::World)),
        };
        if !kind_ok
            || (!category_filter.is_empty()
                && category.map(Category::as_str).unwrap_or("uncategorized") != category_filter)
        {
            continue;
        }
        if let Some(genre) = genre
            && !product
                .genre
                .as_deref()
                .is_some_and(|key| key == genre || genre_label(key) == genre)
        {
            continue;
        }
        let via = match &for_avatar {
            Some(map) => match map.get(id) {
                Some(via) => Some(*via),
                None => continue,
            },
            None => None,
        };
        if total >= offset && items.len() < limit {
            let mut value = facts.item(product);
            if let Some(via) = via {
                value["viaBaseBody"] = json!(via);
            }
            items.push(value);
        }
        total += 1;
    }
    let mut page = json!({
        "total": total,
        "offset": offset,
        "returned": items.len(),
        "items": items,
    });
    if unity_page.is_some() {
        // 候補は表示中の 50 件や検索語に依存させない。
        let mut avatars: Vec<_> = snapshot.avatars.iter().filter(|a| a.owned).collect();
        avatars.sort_by_key(|a| (&a.display_name, &a.id));
        page["avatars"] = Value::Array(
            avatars
                .into_iter()
                .map(|a| json!({"key": a.id, "label": a.display_name}))
                .collect(),
        );
        page["genres"] = Value::Array(
            crate::genre::ASSET_GENRES
                .iter()
                .chain(crate::genre::WORLD_GENRES)
                .filter_map(|(key, label)| {
                    let category = crate::genre::category_for_genre(key)?;
                    Some(json!({"key": key, "label": label, "category": category.as_str()}))
                })
                .collect(),
        );
    }
    Ok(Reply::ok(page))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef";

    fn bearer() -> String {
        format!("Bearer {TOKEN}")
    }

    #[test]
    fn hmac_matches_rfc_4231_and_proofs_are_bound_to_nonce_label_and_token() {
        // RFC 4231 のテストケース 2 と 6（鍵がブロックより長い）。
        assert_eq!(
            hex(&hmac_sha256(
                b"Jefe",
                &[b"what do ya want ", b"for nothing?"]
            )),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert_eq!(
            hex(&hmac_sha256(
                &[0xaa; 131],
                &[b"Test Using Larger Than Block-Size Key - Hash Key First"]
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
        let token = "0123456789abcdef0123456789abcdef";
        let nonce = [7u8; NONCE_BYTES];
        let proof = server_proof(PROOF_LABEL, token, &nonce);
        assert_ne!(proof, server_proof(PROOF_LABEL, token, &[8u8; NONCE_BYTES]));
        assert_ne!(
            proof,
            server_proof(crate::unity_bridge::PROOF_LABEL, token, &nonce)
        );
        assert_ne!(
            proof,
            server_proof(PROOF_LABEL, "0123456789abcdef0123456789abcdee", &nonce)
        );
        assert_eq!(decode_hex32(&hex(&proof)), Some(proof));
        assert_eq!(decode_hex32(&hex(&proof).to_uppercase()), Some(proof));
        assert_eq!(decode_hex32(&hex(&proof)[..62]), None);
        assert_eq!(decode_hex32(&format!("{}zz", &hex(&proof)[..62])), None);
        assert_eq!(decode_hex32(&format!("{}+1", &hex(&proof)[..62])), None);
    }

    #[test]
    fn gate_rejects_browsers_disabled_and_wrong_codes() {
        let ok = gate(
            "POST",
            "/mcp/list_avatars",
            None,
            Some(&bearer()),
            true,
            TOKEN,
            false,
        );
        assert_eq!(ok, Ok(Route::Avatars));
        let web = gate(
            "POST",
            "/mcp/list_avatars",
            Some("https://example.com"),
            Some(&bearer()),
            true,
            TOKEN,
            false,
        );
        assert_eq!(web.unwrap_err().0, 403);
        let extension = gate(
            "POST",
            "/mcp/list_avatars",
            Some("chrome-extension://ljogdbanapchdibbojckfaifjceffigj"),
            Some(&bearer()),
            true,
            TOKEN,
            false,
        );
        assert_eq!(extension.unwrap_err().0, 403);
        let off = gate(
            "POST",
            "/mcp/list_avatars",
            None,
            Some(&bearer()),
            false,
            TOKEN,
            false,
        );
        assert_eq!(off.unwrap_err().0, 403);
        let wrong = gate(
            "POST",
            "/mcp/list_avatars",
            None,
            Some("Bearer 0123456789abcdef0123456789abcdee"),
            true,
            TOKEN,
            false,
        );
        assert_eq!(wrong.unwrap_err().0, 401);
        let none = gate("POST", "/mcp/list_avatars", None, None, true, TOKEN, false);
        assert_eq!(none.unwrap_err().0, 401);
        let empty_expected = gate(
            "POST",
            "/mcp/list_avatars",
            None,
            Some("Bearer "),
            true,
            "",
            false,
        );
        assert_eq!(empty_expected.unwrap_err().0, 401);
        let locked = gate(
            "POST",
            "/mcp/list_avatars",
            None,
            Some(&bearer()),
            true,
            TOKEN,
            true,
        );
        assert_eq!(locked.unwrap_err().0, 429);
        let get = gate(
            "GET",
            "/mcp/list_avatars",
            None,
            Some(&bearer()),
            true,
            TOKEN,
            false,
        );
        assert_eq!(get.unwrap_err().0, 405);
        let unknown = gate(
            "POST",
            "/mcp/delete",
            None,
            Some(&bearer()),
            true,
            TOKEN,
            false,
        );
        assert_eq!(unknown.unwrap_err().0, 404);
    }

    fn json_of(reply: Reply) -> (u16, Value) {
        match reply {
            Reply::Json { status, body } => (status, body),
            Reply::Files(pending) => (200, finish_files(pending)),
            Reply::Download(plan) => (
                200,
                json!({ "plan": plan.filename, "variation": plan.variation }),
            ),
            Reply::CancelUnityImport(_) => (200, json!({})),
            Reply::ImportToUnity(plan) => match resolve_import_source(&plan) {
                Ok(path) => (
                    200,
                    json!({
                        "boothId": plan.booth_id,
                        "filename": plan.filename,
                        "path": path.display().to_string(),
                        "entries": plan.entries,
                        "project": plan.project,
                    }),
                ),
                Err((status, message)) => (status, json!({ "error": message })),
            },
            Reply::UnityProject(project) => (200, json!({ "unityProject": project })),
        }
    }

    #[test]
    fn unity_project_reply_hides_adult_and_excluded_products_and_paths() {
        use crate::unity_index::Verdict;
        use crate::unity_index_store::{PackageInstall, ProductInstall, ProjectContents};
        let (_library, _outside, connection) = library();
        connection
            .execute_batch(
                "INSERT INTO products (booth_id, title, category, genre, imported_at, updated_at) VALUES ('8101', '見本の衣装', 'outfit', 'outfit', 't', 't');
                 INSERT INTO products (booth_id, title, category, genre, is_adult, imported_at, updated_at) VALUES ('8102', '大人の衣装', 'outfit', 'outfit', 1, 't', 't');
                 INSERT INTO products (booth_id, title, category, genre, imported_at, updated_at) VALUES ('8103', '除外した衣装', 'outfit', 'outfit', 't', 't');
                 INSERT INTO products (booth_id, title, category, genre, imported_at, updated_at) VALUES ('8104', '入っていない髪', 'hair', 'hair', 't', 't');
                 INSERT INTO product_exclusions (booth_id, excluded_at) VALUES ('8103', 't');",
            )
            .unwrap();
        let installed = |id: &str, verdict: Verdict| ProductInstall {
            booth_id: id.into(),
            verdict,
            packages: vec![PackageInstall {
                name: "a.unitypackage".into(),
                source_path: "C:\\Secret\\Library\\a.zip".into(),
                verdict,
                unique_total: 4,
                unique_matched: 4,
                matched: 4,
                bundled_with: None,
                closest: false,
                loose: false,
                sizes: Default::default(),
            }],
        };
        let contents = ProjectContents {
            scanned_at: Some(1),
            complete: true,
            stale: false,
            products: vec![
                installed("8101", Verdict::Installed),
                installed("8102", Verdict::Installed),
                installed("8103", Verdict::Partial),
                installed("8104", Verdict::Missing),
            ],
        };
        let project = crate::unity_projects::UnityProject {
            id: "0".repeat(16),
            name: "Plum".into(),
            path: "D:\\SecretProjects\\Plum".into(),
            state: "ok",
            version: "2022.3.22f1".into(),
            kind: "avatar",
            packages: vec![],
            source: "alcom",
            hidden: false,
            running: "closed",
            editor_available: true,
            avatars: vec![],
            modified: None,
            thumbnail_path: None,
            thumbnail_version: None,
            thumbnail_source: None,
            installed_count: None,
            bridge_installed: false,
            bridge_needs_repair: false,
        };
        let value =
            unity_project_reply(&connection, &project, &contents, &["8104".into()]).unwrap();
        let ids = |key: &str| -> Vec<String> {
            value[key]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["boothId"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(ids("installed"), ["8101"]);
        assert_eq!(value["installed"][0]["installed"], "installed");
        assert_eq!(ids("notInstalledCompatible"), ["8104"]);
        assert!(value.get("note").is_none());
        let text = value.to_string();
        assert!(!text.contains("Secret"), "パスを返さない");
        // 調べていなければ、そう伝える。
        let unscanned = ProjectContents {
            scanned_at: None,
            complete: false,
            stale: false,
            products: vec![],
        };
        let value = unity_project_reply(&connection, &project, &unscanned, &[]).unwrap();
        assert!(
            value["note"]
                .as_str()
                .unwrap()
                .contains("まだ調べていません")
        );
        // 古い結果からは、入っている商品を返さず、調べ直すよう伝える。
        let stale = ProjectContents {
            stale: true,
            ..contents
        };
        let value = unity_project_reply(&connection, &project, &stale, &[]).unwrap();
        assert!(value["installed"].as_array().unwrap().is_empty());
        assert!(value["note"].as_str().unwrap().contains("返していません"));
        // 本文の形を確かめる。
        assert_eq!(route("/mcp/unity_project"), Some(Route::UnityProject));
        let (status, _) =
            json_of(handle(&connection, Route::UnityProject, r#"{"project":""}"#).unwrap());
        assert_eq!(status, 400);
        let (_, body) =
            json_of(handle(&connection, Route::UnityProject, r#"{"project":"Plum"}"#).unwrap());
        assert_eq!(body["unityProject"], "Plum");
        let (status, _) =
            json_of(handle(&connection, Route::UnityProject, r#"{"other":1}"#).unwrap());
        assert_eq!(status, 400);
    }

    #[test]
    fn avatar_listing_hides_what_only_adult_items_show() {
        let (_library, _outside, connection) = library();
        connection
            .execute_batch(
                "INSERT INTO avatars (id, display_name, owned) VALUES ('kakuu', '架空ちゃん', 1);
                 INSERT INTO avatars (id, display_name, owned) VALUES ('mixed', '混在ちゃん', 0);
                 INSERT INTO products (booth_id, title, category, is_adult, imported_at, updated_at) VALUES ('7001', '架空ちゃん本体', 'avatar', 1, 't', 't');
                 INSERT INTO products (booth_id, title, category, genre, is_adult, imported_at, updated_at) VALUES ('7002', '大人の衣装', 'outfit', 'outfit', 1, 't', 't');
                 INSERT INTO products (booth_id, title, category, genre, imported_at, updated_at) VALUES ('7003', '普通の衣装', 'outfit', 'outfit', 't', 't');
                 INSERT INTO product_avatars (product_id, avatar_id, source) VALUES ('7001', 'kakuu', 'rule');
                 INSERT INTO product_avatars (product_id, avatar_id, source) VALUES ('7002', 'kakuu', 'rule');
                 INSERT INTO product_avatars (product_id, avatar_id, source) VALUES ('7002', 'mixed', 'rule');
                 INSERT INTO product_avatars (product_id, avatar_id, source) VALUES ('7003', 'mixed', 'rule');",
            )
            .unwrap();
        let avatars = |connection: &Connection| {
            let (_, body) = json_of(handle(connection, Route::Avatars, "").unwrap());
            body["avatars"]
                .as_array()
                .unwrap()
                .iter()
                .map(|avatar| {
                    (
                        avatar["id"].as_str().unwrap().to_string(),
                        avatar["itemCount"].as_u64().unwrap(),
                    )
                })
                .collect::<HashMap<_, _>>()
        };
        let hidden = avatars(&connection);
        assert!(
            !hidden.contains_key("kakuu"),
            "R-18 の商品だけが指すアバターは出さない"
        );
        let hidden_items = |connection: &Connection| {
            let (_, body) =
                json_of(handle(connection, Route::AvatarAssets, r#"{"avatar":"mixed"}"#).unwrap());
            body["sections"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|section| section["items"].as_array().unwrap().clone())
                .map(|item| item["boothId"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(hidden_items(&connection), ["7003"], "R-18 の商品は出さない");
        assert!(hidden.contains_key("mixed"));
        let (status, _) =
            json_of(handle(&connection, Route::AvatarAssets, r#"{"avatar":"kakuu"}"#).unwrap());
        assert_eq!(status, 200);
        db::set_setting(&connection, ADULT_KEY, "1").unwrap();
        let shown = avatars(&connection);
        assert!(shown.contains_key("kakuu"), "許したときは出す");
        let mut items = hidden_items(&connection);
        items.sort();
        assert_eq!(items, ["7002", "7003"]);
        assert!(
            shown["mixed"] >= hidden["mixed"],
            "R-18 を許すと件数は減らない"
        );
    }

    #[test]
    fn download_needs_the_switch_and_refuses_adult_and_excluded() {
        let (_library, _outside, connection) = library();
        connection
            .execute_batch(
                "INSERT INTO product_files (booth_id, variation, filename) VALUES ('4242', 'Quest', 'missing.zip');
                 INSERT INTO product_files (booth_id, filename) VALUES ('5353', 'adult.zip');",
            )
            .unwrap();
        let ask = |body: &str| json_of(handle(&connection, Route::DownloadFile, body).unwrap());
        let body = r#"{"boothId":"4242","filename":"missing.zip","variation":""}"#;
        assert_eq!(ask(body).0, 403, "既定はオフ");
        let (_, caps) = json_of(handle(&connection, Route::Capabilities, "").unwrap());
        assert_eq!(caps["downloadFile"], false);
        db::set_setting(&connection, DOWNLOAD_KEY, "1").unwrap();
        let (_, caps) = json_of(handle(&connection, Route::Capabilities, "").unwrap());
        assert_eq!(caps["downloadFile"], true);
        let (status, plan) = ask(body);
        assert_eq!(status, 200);
        assert_eq!(plan["plan"], "missing.zip");
        assert_eq!(plan["variation"], "");
        assert_eq!(
            ask(r#"{"boothId":"4242","filename":"missing.zip"}"#).0,
            400,
            "2 つのバリエーションにある名前は指定が要る"
        );
        let (status, plan) =
            ask(r#"{"boothId":"4242","filename":"missing.zip","variation":"Quest"}"#);
        assert_eq!((status, plan["variation"].as_str()), (200, Some("Quest")));
        assert_eq!(ask(r#"{"boothId":"4242","filename":"nope.zip"}"#).0, 404);
        db::set_setting(&connection, ADULT_KEY, "1").unwrap();
        assert_eq!(
            ask(r#"{"boothId":"5353","filename":"adult.zip"}"#).0,
            403,
            "R-18 は許可しても取らない"
        );
        assert_eq!(
            ask(r#"{"boothId":"6464","filename":"x.zip"}"#).0,
            404,
            "除外した商品"
        );
        assert_eq!(
            ask(r#"{"boothId":"4242","filename":"a","files":["b"]}"#).0,
            400,
            "一括の指定は読まない"
        );
    }

    fn library() -> (tempfile::TempDir, tempfile::TempDir, Connection) {
        let library = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(library.path().join("4242")).unwrap();
        let inside = library.path().join("4242").join("pack.unitypackage");
        std::fs::write(&inside, b"x").unwrap();
        let elsewhere = outside.path().join("other.unitypackage");
        std::fs::write(&elsewhere, b"y").unwrap();
        let connection = db::open_memory().unwrap();
        connection
            .execute_batch(
                "INSERT INTO products (booth_id, title, description_snippet, imported_at, updated_at) VALUES ('4242', '架空のパーカー', '架空ちゃん対応のパーカーです', 't', 't');
                 INSERT INTO products (booth_id, title, is_adult, description_snippet, imported_at, updated_at) VALUES ('5353', '架空のパーカー 大人', 1, '本文', 't', 't');
                 INSERT INTO products (booth_id, title, imported_at, updated_at) VALUES ('6464', '架空のパーカー 除外', 't', 't');
                 INSERT INTO product_exclusions (booth_id, excluded_at) VALUES ('6464', 't');
                 INSERT INTO product_files (booth_id, filename) VALUES ('4242', 'missing.zip');",
            )
            .unwrap();
        for (name, path) in [
            ("pack.unitypackage", &inside),
            ("other.unitypackage", &elsewhere),
        ] {
            connection
                .execute(
                    "INSERT INTO product_files (booth_id, filename, downloaded, local_path) VALUES ('4242', ?1, 1, ?2)",
                    rusqlite::params![name, path.display().to_string()],
                )
                .unwrap();
        }
        // リモートにだけあるファイル。手元のパスは記録していない。
        let remote = library.path().join("remote");
        std::fs::create_dir_all(remote.join("4242")).unwrap();
        std::fs::write(remote.join("4242").join("synced.zip"), b"z").unwrap();
        connection
            .execute(
                "INSERT INTO product_files (booth_id, filename, downloaded) VALUES ('4242', 'synced.zip', 1)",
                [],
            )
            .unwrap();
        db::set_setting(
            &connection,
            "remote_library_folder",
            &remote.display().to_string(),
        )
        .unwrap();
        db::set_setting(
            &connection,
            "library_folder",
            &library.path().display().to_string(),
        )
        .unwrap();
        (library, outside, connection)
    }

    #[test]
    fn search_hides_excluded_and_adult_products_unless_allowed() {
        let (_library, _outside, connection) = library();
        let (status, body) =
            json_of(handle(&connection, Route::Search, r#"{"query":"パーカー"}"#).unwrap());
        assert_eq!(status, 200);
        let ids: Vec<&str> = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["boothId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["4242"]);
        assert_eq!(body["items"][0]["hasLocalFiles"], true);
        assert!(
            body["items"][0]["snippet"]
                .as_str()
                .unwrap()
                .contains("架空ちゃん")
        );
        assert!(body["items"][0].get("url").is_none());

        db::set_setting(&connection, ADULT_KEY, "1").unwrap();
        let (_, body) =
            json_of(handle(&connection, Route::Search, r#"{"query":"パーカー"}"#).unwrap());
        let adult = body["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["boothId"] == "5353")
            .expect("allowed adult item");
        assert_eq!(adult["adult"], true);
        assert!(adult.get("snippet").is_none(), "R-18 の説明は返さない");
        assert_eq!(body["total"], 2, "除外した商品は返さない");

        let (status, _) = json_of(handle(&connection, Route::Search, "{}").unwrap());
        assert_eq!(status, 400);
        let (status, _) =
            json_of(handle(&connection, Route::Search, r#"{"query":"x","rm":1}"#).unwrap());
        assert_eq!(status, 400);
    }

    #[test]
    fn product_files_returns_only_paths_inside_the_library() {
        let (_library, _outside, connection) = library();
        let (status, body) =
            json_of(handle(&connection, Route::ProductFiles, r#"{"boothId":"4242"}"#).unwrap());
        assert_eq!(status, 200);
        let files = body["files"].as_array().unwrap();
        let by_name = |name: &str| {
            files
                .iter()
                .find(|file| file["filename"] == name)
                .unwrap()
                .clone()
        };
        let inside = by_name("pack.unitypackage");
        assert_eq!(inside["state"], "local");
        assert!(
            inside["path"]
                .as_str()
                .unwrap()
                .ends_with("pack.unitypackage")
        );
        assert_eq!(inside["unityPackages"][0]["name"], "pack.unitypackage");
        let outside = by_name("other.unitypackage");
        assert_eq!(outside["state"], "outsideLibrary");
        assert!(outside.get("path").is_none());
        assert_eq!(by_name("missing.zip")["state"], "notDownloaded");
        let synced = by_name("synced.zip");
        assert_eq!(synced["state"], "remote");
        assert!(synced["path"].as_str().unwrap().ends_with("synced.zip"));

        let (status, _) =
            json_of(handle(&connection, Route::ProductFiles, r#"{"boothId":"5353"}"#).unwrap());
        assert_eq!(status, 404, "R-18 は許すまで見せない");
        let (status, _) =
            json_of(handle(&connection, Route::ProductFiles, r#"{"boothId":"6464"}"#).unwrap());
        assert_eq!(status, 404, "除外した商品");
        let (status, _) =
            json_of(handle(&connection, Route::ProductFiles, r#"{"boothId":"../1"}"#).unwrap());
        assert_eq!(status, 400);
    }

    #[test]
    fn token_file_follows_the_switch() {
        let dir = tempfile::tempdir().unwrap();
        let mut connection = db::open_memory().unwrap();
        let defaults = McpPermissions::default();
        sync_token_file(&connection, dir.path()).unwrap();
        assert!(!dir.path().join(TOKEN_FILE).exists());
        save(&mut connection, dir.path(), true, &defaults).unwrap();
        let written = std::fs::read_to_string(dir.path().join(TOKEN_FILE)).unwrap();
        assert!(token_ok(&written));
        assert_eq!(written, token(&connection).unwrap());
        regenerate(&connection, dir.path()).unwrap();
        let renewed = std::fs::read_to_string(dir.path().join(TOKEN_FILE)).unwrap();
        assert_ne!(renewed, written);
        save(&mut connection, dir.path(), false, &defaults).unwrap();
        assert!(!dir.path().join(TOKEN_FILE).exists());
    }

    #[test]
    fn permissions_gate_each_route_and_preserve_legacy_download_flag() {
        let dir = tempfile::tempdir().unwrap();
        let (_library, _outside, mut connection) = library();

        // 既定値：閲覧系 3 つがオン、ダウンロード・インポート・R-18 がオフ。
        let initial = permissions(&connection).unwrap();
        assert_eq!(initial, McpPermissions::default());

        // 旧キー `mcp_allow_download=1` のみがある既存 DB は `ask` として読む。
        db::set_setting(&connection, DOWNLOAD_KEY, "1").unwrap();
        assert_eq!(
            download_permission(&connection).unwrap(),
            DownloadPermission::Ask
        );

        // `save` で全権限を保存・復元できる。
        let custom = McpPermissions {
            allow_library: false,
            allow_files: false,
            allow_unity_project: false,
            download: DownloadPermission::Auto,
            allow_unity_import: true,
            include_adult: true,
        };
        save(&mut connection, dir.path(), true, &custom).unwrap();
        assert_eq!(permissions(&connection).unwrap(), custom);
        let (_, caps) = json_of(handle(&connection, Route::Capabilities, "").unwrap());
        assert_eq!(caps["allowLibrary"], false);
        assert_eq!(caps["allowFiles"], false);
        assert_eq!(caps["allowUnityProject"], false);
        assert_eq!(caps["download"], "auto");
        assert_eq!(caps["downloadFile"], true);
        assert_eq!(caps["allowUnityImport"], true);
        assert_eq!(caps["includeAdult"], true);

        // オフにした各閲覧系ルートは 403 で拒否される。
        assert_eq!(
            json_of(handle(&connection, Route::Search, r#"{"query":"パーカー"}"#).unwrap()).0,
            403
        );
        assert_eq!(
            json_of(handle(&connection, Route::Avatars, "").unwrap()).0,
            403
        );
        assert_eq!(
            json_of(handle(&connection, Route::AvatarAssets, r#"{"avatar":"x"}"#).unwrap()).0,
            403
        );
        assert_eq!(
            json_of(handle(&connection, Route::ProductFiles, r#"{"boothId":"4242"}"#).unwrap()).0,
            403
        );
        assert_eq!(
            json_of(handle(&connection, Route::UnityProject, r#"{"project":"Plum"}"#).unwrap()).0,
            403
        );
    }

    #[test]
    fn import_to_unity_needs_permission_and_validates_files() {
        let dir = tempfile::tempdir().unwrap();
        let (_library, _outside, mut connection) = library();
        assert_eq!(route("/mcp/import_to_unity"), Some(Route::ImportToUnity));
        let ask = |connection: &Connection, body: &str| {
            json_of(handle(connection, Route::ImportToUnity, body).unwrap())
        };
        // 既定はオフ
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"4242","filename":"pack.unitypackage"}"#
            )
            .0,
            403
        );
        let mut perms = McpPermissions::default();
        perms.allow_unity_import = true;
        save(&mut connection, dir.path(), true, &perms).unwrap();

        let (status, body) = ask(
            &connection,
            r#"{"boothId":"4242","filename":"pack.unitypackage","project":"Plum"}"#,
        );
        assert_eq!(status, 200);
        assert_eq!(body["boothId"], "4242");
        assert_eq!(body["project"], "Plum");
        assert!(
            body["path"]
                .as_str()
                .unwrap()
                .ends_with("pack.unitypackage")
        );
        for entries in [serde_json::json!([]), serde_json::json!(["x"])] {
            assert_eq!(ask(&connection, &serde_json::json!({"boothId":"4242","filename":"pack.unitypackage","entries":entries}).to_string()).0,400);
        }
        assert!(require_import_enabled(&connection, false).is_ok());
        assert!(require_import_enabled(&connection, true).is_err());
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"4242","filename":"pack.unitypackage","entries":null}"#
            )
            .0,
            400
        );
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"4242","filename":"pack.zip","entries":null}"#
            )
            .0,
            400
        );
        perms.allow_unity_import = false;
        save(&mut connection, dir.path(), true, &perms).unwrap();
        assert!(require_import_enabled(&connection, false).is_err());
        perms.allow_unity_import = true;
        save(&mut connection, dir.path(), false, &perms).unwrap();
        assert!(require_import_enabled(&connection, false).is_err());
        save(&mut connection, dir.path(), true, &perms).unwrap();
        // ライブラリ外のファイルは 403
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"4242","filename":"other.unitypackage"}"#
            )
            .0,
            403
        );
        // 未ダウンロードは 404
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"4242","filename":"missing.zip"}"#
            )
            .0,
            404
        );
        // 除外した商品は 404
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"6464","filename":"pack.unitypackage"}"#
            )
            .0,
            404
        );
        // R-18 は include_adult がオフなら 404
        assert_eq!(
            ask(
                &connection,
                r#"{"boothId":"5353","filename":"pack.unitypackage"}"#
            )
            .0,
            404
        );
    }

    #[test]
    fn private_files_are_replaced_without_touching_other_temporary_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(TOKEN_FILE);
        let other = path.with_extension("tmp");
        std::fs::write(&other, "untouched").unwrap();
        write_private(&path, "first").unwrap();
        write_private(&path, "second").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "second");
        assert_eq!(std::fs::read_to_string(&other).unwrap(), "untouched");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn libmanor_branding_updates_user_messages_and_keeps_protocol_constants() {
        use crate::unity_index_store::ProjectContents;
        assert_eq!(PROOF_LABEL, b"vrclibman-mcp-server-proof-v1");
        assert_eq!(TOKEN_FILE, "mcp-token");

        let legacy_wrong = format_product_text(WRONG_TOKEN_ERROR, "VRCLibMan");
        assert!(matches!(legacy_wrong, std::borrow::Cow::Borrowed(_)));
        assert!(legacy_wrong.contains("VRCLibMan") && !legacy_wrong.contains("LibManor"));
        let libmanor_wrong = format_product_text(WRONG_TOKEN_ERROR, "LibManor");
        assert!(libmanor_wrong.contains("LibManor") && !libmanor_wrong.contains("VRCLibMan"));
        let libmanor_off = format_product_text(DISABLED_ERROR, "LibManor");
        assert!(libmanor_off.contains("LibManor") && !libmanor_off.contains("VRCLibMan"));
        let preview_off = format_product_text(DISABLED_ERROR, "LibManor Preview");
        assert!(preview_off.contains("LibManor Preview") && !preview_off.contains("VRCLibMan"));

        let dir = tempfile::tempdir().unwrap();
        let (_library, _outside, mut connection) = library();
        let all_off = McpPermissions {
            allow_library: false,
            allow_files: false,
            allow_unity_project: false,
            download: DownloadPermission::Off,
            allow_unity_import: false,
            include_adult: false,
        };
        save(&mut connection, dir.path(), true, &all_off).unwrap();
        for (route, body) in [
            (Route::Search, r#"{"query":"パーカー"}"#),
            (Route::Avatars, ""),
            (Route::AvatarAssets, r#"{"avatar":"x"}"#),
            (Route::ProductFiles, r#"{"boothId":"4242"}"#),
            (Route::UnityProject, r#"{"project":"Plum"}"#),
            (
                Route::DownloadFile,
                r#"{"boothId":"4242","filename":"missing.zip"}"#,
            ),
            (
                Route::ImportToUnity,
                r#"{"boothId":"4242","filename":"pack.unitypackage"}"#,
            ),
        ] {
            let (status, libmanor) =
                json_of(handle_for_product(&connection, route, body, "LibManor").unwrap());
            assert_eq!(status, 403);
            let msg = libmanor["error"].as_str().unwrap();
            assert!(
                msg.contains("LibManor") && !msg.contains("VRCLibMan"),
                "{msg}"
            );

            let (status, legacy) =
                json_of(handle_for_product(&connection, route, body, "VRCLibMan").unwrap());
            assert_eq!(status, 403);
            let msg = legacy["error"].as_str().unwrap();
            assert!(
                msg.contains("VRCLibMan") && !msg.contains("LibManor"),
                "{msg}"
            );
        }

        let dl_on = McpPermissions {
            download: DownloadPermission::Ask,
            include_adult: true,
            ..McpPermissions::default()
        };
        save(&mut connection, dir.path(), true, &dl_on).unwrap();
        connection
            .execute(
                "INSERT INTO product_files (booth_id, filename) VALUES ('5353', 'adult.zip')",
                [],
            )
            .unwrap();
        let (status, adult_err) = json_of(
            handle_for_product(
                &connection,
                Route::DownloadFile,
                r#"{"boothId":"5353","filename":"adult.zip"}"#,
                "LibManor",
            )
            .unwrap(),
        );
        assert_eq!(status, 403);
        let msg = adult_err["error"].as_str().unwrap();
        assert!(
            msg.contains("LibManor") && !msg.contains("VRCLibMan"),
            "{msg}"
        );

        let project = crate::unity_projects::UnityProject {
            id: "0".repeat(16),
            name: "Plum".into(),
            path: "D:\\SecretProjects\\Plum".into(),
            state: "ok",
            version: "2022.3.22f1".into(),
            kind: "avatar",
            packages: vec![],
            source: "alcom",
            hidden: false,
            running: "closed",
            editor_available: true,
            avatars: vec![],
            modified: None,
            thumbnail_path: None,
            thumbnail_version: None,
            thumbnail_source: None,
            installed_count: None,
            bridge_installed: false,
            bridge_needs_repair: false,
        };
        for contents in [
            ProjectContents {
                scanned_at: None,
                complete: false,
                stale: false,
                products: vec![],
            },
            ProjectContents {
                scanned_at: Some(1),
                complete: true,
                stale: true,
                products: vec![],
            },
        ] {
            let libmanor =
                unity_project_reply_for_product(&connection, &project, &contents, &[], "LibManor")
                    .unwrap();
            let note = libmanor["note"].as_str().unwrap();
            assert!(
                note.contains("LibManor") && !note.contains("VRCLibMan"),
                "{note}"
            );

            let legacy =
                unity_project_reply_for_product(&connection, &project, &contents, &[], "VRCLibMan")
                    .unwrap();
            let note = legacy["note"].as_str().unwrap();
            assert!(
                note.contains("VRCLibMan") && !note.contains("LibManor"),
                "{note}"
            );
        }
    }
}
