//! 拡張のサイドパネルに出すライブラリ。アバターの並び、アバターごと・ジャンルごとの商品、
//! 保存済みのサムネイル、見ている商品の購入の記録を返す。読むだけで、何も書かない。
//! 「アプリで開く」は、登録済みの商品 1 件の画面をアプリに開かせる。本人が押したときだけ届く。
//! 返すのは ID・商品名・ショップ・印・注文番号・日時だけ。パス・説明・URL・金額は返さない。
//! 並べ方と分け方はアプリの画面と同じ `view` の規則を使い、拡張に複製しない。
use crate::{db, purchases, view};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Route {
    Avatars,
    Items,
    Thumb,
    Product,
    Open,
    OpenFile,
}

impl Route {
    pub(crate) fn reads_body(self) -> bool {
        !matches!(self, Route::Avatars)
    }
}

pub(crate) fn route(method: &str, path: &str) -> Option<Route> {
    // 拡張は Origin を付けるために読み取りも POST で送る。
    if !method.eq_ignore_ascii_case("POST") {
        return None;
    }
    match path {
        "/library/avatars" => Some(Route::Avatars),
        "/library/items" => Some(Route::Items),
        "/library/thumb" => Some(Route::Thumb),
        "/library/product" => Some(Route::Product),
        "/library/open" => Some(Route::Open),
        "/library/open-file" => Some(Route::OpenFile),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Reply {
    Json {
        status: u16,
        body: String,
    },
    Image {
        content_type: &'static str,
        bytes: Vec<u8>,
    },
    /// アプリのメイン画面をこの場所（`#/assets/item/<ID>` など）へ移して、窓を前に出す。
    Open {
        route: String,
    },
    /// 登録済みの手元ファイルの保存先フォルダを開く（ファイル自体は起動しない）。
    RevealFile {
        path: String,
    },
    /// 登録済みの手元ファイルを、アプリ本体の「Unityで開く」ダイアログへ渡す。
    UnityOpenFile {
        path: String,
        booth_id: String,
    },
}

impl Reply {
    fn ok(body: Value) -> Self {
        Reply::Json {
            status: 200,
            body: body.to_string(),
        }
    }

    fn error(status: u16, message: &str) -> Self {
        Reply::Json {
            status,
            body: json!({ "error": message }).to_string(),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ItemsBody {
    /// アバターの ID。無いときは `kind` の一覧。
    #[serde(default)]
    avatar: Option<String>,
    /// `asset`（アセットすべて）か `world`。
    #[serde(default)]
    kind: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdBody {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenFileBody {
    booth_id: String,
    file_id: String,
    action: String,
}

fn valid_id(id: &str) -> bool {
    (4..=12).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// サムネイル以外。DB を読む。
pub(crate) fn handle(connection: &Connection, route: Route, body: &str) -> Result<Reply, String> {
    match route {
        Route::Avatars => {
            let snapshot = db::load_snapshot(connection)?;
            let panel = view::panel_library(&snapshot);
            let count =
                |kind: &str| db::product_ids_by_genre(connection, kind, None).map(|ids| ids.len());
            Ok(Reply::ok(json!({
                "avatars": panel.avatars,
                "compatibleAssetIds": panel.compatible_asset_ids,
                "assetCount": count("asset")?,
                "worldCount": count("world")?,
            })))
        }
        Route::Items => {
            let Ok(body) = serde_json::from_str::<ItemsBody>(body) else {
                return Ok(Reply::error(400, "一覧の指定を読めません"));
            };
            let snapshot = db::load_snapshot(connection)?;
            let sections = match (body.avatar.as_deref(), body.kind.as_deref()) {
                (Some(avatar), None) if avatar.len() <= 200 => {
                    let Some(sections) = view::panel_avatar_sections(&snapshot, avatar) else {
                        return Ok(Reply::error(404, "アバターが見つかりません"));
                    };
                    sections
                }
                (None, Some(kind)) => {
                    let Some(genres) = crate::genre::kind_genres(kind) else {
                        return Ok(Reply::error(400, "一覧の指定を読めません"));
                    };
                    let ids = db::product_ids_by_genre(connection, kind, None)?;
                    view::panel_kind_sections(&snapshot, genres, &ids)
                }
                _ => return Ok(Reply::error(400, "一覧の指定を読めません")),
            };
            Ok(Reply::ok(json!({ "sections": sections })))
        }
        Route::Product => {
            let Some(id) = serde_json::from_str::<IdBody>(body)
                .ok()
                .map(|body| body.id)
                .filter(|id| valid_id(id))
            else {
                return Ok(Reply::error(400, "商品IDを読めません"));
            };
            product(connection, &id).map(Reply::ok)
        }
        Route::Open => {
            let Some(id) = serde_json::from_str::<IdBody>(body)
                .ok()
                .map(|body| body.id)
                .filter(|id| valid_id(id))
            else {
                return Ok(Reply::error(400, "商品IDを読めません"));
            };
            Ok(match app_route(connection, &id)? {
                Some(route) => Reply::Open { route },
                None => Reply::error(
                    404,
                    &crate::display_text(
                        "この商品はアプリに未登録か除外中のため開けません。「VRCLibMan に登録」から送ってください",
                    ),
                ),
            })
        }
        Route::OpenFile => open_file(connection, body),
        Route::Thumb => Ok(Reply::error(404, "サムネイルがありません")),
    }
}

/// アプリの中でその商品を開く先。登録済みで除外していない商品が対象。
/// アセットとワールドは一覧の中のその商品、アバター本体はアバターの画面、
/// まだ分類されていない商品やアバター未紐付けの本体はインポート画面の商品管理（分類編集）を開く。
pub(crate) fn app_route(connection: &Connection, id: &str) -> Result<Option<String>, String> {
    let failed = |_| "商品を読めません".to_string();
    let Some(category): Option<Option<String>> = connection
        .query_row(
            "SELECT category FROM products p WHERE booth_id = ?1
             AND NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id = p.booth_id)",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(failed)?
    else {
        return Ok(None);
    };
    let Some(category) = category.filter(|category| !category.is_empty()) else {
        return Ok(Some(format!("#/import/item/{id}")));
    };
    Ok(match category.as_str() {
        "avatar" => {
            let mut statement = connection
                .prepare("SELECT avatar_id FROM product_avatars WHERE product_id = ?1 LIMIT 2")
                .map_err(failed)?;
            let avatars = statement
                .query_map([id], |row| row.get::<_, String>(0))
                .map_err(failed)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(failed)?;
            match avatars.as_slice() {
                [avatar] => Some(format!("#/avatar/{}", encode_component(avatar))),
                _ => Some(format!("#/import/item/{id}")),
            }
        }
        "world" => Some(format!("#/worlds/item/{id}")),
        _ => Some(format!("#/assets/item/{id}")),
    })
}

/// JavaScript の `encodeURIComponent` と同じ文字を残す。画面は `decodeURIComponent` で読む。
fn encode_component(text: &str) -> String {
    let mut encoded = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// 見ている 1 商品の購入の記録と、購入した対応版。金額は返さない。
fn product(connection: &Connection, id: &str) -> Result<Value, String> {
    let failed = |_| "購入の記録を読めません".to_string();
    let mut statement = connection
        .prepare(
            "SELECT o.order_id, o.ordered_at, COALESCE(o.gift_override, o.gift_detected)
             FROM purchase_orders o
             WHERE EXISTS(SELECT 1 FROM purchase_items i WHERE i.order_id = o.order_id AND i.booth_id = ?1)
             ORDER BY o.ordered_at IS NULL, o.ordered_at DESC, o.order_id DESC",
        )
        .map_err(failed)?;
    let orders = statement
        .query_map([id], |row| {
            Ok(json!({
                "orderId": row.get::<_, String>(0)?,
                "orderedAt": row.get::<_, Option<String>>(1)?,
                "gift": row.get::<_, Option<i64>>(2)?.unwrap_or(0) != 0,
            }))
        })
        .map_err(failed)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(failed)?;
    let order_count = orders.len();
    let local_files = local_files_for_product(connection, id)?;
    let download_files = download_files_for_product(connection, id)?;
    Ok(json!({
        "boothId": id,
        "historyRead": purchases::history_read(connection)?,
        "orderCount": order_count,
        "orders": orders.into_iter().take(3).collect::<Vec<_>>(),
        "appLink": app_route(connection, id)?.is_some(),
        "edition": edition(connection, id)?,
        "localFiles": local_files,
        "downloadFiles": download_files,
    }))
}

fn is_unity_openable(filename: &str) -> bool {
    let trimmed = filename.trim();
    let Some(ext) = std::path::Path::new(trimmed)
        .extension()
        .and_then(|v| v.to_str())
    else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "unitypackage"
            | "zip"
            | "7z"
            | "rar"
            | "mp3"
            | "wav"
            | "ogg"
            | "aif"
            | "aiff"
            | "png"
            | "jpg"
            | "jpeg"
            | "psd"
            | "tga"
            | "fbx"
            | "blend"
            | "obj"
            | "exr"
            | "hdr"
            | "mp4"
    )
}

/// 登録済みの手元ファイル一覧。ローカルパスは一切返さず、安全な行 ID・ファイル名・サイズ・
/// Unity で開けるかだけを返す。
fn local_files_for_product(connection: &Connection, id: &str) -> Result<Vec<Value>, String> {
    let failed = |_| "ローカルファイルを読めません".to_string();
    let excluded: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM product_exclusions WHERE booth_id = ?1)",
            [id],
            |row| row.get(0),
        )
        .map_err(failed)?;
    if excluded {
        return Ok(Vec::new());
    }
    let mut seen_paths = std::collections::HashSet::<String>::new();
    let mut result = Vec::new();

    let mut pf_stmt = connection
        .prepare(
            "SELECT rowid, variation, filename, size_bytes, local_path
             FROM product_files
             WHERE booth_id = ?1 AND local_path IS NOT NULL AND local_path != ''
             ORDER BY variation, filename
             LIMIT 100",
        )
        .map_err(failed)?;
    let pf_rows = pf_stmt
        .query_map([id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(failed)?;
    for row in pf_rows {
        let (rowid, variation, filename, size, path) = row.map_err(failed)?;
        let key_path = path.to_ascii_lowercase();
        if !seen_paths.insert(key_path) {
            continue;
        }
        let exists =
            std::fs::symlink_metadata(&path).is_ok_and(|meta| !meta.file_type().is_symlink());
        result.push(json!({
            "fileId": format!("pf:{rowid}"),
            "filename": filename,
            "variation": variation,
            "size": size,
            "exists": exists,
            "canUnityOpen": exists && is_unity_openable(&filename),
        }));
    }

    let mut lf_stmt = connection
        .prepare(
            "SELECT rowid, filename, size, is_dir, path
             FROM local_files
             WHERE linked_product_id = ?1
             ORDER BY is_dir DESC, filename
             LIMIT 100",
        )
        .map_err(failed)?;
    let lf_rows = lf_stmt
        .query_map([id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)? != 0,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(failed)?;
    for row in lf_rows {
        if result.len() >= 100 {
            break;
        }
        let (rowid, filename, size, is_dir, path) = row.map_err(failed)?;
        let key_path = path.to_ascii_lowercase();
        if !seen_paths.insert(key_path) {
            continue;
        }
        let exists =
            std::fs::symlink_metadata(&path).is_ok_and(|meta| !meta.file_type().is_symlink());
        result.push(json!({
            "fileId": format!("lf:{rowid}"),
            "filename": filename,
            "variation": "",
            "size": if is_dir { Value::Null } else { json!(size) },
            "isDir": is_dir,
            "exists": exists,
            "canUnityOpen": exists && !is_dir && is_unity_openable(&filename),
        }));
    }
    Ok(result)
}

fn has_explicit_ext(filename: &str) -> bool {
    if crate::library_files::filename_is_number(filename) {
        return false;
    }
    std::path::Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            !ext.is_empty()
                && ext.len() <= 10
                && ext.bytes().all(|b| b.is_ascii_alphanumeric())
                && ext.bytes().any(|b| b.is_ascii_alphabetic())
        })
}

/// 記録済みの配布ファイル一覧（サイドパネルからの明示 1 件取得・再取得用）。
/// ローカルパスは一切返さず、実体有無・拡張側の配布 ID 解決結果・形式可否だけを返す。
fn download_files_for_product(connection: &Connection, id: &str) -> Result<Vec<Value>, String> {
    let failed = |_| "配布ファイルを読めません".to_string();
    let excluded: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM product_exclusions WHERE booth_id = ?1)",
            [id],
            |row| row.get(0),
        )
        .map_err(failed)?;
    if excluded {
        return Ok(Vec::new());
    }
    let mut stmt = connection
        .prepare(
            "SELECT rowid, variation, filename, size_bytes, downloaded, local_path
             FROM product_files
             WHERE booth_id = ?1
             ORDER BY variation, filename
             LIMIT 100",
        )
        .map_err(failed)?;
    let rows = stmt
        .query_map([id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, i64>(4)? != 0,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(failed)?;
    let mut out = Vec::new();
    for row in rows {
        let (rowid, variation, filename, size, downloaded, local_path) = row.map_err(failed)?;
        let saved = downloaded || local_path.as_deref().is_some_and(|p| !p.trim().is_empty());
        let exists = local_path.as_deref().is_some_and(|p| {
            !p.trim().is_empty()
                && std::fs::symlink_metadata(p).is_ok_and(|meta| !meta.file_type().is_symlink())
        });
        let placeholder_name = crate::library_files::filename_is_number(&filename);
        let supported =
            !has_explicit_ext(&filename) || crate::library_files::is_packaged_asset(&filename);
        let resolution = db::resolve_extension_download_id(connection, id, &variation, &filename)?;
        let (downloadable_id, ambiguous) = match resolution {
            db::ExtensionDownloadId::Resolved(dl_id) => (Some(dl_id), false),
            db::ExtensionDownloadId::Ambiguous => (None, true),
            db::ExtensionDownloadId::Missing => (None, false),
        };
        out.push(json!({
            "fileId": if exists { Some(format!("pf:{rowid}")) } else { None::<String> },
            "variation": variation,
            "filename": filename,
            "size": size,
            "downloadableId": downloadable_id,
            "ambiguous": ambiguous,
            "saved": saved,
            "exists": exists,
            "supported": supported,
            "placeholderName": placeholder_name,
            "canUnityOpen": exists && is_unity_openable(&filename),
        }));
    }
    Ok(out)
}

fn open_file(connection: &Connection, body: &str) -> Result<Reply, String> {
    let Ok(req) = serde_json::from_str::<OpenFileBody>(body) else {
        return Ok(Reply::error(400, "ファイルの指定を読めません"));
    };
    if !valid_id(&req.booth_id) {
        return Ok(Reply::error(400, "商品IDを読めません"));
    }
    if !matches!(req.action.as_str(), "reveal" | "unity") {
        return Ok(Reply::error(400, "操作の指定が不正です"));
    }
    let failed = |_| "ローカルファイルを読めません".to_string();
    let excluded: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM product_exclusions WHERE booth_id = ?1)",
            [&req.booth_id],
            |row| row.get(0),
        )
        .map_err(failed)?;
    if excluded {
        return Ok(Reply::error(404, "この商品は除外されています"));
    }
    let resolved: Option<(String, String, bool)> = if let Some(raw) =
        req.file_id.strip_prefix("pf:")
    {
        let Ok(rowid) = raw.parse::<i64>() else {
            return Ok(Reply::error(400, "ファイルの指定が不正です"));
        };
        connection
            .query_row(
                "SELECT local_path, filename FROM product_files
                 WHERE rowid = ?1 AND booth_id = ?2 AND local_path IS NOT NULL AND local_path != ''",
                params![rowid, &req.booth_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, false)),
            )
            .optional()
            .map_err(failed)?
    } else if let Some(raw) = req.file_id.strip_prefix("lf:") {
        let Ok(rowid) = raw.parse::<i64>() else {
            return Ok(Reply::error(400, "ファイルの指定が不正です"));
        };
        connection
            .query_row(
                "SELECT path, filename, is_dir FROM local_files
                 WHERE rowid = ?1 AND linked_product_id = ?2",
                params![rowid, &req.booth_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)? != 0,
                    ))
                },
            )
            .optional()
            .map_err(failed)?
    } else {
        return Ok(Reply::error(400, "ファイルの指定が不正です"));
    };

    let Some((path, filename, is_dir)) = resolved else {
        return Ok(Reply::error(404, "登録済みのファイルが見つかりません"));
    };
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Ok(Reply::error(
            404,
            "ファイルが見つかりません。フォルダを再スキャンしてください",
        ));
    };
    if meta.file_type().is_symlink() {
        return Ok(Reply::error(403, "シンボリックリンクは開けません"));
    }
    if req.action == "unity" {
        if is_dir || !is_unity_openable(&filename) {
            return Ok(Reply::error(
                400,
                "このファイルは「Unityで開く」に対応していません",
            ));
        }
        return Ok(Reply::UnityOpenFile {
            path,
            booth_id: req.booth_id,
        });
    }
    Ok(Reply::RevealFile { path })
}

/// 購入した対応版。対応先のアバターがある、登録済みのアバター本体以外の商品だけに返す。
fn edition(connection: &Connection, id: &str) -> Result<Value, String> {
    let failed = |_| "購入した対応版を読めません".to_string();
    let category: Option<Option<String>> = connection
        .query_row(
            "SELECT category FROM products p WHERE booth_id = ?1
             AND NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id = p.booth_id)",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(failed)?;
    let linked: bool = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM product_avatars WHERE product_id = ?1)",
            [id],
            |row| row.get(0),
        )
        .map_err(failed)?;
    let Some(category) = category else {
        return Ok(Value::Null);
    };
    if !linked || matches!(category.as_deref(), Some("avatar" | "world")) {
        return Ok(Value::Null);
    }
    let choice = crate::purchased_editions::Catalog::load(connection)?.scope(id);
    let mut names = Vec::new();
    for avatar in &choice.avatar_ids {
        let name: Option<String> = connection
            .query_row(
                "SELECT display_name FROM avatars WHERE id = ?1",
                params![avatar],
                |row| row.get(0),
            )
            .optional()
            .map_err(failed)?;
        names.extend(name);
    }
    Ok(json!({ "mode": choice.mode, "avatars": names }))
}

const THUMB_TYPES: &[(&str, &str)] = &[
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("png", "image/png"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
];
/// 保存するサムネイルの上限（`thumb.rs`）と同じ。
const THUMB_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// 保存済みのサムネイル。名前は商品 ID（数字だけ）から組み立て、受け取ったパスは使わない。
/// リンクはたどらない。DB は読まない。
pub(crate) fn thumbnail(thumbs: &Path, body: &str) -> Reply {
    let Some(id) = parse_id(body) else {
        return Reply::error(400, "商品IDを読めません");
    };
    read_saved_thumbnail(thumbs, &id).unwrap_or_else(|| Reply::error(404, "サムネイルがありません"))
}

fn parse_id(body: &str) -> Option<String> {
    serde_json::from_str::<IdBody>(body)
        .ok()
        .map(|body| body.id)
        .filter(|id| valid_id(id))
}

fn content_type_for_extension(extension: &str) -> &'static str {
    THUMB_TYPES
        .iter()
        .find(|(ext, _)| *ext == extension)
        .map(|(_, content_type)| *content_type)
        .unwrap_or("image/jpeg")
}

fn read_saved_thumbnail(thumbs: &Path, id: &str) -> Option<Reply> {
    for (extension, content_type) in THUMB_TYPES {
        let path = thumbs.join(format!("{id}.{extension}"));
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > THUMB_MAX_BYTES {
            continue;
        }
        if let Ok(bytes) = std::fs::read(&path) {
            return Some(Reply::Image {
                content_type,
                bytes,
            });
        }
    }
    None
}

/// 保存済みのサムネイルを返し、手元に無いときは登録済みの `thumbnail_url` から取得して保存する。
/// DB ロックは URL の読み取りと保存パスの記録の間だけ持ち、外部通信中は持たない。
pub(crate) fn thumbnail_with_fetch<F>(
    db: &std::sync::Mutex<Connection>,
    thumbs: &Path,
    body: &str,
    fetch: F,
) -> Reply
where
    F: FnOnce(&str) -> Result<(Vec<u8>, &'static str), String>,
{
    let Some(id) = parse_id(body) else {
        return Reply::error(400, "商品IDを読めません");
    };
    // 拡張が以前の ID を保持していても、現在の表示設定をキャッシュより先に調べる。
    let url = {
        let Ok(connection) = db.lock() else {
            return Reply::error(500, "データベースをロックできません");
        };
        match db::product_preview_source(&connection, &id) {
            Ok(Some(source)) => source.thumbnail_url,
            Ok(None) => return Reply::error(404, "サムネイルがありません"),
            Err(error) => return Reply::error(500, &error),
        }
    };
    if let Some(reply) = read_saved_thumbnail(thumbs, &id) {
        return reply;
    }
    let Some(url) = url.filter(|url| crate::thumb::is_allowed_url(url)) else {
        return Reply::error(404, "サムネイルがありません");
    };
    let (bytes, extension) = match fetch(&url) {
        Ok(fetched) => fetched,
        Err(err) => {
            if err.contains("(404") || err.contains("(403") || err.contains("(410") {
                return Reply::error(404, "サムネイルがありません");
            }
            return Reply::error(502, "サムネイルを取得できませんでした");
        }
    };
    if bytes.is_empty() || bytes.len() as u64 > THUMB_MAX_BYTES {
        return Reply::error(502, "サムネイルを取得できませんでした");
    }
    if let Ok(path) = crate::thumb::save_bytes(thumbs, &id, &bytes, extension)
        && let Ok(connection) = db.lock()
    {
        let _ = db::set_thumbnail_path(&connection, &id, &path);
    }
    Reply::Image {
        content_type: content_type_for_extension(extension),
        bytes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open() -> (tempfile::TempDir, Connection) {
        let dir = tempfile::tempdir().unwrap();
        let connection = db::open(&dir.path().join("test.sqlite")).unwrap();
        connection
            .execute_batch(
                "DELETE FROM product_avatars; DELETE FROM products; DELETE FROM avatars;
                 INSERT INTO avatars(id,display_name,base_body,owned) VALUES ('a','見本A',NULL,1),('b','見本B',NULL,0);
                 INSERT INTO products(booth_id,title,shop,category,genre,imported_at,updated_at) VALUES
                   ('1000','見本A本体','店','avatar',NULL,'',''),
                   ('2000','見本の衣装','店','outfit','outfit','',''),
                   ('3000','見本の家具','店','world','furniture_props','',''),
                   ('4000','除外した衣装','店','outfit','outfit','','');
                 INSERT INTO product_avatars VALUES ('1000','a','manual'),('2000','a','manual');
                 INSERT INTO product_exclusions(booth_id,excluded_at) VALUES ('4000','');",
            )
            .unwrap();
        (dir, connection)
    }

    fn json_of(reply: Reply) -> (u16, Value) {
        match reply {
            Reply::Json { status, body } => (status, serde_json::from_str(&body).unwrap()),
            Reply::Image { .. }
            | Reply::Open { .. }
            | Reply::RevealFile { .. }
            | Reply::UnityOpenFile { .. } => panic!("expected JSON"),
        }
    }

    #[test]
    fn routes_are_post_only_and_only_the_avatar_list_has_no_body() {
        assert_eq!(route("POST", "/library/avatars"), Some(Route::Avatars));
        assert_eq!(route("post", "/library/items"), Some(Route::Items));
        assert_eq!(route("POST", "/library/thumb"), Some(Route::Thumb));
        assert_eq!(route("POST", "/library/product"), Some(Route::Product));
        assert_eq!(route("POST", "/library/open"), Some(Route::Open));
        assert_eq!(route("POST", "/library/open-file"), Some(Route::OpenFile));
        assert_eq!(route("GET", "/library/avatars"), None);
        assert_eq!(route("POST", "/library"), None);
        assert!(!Route::Avatars.reads_body() && Route::Items.reads_body());
    }

    #[test]
    fn avatars_and_items_come_from_the_app_views_without_paths_or_excluded_products() {
        let (_dir, connection) = open();
        let (status, avatars) = json_of(handle(&connection, Route::Avatars, "").unwrap());
        assert_eq!(status, 200);
        assert_eq!(avatars["avatars"].as_array().unwrap().len(), 1);
        assert_eq!(avatars["avatars"][0]["displayName"], "見本A");
        assert_eq!(avatars["avatars"][0]["owned"], true);
        assert_eq!(avatars["compatibleAssetIds"], json!(["2000"]));
        assert_eq!(avatars["assetCount"], 1);
        assert_eq!(avatars["worldCount"], 1);

        let (_, world) = json_of(handle(&connection, Route::Items, r#"{"kind":"world"}"#).unwrap());
        assert_eq!(world["sections"][0]["key"], "furniture_props");
        assert_eq!(world["sections"][0]["items"][0]["boothId"], "3000");
        let (_, assets) =
            json_of(handle(&connection, Route::Items, r#"{"kind":"asset"}"#).unwrap());
        let text = assets.to_string();
        assert!(text.contains("見本の衣装") && !text.contains("除外した衣装"));
        let item = &assets["sections"][0]["items"][0];
        let mut keys: Vec<&str> = item
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "boothId",
                "hasThumbnail",
                "isAdult",
                "shop",
                "title",
                "unpublished",
                "viaBaseBody"
            ]
        );

        for body in [
            "{}",
            r#"{"kind":"avatar"}"#,
            r#"{"avatar":"a","kind":"asset"}"#,
            r#"{"path":"/"}"#,
            "x",
        ] {
            assert_eq!(
                json_of(handle(&connection, Route::Items, body).unwrap()).0,
                400,
                "{body}"
            );
        }
        assert_eq!(
            json_of(handle(&connection, Route::Items, r#"{"avatar":"nobody"}"#).unwrap()).0,
            404
        );
    }

    #[test]
    fn a_product_reports_its_orders_without_prices_and_its_purchased_edition() {
        let (_dir, connection) = open();
        let (_, before) = json_of(handle(&connection, Route::Product, r#"{"id":"2000"}"#).unwrap());
        assert_eq!(before["historyRead"], false);
        assert_eq!(before["orderCount"], 0);
        connection
            .execute_batch(
                "INSERT INTO purchase_orders(order_id,ordered_at,total_yen,gift_detected,gift_override,source,recorded_at,updated_at) VALUES
                   ('11111111','2026-01-05T10:00:00+09:00',1500,0,NULL,'browser','',''),
                   ('22222222','2026-03-14T21:30:00+09:00',3000,0,1,'browser','',''),
                   ('33333333',NULL,NULL,0,NULL,'browser','','');
                 INSERT INTO purchase_items(order_id,position,booth_id,name,price_yen) VALUES
                   ('11111111',0,'2000','見本の衣装',1500),('22222222',0,'2000','見本の衣装',3000),('33333333',0,'9999','別の商品',100);",
            )
            .unwrap();
        let (status, detail) =
            json_of(handle(&connection, Route::Product, r#"{"id":"2000"}"#).unwrap());
        assert_eq!(status, 200);
        assert_eq!(detail["historyRead"], true);
        assert_eq!(detail["orderCount"], 2);
        assert_eq!(detail["orders"][0]["orderId"], "22222222");
        assert_eq!(detail["orders"][0]["gift"], true);
        assert_eq!(detail["orders"][1]["gift"], false);
        assert_eq!(detail["edition"]["avatars"][0], "見本A");
        let text = detail.to_string();
        assert!(
            !text.contains("1500") && !text.contains("3000") && !text.contains("yen"),
            "no price leaves the app"
        );
        // 本体・未登録・除外した商品には対応版を返さない。
        for id in ["1000", "9999", "4000"] {
            assert!(
                json_of(
                    handle(&connection, Route::Product, &format!(r#"{{"id":"{id}"}}"#)).unwrap()
                )
                .1["edition"]
                    .is_null(),
                "{id}"
            );
        }
        for body in [
            r#"{"id":"12"}"#,
            r#"{"id":"../1000"}"#,
            r#"{"id":"1000","x":1}"#,
            "",
        ] {
            assert_eq!(
                json_of(handle(&connection, Route::Product, body).unwrap()).0,
                400,
                "{body}"
            );
        }
    }

    #[test]
    fn open_in_app_goes_to_the_same_places_as_the_purchase_history_links() {
        let (_dir, connection) = open();
        connection
            .execute_batch(
                "INSERT INTO products(booth_id,title,shop,category,imported_at,updated_at) VALUES ('5000','未分類','店',NULL,'',''),('6000','本体2','店','avatar','','');
                 INSERT INTO avatars(id,display_name,owned) VALUES ('owned 6000/あ','仮',1);
                 INSERT INTO product_avatars VALUES ('6000','owned 6000/あ','manual');",
            )
            .unwrap();
        let open =
            |id: &str| handle(&connection, Route::Open, &format!(r#"{{"id":"{id}"}}"#)).unwrap();
        assert_eq!(
            open("2000"),
            Reply::Open {
                route: "#/assets/item/2000".into()
            }
        );
        assert_eq!(
            open("3000"),
            Reply::Open {
                route: "#/worlds/item/3000".into()
            }
        );
        assert_eq!(
            open("1000"),
            Reply::Open {
                route: "#/avatar/a".into()
            }
        );
        assert_eq!(
            open("6000"),
            Reply::Open {
                route: "#/avatar/owned%206000%2F%E3%81%82".into()
            }
        );
        // 未分類の登録済み商品はインポートの商品管理（分類編集）へ案内し、未登録・除外は開かない。
        assert_eq!(
            open("5000"),
            Reply::Open {
                route: "#/import/item/5000".into()
            }
        );
        for id in ["9999", "4000"] {
            assert_eq!(json_of(open(id)).0, 404, "{id}");
        }
        for body in [
            r#"{"id":"12"}"#,
            r##"{"id":"#/settings"}"##,
            r#"{"route":"/settings"}"#,
            "",
        ] {
            assert_eq!(
                json_of(handle(&connection, Route::Open, body).unwrap()).0,
                400,
                "{body}"
            );
        }
        let (_, detail) = json_of(handle(&connection, Route::Product, r#"{"id":"2000"}"#).unwrap());
        assert_eq!(detail["appLink"], true);
        let (_, uncategorized) =
            json_of(handle(&connection, Route::Product, r#"{"id":"5000"}"#).unwrap());
        assert_eq!(uncategorized["appLink"], true);
        let (_, excluded) =
            json_of(handle(&connection, Route::Product, r#"{"id":"4000"}"#).unwrap());
        assert_eq!(excluded["appLink"], false);
    }

    #[test]
    fn a_thumbnail_is_read_by_product_id_only_and_never_through_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let thumbs = dir.path().join("thumbs");
        std::fs::create_dir_all(&thumbs).unwrap();
        std::fs::write(thumbs.join("123456.png"), b"png-bytes").unwrap();
        std::fs::write(dir.path().join("secret.jpg"), b"secret").unwrap();
        assert_eq!(
            thumbnail(&thumbs, r#"{"id":"123456"}"#),
            Reply::Image {
                content_type: "image/png",
                bytes: b"png-bytes".to_vec()
            }
        );
        assert_eq!(json_of(thumbnail(&thumbs, r#"{"id":"654321"}"#)).0, 404);
        for body in [
            r#"{"id":"../secret"}"#,
            r#"{"id":"123456.png"}"#,
            r#"{"id":""}"#,
            r#"{"path":"x"}"#,
            "nope",
        ] {
            assert_eq!(json_of(thumbnail(&thumbs, body)).0, 400, "{body}");
        }
        std::fs::write(thumbs.join("222222.jpg"), b"").unwrap();
        assert_eq!(
            json_of(thumbnail(&thumbs, r#"{"id":"222222"}"#)).0,
            404,
            "an empty file is not an image"
        );
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path().join("secret.jpg"), thumbs.join("333333.jpg"))
                .unwrap();
            assert_eq!(json_of(thumbnail(&thumbs, r#"{"id":"333333"}"#)).0, 404);
        }
    }

    #[test]
    fn adult_images_setting_guards_cached_and_uncached_extension_thumbnails() {
        let (dir, connection) = open();
        connection
            .execute("UPDATE products SET is_adult=1 WHERE booth_id='2000'", [])
            .unwrap();
        let db = std::sync::Mutex::new(connection);
        let thumbs = dir.path().join("thumbs");
        let request = || {
            thumbnail_with_fetch(&db, &thumbs, r#"{"id":"2000"}"#, |_| {
                panic!("unexpected fetch")
            })
        };
        assert_eq!(json_of(request()).0, 404);
        crate::thumb::save_bytes(&thumbs, "2000", b"test-image", "png").unwrap();
        for enabled in [false, true, false] {
            db::set_setting(
                &db.lock().unwrap(),
                "show_adult_images",
                if enabled { "1" } else { "0" },
            )
            .unwrap();
            assert_eq!(matches!(request(), Reply::Image { .. }), enabled);
        }
    }

    #[test]
    fn uncached_thumbnail_is_fetched_saved_and_reused_without_fetching_excluded_or_invalid_urls() {
        let (dir, connection) = open();
        connection
            .execute_batch(
                "UPDATE products SET thumbnail_url = 'https://booth.pximg.net/61a3b2d7/i/2000/outfit.jpg' WHERE booth_id = '2000';
                 UPDATE products SET thumbnail_url = 'https://booth.pximg.net/61a3b2d7/i/4000/excluded.jpg' WHERE booth_id = '4000';
                 INSERT INTO products(booth_id,title,shop,category,thumbnail_url,imported_at,updated_at) VALUES
                   ('7000','外部URL','店','outfit','https://example.com/bad.jpg','',''),
                   ('8000','消えた画像','店','outfit','https://booth.pximg.net/61a3b2d7/i/8000/gone.jpg','',''),
                   ('9000','通信エラー','店','outfit','https://booth.pximg.net/61a3b2d7/i/9000/flaky.jpg','','');",
            )
            .unwrap();
        let db = std::sync::Mutex::new(connection);
        let thumbs = dir.path().join("thumbs");
        let calls = std::cell::Cell::new(0);

        let first = thumbnail_with_fetch(&db, &thumbs, r#"{"id":"2000"}"#, |url| {
            calls.set(calls.get() + 1);
            assert_eq!(url, "https://booth.pximg.net/61a3b2d7/i/2000/outfit.jpg");
            Ok((b"png-image".to_vec(), "png"))
        });
        assert_eq!(
            first,
            Reply::Image {
                content_type: "image/png",
                bytes: b"png-image".to_vec()
            }
        );
        assert_eq!(calls.get(), 1);
        let saved_path = thumbs.join("2000.png");
        assert!(saved_path.is_file());
        let recorded: Option<String> = db
            .lock()
            .unwrap()
            .query_row(
                "SELECT thumbnail_path FROM products WHERE booth_id = '2000'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            recorded.as_deref(),
            Some(saved_path.to_string_lossy().as_ref())
        );

        let second = thumbnail_with_fetch(&db, &thumbs, r#"{"id":"2000"}"#, |_| {
            panic!("cached thumbnail should be read from disk without fetching")
        });
        assert_eq!(second, first);

        // 除外済み・未登録・許可外 URL は外部へ取得に行かず 404 を返す。
        for id in ["4000", "9999", "7000"] {
            let reply = thumbnail_with_fetch(&db, &thumbs, &format!(r#"{{"id":"{id}"}}"#), |_| {
                panic!("must not fetch for {id}")
            });
            assert_eq!(json_of(reply).0, 404, "{id}");
        }

        let gone = thumbnail_with_fetch(&db, &thumbs, r#"{"id":"8000"}"#, |_| {
            Err("サムネイルの取得に失敗しました (404 Not Found)".into())
        });
        assert_eq!(json_of(gone).0, 404);

        let transient = thumbnail_with_fetch(&db, &thumbs, r#"{"id":"9000"}"#, |_| {
            Err("サムネイルを取得できません: timeout".into())
        });
        assert_eq!(json_of(transient).0, 502);
    }

    #[test]
    fn product_lists_local_files_without_paths_and_open_file_validates() {
        let (dir, connection) = open();
        let pkg = dir.path().join("outfit.unitypackage");
        let txt = dir.path().join("readme.txt");
        std::fs::write(&pkg, b"pkg").unwrap();
        std::fs::write(&txt, b"readme").unwrap();
        connection
            .execute(
                "INSERT INTO product_files (booth_id, variation, filename, size_bytes, downloaded, local_path)
                 VALUES ('2000', '通常版', 'outfit.unitypackage', 3, 1, ?1)",
                [pkg.to_string_lossy().as_ref()],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO local_files (path, filename, is_dir, size, linked_product_id, scanned_at)
                 VALUES (?1, 'readme.txt', 0, 6, '2000', '')",
                [txt.to_string_lossy().as_ref()],
            )
            .unwrap();

        let (status, body) =
            json_of(handle(&connection, Route::Product, r#"{"id":"2000"}"#).unwrap());
        assert_eq!(status, 200);
        let files = body["localFiles"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        // ローカルパスを一切返さない。
        assert!(
            !body
                .to_string()
                .contains(&pkg.to_string_lossy().to_string())
        );
        let pkg_id = files[0]["fileId"].as_str().unwrap().to_string();
        let txt_id = files[1]["fileId"].as_str().unwrap().to_string();
        assert_eq!(files[0]["canUnityOpen"], true);
        assert_eq!(files[1]["canUnityOpen"], false);

        let unity = handle(
            &connection,
            Route::OpenFile,
            &json!({ "boothId": "2000", "fileId": pkg_id, "action": "unity" }).to_string(),
        )
        .unwrap();
        assert_eq!(
            unity,
            Reply::UnityOpenFile {
                path: pkg.to_string_lossy().to_string(),
                booth_id: "2000".into(),
            }
        );

        let reveal = handle(
            &connection,
            Route::OpenFile,
            &json!({ "boothId": "2000", "fileId": txt_id, "action": "reveal" }).to_string(),
        )
        .unwrap();
        assert_eq!(
            reveal,
            Reply::RevealFile {
                path: txt.to_string_lossy().to_string(),
            }
        );

        // 非対応拡張子への unity 要求は 400 で拒否。
        let (bad_status, _) = json_of(
            handle(
                &connection,
                Route::OpenFile,
                &json!({ "boothId": "2000", "fileId": txt_id, "action": "unity" }).to_string(),
            )
            .unwrap(),
        );
        assert_eq!(bad_status, 400);

        // 別商品 ID からの参照は 404 で拒否。
        let (wrong_product, _) = json_of(
            handle(
                &connection,
                Route::OpenFile,
                &json!({ "boothId": "3000", "fileId": pkg_id, "action": "reveal" }).to_string(),
            )
            .unwrap(),
        );
        assert_eq!(wrong_product, 404);
    }

    #[test]
    fn download_files_distinguish_existing_missing_and_extension_source_ids() {
        let (dir, connection) = open();
        let existing_file = dir.path().join("present.zip");
        let missing_file = dir.path().join("gone.zip");
        std::fs::write(&existing_file, b"ok").unwrap();
        connection
            .execute(
                "INSERT INTO extension_known_products (booth_id, seen_at) VALUES ('2000', '')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO extension_current_files (booth_id, variation, filename, downloadable_id, size_bytes, seen_at)
                 VALUES ('2000', '通常', 'present.zip', '111111', 2, ''),
                        ('2000', '通常', 'gone.zip', '222222', 10, ''),
                        ('2000', '通常', '555555', '555555', NULL, '')",
                [],
            )
            .unwrap();
        // 内蔵枠に別 ID があっても、拡張の現行記録が優先される。
        connection
            .execute(
                "INSERT INTO booth_account_files (account_id, booth_id, variation, filename, downloadable_id, size_bytes, seen_at)
                 VALUES ('default', '2000', '通常', 'present.zip', '999999', 2, '')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO product_files (booth_id, variation, filename, size_bytes, downloaded, local_path, downloadable_id)
                 VALUES ('2000', '通常', 'present.zip', 2, 1, ?1, '999999'),
                        ('2000', '通常', 'gone.zip', 10, 1, ?2, '222222'),
                        ('2000', '通常', '555555', NULL, 0, NULL, '555555')",
                params![
                    existing_file.to_string_lossy().as_ref(),
                    missing_file.to_string_lossy().as_ref()
                ],
            )
            .unwrap();

        let (status, body) =
            json_of(handle(&connection, Route::Product, r#"{"id":"2000"}"#).unwrap());
        assert_eq!(status, 200);
        assert!(
            !body
                .to_string()
                .contains(&existing_file.to_string_lossy().to_string())
        );
        let rows = body["downloadFiles"].as_array().unwrap();
        assert_eq!(rows.len(), 3);

        let present = rows
            .iter()
            .find(|r| r["filename"] == "present.zip")
            .unwrap();
        assert_eq!(present["downloadableId"], "111111");
        assert_eq!(present["saved"], true);
        assert_eq!(present["exists"], true);
        assert!(present["fileId"].as_str().is_some());

        let gone = rows.iter().find(|r| r["filename"] == "gone.zip").unwrap();
        assert_eq!(gone["downloadableId"], "222222");
        assert_eq!(gone["saved"], true);
        assert_eq!(gone["exists"], false);
        assert!(gone["fileId"].is_null());

        let num = rows.iter().find(|r| r["filename"] == "555555").unwrap();
        assert_eq!(num["placeholderName"], true);
        assert_eq!(num["supported"], true);
        assert_eq!(num["downloadableId"], "555555");

        // plan_extension_download も内蔵枠の 999999 ではなく拡張現行記録の 111111 を選ぶ。
        connection
            .execute(
                "INSERT INTO settings (key, value) VALUES ('route_downloads', '1'), ('library_folder', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [dir.path().to_string_lossy().as_ref()],
            )
            .unwrap();
        let plan = db::plan_extension_download(&connection, "2000", "通常", "present.zip").unwrap();
        assert_eq!(plan.downloadable_id, "111111");

        // 内蔵枠にしか無い商品は拡張側で特定不可として拒否される。
        connection
            .execute(
                "INSERT INTO booth_account_files (account_id, booth_id, variation, filename, downloadable_id, size_bytes, seen_at)
                 VALUES ('default', '3000', '通常', 'builtin_only.zip', '888888', 5, '')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO product_files (booth_id, variation, filename, size_bytes, downloaded, downloadable_id)
                 VALUES ('3000', '通常', 'builtin_only.zip', 5, 0, '888888')",
                [],
            )
            .unwrap();
        let err = db::plan_extension_download(&connection, "3000", "通常", "builtin_only.zip")
            .unwrap_err();
        assert_eq!(err, db::EXTENSION_AMBIGUOUS_ID_MESSAGE);
    }
}
