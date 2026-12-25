//! Variations and download rows: free files, staging, and files received by the browser.
use super::*;

pub(super) fn load_variations(connection: &Connection) -> Result<Vec<VariationFact>, String> {
    let mut statement = connection
        .prepare("SELECT booth_id, name, owned FROM product_variations")
        .sql()?;
    let rows = statement
        .query_map([], |row| {
            Ok(VariationFact {
                booth_id: row.get(0)?,
                name: row.get(1)?,
                owned: row.get::<_, i64>(2)? != 0,
            })
        })
        .sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

pub(super) fn load_download_rows(connection: &Connection) -> Result<Vec<DownloadFact>, String> {
    let mut statement = connection
        .prepare(
            "SELECT booth_id, variation, filename, size_bytes, downloaded, local_path, downloadable_id
             FROM product_files",
        )
        .sql()?;
    let rows = statement
        .query_map([], |row| {
            let size: Option<i64> = row.get(3)?;
            Ok(DownloadFact {
                booth_id: row.get(0)?,
                variation: row.get(1)?,
                filename: row.get(2)?,
                size_bytes: size.and_then(|value| u64::try_from(value).ok()),
                downloaded: row.get::<_, i64>(4)? != 0,
                local_path: row.get(5)?,
                downloadable_id: row
                    .get::<_, Option<String>>(6)?
                    .map(|value| value.trim().to_string())
                    .filter(|value| !value.is_empty()),
            })
        })
        .sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

pub(super) fn load_product_flags(connection: &Connection) -> Result<Vec<ProductFlag>, String> {
    // 購入履歴に、贈ったギフトでない注文として載っている商品。カードは「無料配布のファイルを探す」の
    // 代わりに「購入したファイルを読み込む」を出す。ギフトかどうかは注文の詳細にしか出ないので、
    // 詳細を読んだ注文か、本人がギフトの印を決めた注文だけを数える（購入完了だけの記録は数えない）。
    let mut statement = connection
        .prepare(
            "SELECT p.booth_id, p.is_free, p.is_adult, p.unpublished,
                    EXISTS (SELECT 1 FROM purchase_items i JOIN purchase_orders o ON o.order_id = i.order_id
                            WHERE i.booth_id = p.booth_id
                              AND (o.detail_read_at IS NOT NULL OR o.gift_override IS NOT NULL)
                              AND COALESCE(o.gift_override, o.gift_detected) = 0),
                    EXISTS (SELECT 1 FROM purchase_items i JOIN purchase_orders o ON o.order_id = i.order_id
                            WHERE i.booth_id = p.booth_id
                              AND o.detail_read_at IS NULL AND o.gift_override IS NULL)
             FROM products p",
        )
        .sql()?;
    let rows = statement
        .query_map([], |row| {
            let free: Option<i64> = row.get(1)?;
            let adult: Option<i64> = row.get(2)?;
            let unpublished: Option<i64> = row.get(3)?;
            Ok(ProductFlag {
                booth_id: row.get(0)?,
                is_free: free.map(|value| value != 0),
                is_adult: adult.map(|value| value != 0),
                unpublished: unpublished.map(|value| value != 0),
                purchased: row.get::<_, i64>(4)? != 0,
                purchase_unverified: row.get::<_, i64>(5)? != 0,
            })
        })
        .sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

pub(super) fn booth_id_in_path(path: &str, ids: &HashSet<String>) -> Option<String> {
    let parts: Vec<&str> = path
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .collect();
    let dirs = if parts.len() > 1 {
        &parts[..parts.len() - 1]
    } else {
        &parts[..]
    };
    if let Some(exact) = dirs.iter().rev().find(|part| ids.contains(**part)) {
        return Some((*exact).to_string());
    }
    let mut found = Vec::new();
    for id in ids {
        if contains_booth_id(path, id) {
            found.push(id.clone());
        }
    }
    if found.len() == 1 { found.pop() } else { None }
}

pub(super) fn sync_scanned_downloads(connection: &Connection) -> Result<(), String> {
    let mut id_query = connection.prepare("SELECT booth_id FROM products").sql()?;
    let product_ids: HashSet<String> = id_query
        .query_map([], |row| row.get(0))
        .sql()?
        .collect::<Result<HashSet<_>, _>>()
        .sql()?;
    drop(id_query);
    let mut statement = connection
        .prepare("SELECT path, filename, size, linked_product_id FROM local_files WHERE is_dir = 0")
        .sql()?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .sql()?
        .collect::<Result<Vec<_>, _>>()
        .sql()?;
    drop(statement);
    for (path, filename, size, linked) in rows {
        let Some(filename) = crate::library_files::safe_filename(&filename) else {
            continue;
        };
        let booth_id = linked
            .filter(|id| product_ids.contains(id))
            .or_else(|| booth_id_in_path(&path, &product_ids));
        let Some(booth_id) = booth_id else {
            continue;
        };
        let existing: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM product_files WHERE booth_id = ?1 AND filename = ?2",
                params![booth_id, filename],
                |row| row.get(0),
            )
            .sql()?;
        if existing > 0 {
            connection
                .execute(
                    "UPDATE product_files SET downloaded = 1, local_path = ?1,
                       size_bytes = COALESCE(size_bytes, ?2)
                     WHERE booth_id = ?3 AND filename = ?4
                       AND (downloaded = 0 OR local_path IS NULL OR size_bytes IS NULL)",
                    params![path, size, booth_id, filename],
                )
                .sql()?;
        } else {
            connection
                .execute(
                    "INSERT INTO product_files (
                        booth_id, variation, filename, size_bytes, downloaded, local_path
                     ) VALUES (?1, '', ?2, ?3, 1, ?4)",
                    params![booth_id, filename, size, path],
                )
                .sql()?;
        }
    }
    Ok(())
}

pub(crate) fn add_free_product(connection: &mut Connection, url: &str) -> Result<String, String> {
    let booth_id =
        booth_id_from_url(url).ok_or_else(|| "商品のURLからIDを読めません".to_string())?;
    if product_by_id(connection, &booth_id)?.is_some() {
        let _ = merge_flag(connection, &booth_id, "is_free", Some(true))?;
        return Ok(booth_id);
    }
    let incoming = IncomingProduct {
        booth_id: booth_id.clone(),
        title: format!("商品 {booth_id}"),
        shop: String::new(),
        description_snippet: String::new(),
        url: format!("https://booth.pm/ja/items/{booth_id}"),
        thumbnail_url: None,
        variations: Vec::new(),
        downloads: Vec::new(),
        is_free: Some(true),
        is_adult: None,
        unpublished: None,
        received_gift: None,
        booth_category: None,
        booth_tags: None,
    };
    upsert(connection, &incoming)?;
    Ok(booth_id)
}

/// この商品のファイル行の数。
pub(crate) fn product_file_count(connection: &Connection, booth_id: &str) -> Result<usize, String> {
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM product_files WHERE booth_id = ?1",
            params![booth_id],
            |row| row.get(0),
        )
        .sql()?;
    Ok(count.max(0) as usize)
}

/// The product must exist and not be excluded before the public read starts.
pub(crate) fn free_files_target(connection: &Connection, booth_id: &str) -> Result<(), String> {
    if product_by_id(connection, booth_id)?.is_none() {
        return Err("商品が見つかりません".into());
    }
    if product_excluded(connection, booth_id)? {
        return Err("この商品は除外されています".into());
    }
    Ok(())
}

/// Rows from「ファイルを取得」. Title, shop, description, category, and tags stay as they are.
/// Returns how many rows the product has after the merge.
pub(crate) fn store_free_files(
    connection: &mut Connection,
    booth_id: &str,
    files: &[IncomingDownload],
    is_free: Option<bool>,
    is_adult: Option<bool>,
) -> Result<usize, String> {
    store_file_rows(
        connection,
        booth_id,
        files,
        &[],
        is_free,
        if is_adult == Some(true) {
            Some(true)
        } else {
            None
        },
        // The public list of a free+paid product leaves out the paid files. It is not the
        // whole set, so undownloaded paid rows must not fold into「以前のファイル」.
        false,
    )
}

/// 購入した商品のファイル行とバリエーション。BOOTH のライブラリから読んだ 1 商品分
/// （`browser::read_purchased_files`）。題・ショップ・説明・カテゴリ・タグ・無料の印は書かない。
/// ライブラリに無い商品と除外中の商品は拒む。保存後の商品のファイル行の数を返す。
pub(crate) fn store_purchased_files(
    connection: &mut Connection,
    product: &IncomingProduct,
) -> Result<usize, String> {
    store_purchased_files_for_account(connection, product, None)
}

pub(crate) fn store_purchased_files_for_account(
    connection: &Connection,
    product: &IncomingProduct,
    account_id: Option<&str>,
) -> Result<usize, String> {
    store_file_rows_inner(
        connection,
        &product.booth_id,
        &product.downloads,
        &product.variations,
        None,
        if product.is_adult == Some(true) {
            Some(true)
        } else {
            None
        },
        // One card of the library is not proof that the product has no other files.
        false,
        account_id,
    )
}

pub(crate) fn store_file_rows_for_account(
    connection: &Connection,
    booth_id: &str,
    files: &[IncomingDownload],
    account_id: Option<&str>,
) -> Result<usize, String> {
    store_file_rows_inner(
        connection,
        booth_id,
        files,
        &[],
        None,
        None,
        false,
        account_id,
    )
}

/// `authoritative` は、渡したファイルがこの商品の全部だと言えるときだけ真にする。
/// 真にすると、渡されなかった未ダウンロードの行は「以前のファイル」に回る。
fn store_file_rows(
    connection: &mut Connection,
    booth_id: &str,
    files: &[IncomingDownload],
    variations: &[IncomingVariation],
    is_free: Option<bool>,
    is_adult: Option<bool>,
    authoritative: bool,
) -> Result<usize, String> {
    store_file_rows_inner(
        connection,
        booth_id,
        files,
        variations,
        is_free,
        is_adult,
        authoritative,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn store_file_rows_inner(
    connection: &Connection,
    booth_id: &str,
    files: &[IncomingDownload],
    variations: &[IncomingVariation],
    is_free: Option<bool>,
    is_adult: Option<bool>,
    authoritative: bool,
    account_id: Option<&str>,
) -> Result<usize, String> {
    free_files_target(connection, booth_id)?;
    let mut before_files = std::collections::HashMap::new();
    if let Ok(keys) = crate::asset_updates::existing_file_keys(connection, booth_id) {
        before_files.insert(booth_id.to_string(), keys);
    }
    let incoming = IncomingProduct {
        booth_id: booth_id.to_string(),
        title: String::new(),
        shop: String::new(),
        description_snippet: String::new(),
        url: String::new(),
        thumbnail_url: None,
        variations: variations.to_vec(),
        downloads: files.to_vec(),
        is_free,
        is_adult,
        unpublished: None,
        received_gift: None,
        booth_category: None,
        booth_tags: None,
    };
    let account_id = account_id.map(str::trim).filter(|id| !id.is_empty());
    let run_tx = |tx: &Connection| -> Result<usize, String> {
        upsert_with_mode(tx, &incoming, true)?;
        let union_map = if let Some(acc) = account_id {
            let _ =
                record_account_library_import_tx(tx, acc, std::slice::from_ref(&incoming), false)?;
            let mut map = std::collections::HashMap::new();
            map.insert(
                booth_id.to_string(),
                union_current_files_for_product(tx, booth_id)?,
            );
            Some(map)
        } else {
            None
        };
        let count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM product_files WHERE booth_id = ?1",
                params![booth_id],
                |row| row.get(0),
            )
            .sql()?;
        let _ = crate::asset_updates::record_imported_files_with_union(
            tx,
            &before_files,
            std::slice::from_ref(&incoming),
            authoritative,
            true,
            union_map.as_ref(),
        );
        Ok(count.max(0) as usize)
    };
    if connection.is_autocommit() {
        let transaction = connection.unchecked_transaction().sql()?;
        let count = run_tx(&transaction)?;
        transaction.commit().sql()?;
        Ok(count)
    } else {
        run_tx(connection)
    }
}

#[derive(Debug)]
pub(crate) struct DownloadPlan {
    pub source: std::path::PathBuf,
    pub library: Option<std::path::PathBuf>,
    pub booth_id: String,
    pub variation: String,
}

pub(crate) fn prepare_download(
    connection: &mut Connection,
    notice: &DownloadFinished,
) -> Result<DownloadPlan, String> {
    prepare_download_with(connection, notice, true)
}

/// `require_route` が false のときは、自動整理のオン・オフを問わない（利用者が 1 件を選んで
/// 「移す」を押したとき）。そのほかの確かめ方は同じ。
fn prepare_download_with(
    connection: &mut Connection,
    notice: &DownloadFinished,
    require_route: bool,
) -> Result<DownloadPlan, String> {
    let saved = settings(connection)?;
    if require_route && !saved.route_downloads {
        return Err("ダウンロードの自動整理はオフです".into());
    }
    if saved.library_folder.trim().is_empty() {
        return Err("ライブラリのフォルダを選んでから、自動整理をオンにしてください".into());
    }
    let booth_id = notice.booth_id.trim();
    if !crate::library_files::valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    if product_excluded(connection, booth_id)? {
        return Err("この商品は除外されています".into());
    }
    let source = std::path::PathBuf::from(notice.path.trim());
    let downloads = crate::library_files::downloads_folder()?;
    crate::library_files::staged_download_ok(&source, &downloads, booth_id)?;
    let actual_name = crate::library_files::safe_filename(
        source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    );
    let Some(filename) = actual_name else {
        return Err("ファイル名を読めません".into());
    };
    // Every path that places a staged file comes through here: the extension's own filter is
    // not relied on. Anything else stays in the downloads folder for the person to look at.
    if !crate::library_files::is_packaged_asset(&filename) {
        return Err(crate::library_files::NOT_AN_ASSET_MESSAGE.into());
    }
    if let Some(claimed) = crate::library_files::safe_filename(&notice.filename)
        && filename != claimed
    {
        return Err("ファイル名がパスと一致しません".into());
    }
    let variation = crate::library_files::clean_variation(&notice.variation).unwrap_or_default();
    let title = notice
        .title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let title: String = title.chars().take(300).collect();
    if product_by_id(connection, booth_id)?.is_none() {
        let incoming = IncomingProduct {
            booth_id: booth_id.to_string(),
            title: if title.is_empty() {
                format!("商品 {booth_id}")
            } else {
                title.clone()
            },
            shop: String::new(),
            description_snippet: String::new(),
            url: format!("https://booth.pm/ja/items/{booth_id}"),
            thumbnail_url: None,
            variations: Vec::new(),
            downloads: Vec::new(),
            is_free: if notice.is_free == Some(true) {
                Some(true)
            } else {
                None
            },
            is_adult: if notice.is_adult == Some(true) {
                Some(true)
            } else {
                None
            },
            unpublished: None,
            received_gift: None,
            booth_category: None,
            booth_tags: None,
        };
        upsert(connection, &incoming)?;
    } else {
        if notice.is_free == Some(true) {
            let _ = merge_flag(connection, booth_id, "is_free", Some(true))?;
        }
        if notice.is_adult == Some(true) {
            let _ = merge_flag(connection, booth_id, "is_adult", Some(true))?;
        }
    }
    Ok(DownloadPlan {
        source,
        library: if saved.library_folder.trim().is_empty() {
            None
        } else {
            Some(std::path::PathBuf::from(saved.library_folder.trim()))
        },
        booth_id: booth_id.to_string(),
        variation,
    })
}

pub(crate) fn record_placed_download(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    path: &std::path::Path,
    size: Option<u64>,
) -> Result<(), String> {
    record_extension_download(connection, booth_id, variation, path, size, None)
}

pub(crate) fn record_extension_download(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    path: &std::path::Path,
    size: Option<u64>,
    downloadable_id: Option<&str>,
) -> Result<(), String> {
    let disk_size = std::fs::metadata(path).ok().map(|meta| meta.len());
    let size = disk_size.or(size);
    let actual_filename = crate::library_files::safe_filename(
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    )
    .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let filename = if let Some(id) = downloadable_id {
        let Some(resolved) =
            resolve_download_filename_for_id(connection, booth_id, &variation, id)?
        else {
            return Err("どのファイルか確認できません".into());
        };
        if !filename_is_placeholder(&resolved, id) {
            migrate_placeholder_rows_to_real_filename(
                connection, booth_id, &variation, &resolved, id,
            )?;
        }
        resolved
    } else {
        actual_filename.clone()
    };
    if !variation.is_empty() {
        let _ = merge_variation(
            connection,
            booth_id,
            &IncomingVariation {
                name: variation.clone(),
                owned: true,
            },
        )?;
    }
    connection
        .execute(
            "INSERT INTO product_files (booth_id, variation, filename, size_bytes, downloaded, local_path)
             VALUES (?1, ?2, ?3, ?4, 1, ?5)
             ON CONFLICT(booth_id, variation, filename) DO UPDATE SET
               downloaded = 1,
               local_path = excluded.local_path,
               size_bytes = COALESCE(excluded.size_bytes, product_files.size_bytes)",
            params![
                booth_id,
                variation,
                filename,
                size.map(|value| value as i64),
                path.display().to_string()
            ],
        )
        .sql()?;
    if downloadable_id.is_some() {
        // Startup recovery may have recorded this same disk file before the exact
        // variation arrived. Drop only that duplicate fact, never a physical file.
        connection.execute(
            "DELETE FROM product_files WHERE booth_id=?1 AND local_path=?2 AND downloadable_id IS NULL AND (variation!=?3 OR filename!=?4)",
            params![booth_id,path.display().to_string(),variation,filename],
        ).sql()?;
    }
    let bytes = std::fs::metadata(path)
        .map(|meta| meta.len() as i64)
        .unwrap_or(0);
    connection
        .execute(
            "INSERT INTO local_files (
                path, filename, is_dir, size, linked_product_id, candidate_product_id,
                match_score, link_source, scanned_at
             ) VALUES (?1, ?2, 0, ?3, ?4, ?4, 1, 'download', ?5)
             ON CONFLICT(path) DO UPDATE SET
               filename = excluded.filename,
               size = excluded.size,
               linked_product_id = excluded.linked_product_id,
               candidate_product_id = excluded.candidate_product_id,
               match_score = 1,
               link_source = 'download',
               scanned_at = excluded.scanned_at",
            params![
                path.display().to_string(),
                actual_filename,
                bytes,
                booth_id,
                now_iso()
            ],
        )
        .sql()?;
    let actual_id = downloadable_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let stored_id: Option<String> = connection
        .query_row(
            "SELECT downloadable_id FROM product_files WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
            params![booth_id, variation, filename],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if let Some(ref actual) = actual_id {
        let _ = crate::asset_updates::clear_new_file_on_download(
            connection,
            booth_id,
            Some(actual.as_str()),
            &filename,
        );
    }
    if stored_id.as_deref() != actual_id.as_deref() || actual_id.is_none() {
        let _ = crate::asset_updates::clear_new_file_on_download(
            connection,
            booth_id,
            stored_id.as_deref(),
            &filename,
        );
    }
    Ok(())
}

pub(crate) const BROWSER_OFF_MESSAGE: &str =
    "内蔵ブラウザはオフです。拡張のダウンロードを使ってください";
pub(crate) const BROWSER_LOGIN_MESSAGE: &str =
    "ログインの期限が切れています。内蔵ブラウザでログインしてから、もう一度押してください";
pub(crate) const BROWSER_AGE_MESSAGE: &str =
    "年齢確認は自動では通過しません。内蔵ブラウザで自分で確認してから、もう一度押してください";
pub(crate) const BROWSER_DOWNLOAD_FAILED: &str =
    "ダウンロードできませんでした。内蔵ブラウザでログインしているか確認してください";
pub(crate) const BROWSER_UNSUPPORTED_FILE_MESSAGE: &str = "この種類のファイルはアプリからの直接ダウンロードに対応していません。内蔵ブラウザのページから保存してください";
pub(crate) const BROWSER_BUSY_MESSAGE: &str = "別のファイルをダウンロード中です";
pub(crate) const BROWSER_SAME_FILE_MESSAGE: &str = "このファイルはダウンロード中です";
pub(crate) const BROWSER_MISSING_ID_MESSAGE: &str =
    "この行にはダウンロード番号がありません。拡張を更新して再インポートしてください";

#[derive(Debug, Clone)]
pub(crate) struct BrowserFilePlan {
    pub account_id: String,
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub downloadable_id: String,
}

pub(crate) fn plan_browser_download(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
) -> Result<BrowserFilePlan, String> {
    plan_browser_download_for_account(connection, booth_id, variation, filename, None)
}

pub(crate) fn plan_browser_download_for_account(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
    explicit_account_id: Option<&str>,
) -> Result<BrowserFilePlan, String> {
    plan_download_for_account(
        connection,
        booth_id,
        variation,
        filename,
        explicit_account_id,
        true,
    )
}

pub(crate) const EXTENSION_AMBIGUOUS_ID_MESSAGE: &str = "このファイルの配布情報を拡張機能側で特定できません。拡張機能からライブラリを読み直してから、もう一度お試しください";

pub(crate) fn plan_extension_download(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
) -> Result<BrowserFilePlan, String> {
    let booth_id = booth_id.trim();
    if !crate::library_files::valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    if product_excluded(connection, booth_id)? {
        return Err("この商品は除外されています".into());
    }
    let saved = settings(connection)?;
    if !saved.route_downloads {
        return Err("ダウンロードの自動整理はオフです".into());
    }
    if saved.library_folder.trim().is_empty() {
        return Err("ライブラリのフォルダを選んでから、自動整理をオンにしてください".into());
    }
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let filename = crate::library_files::safe_filename(filename)
        .ok_or_else(|| "ファイル名を読めません".to_string())?;
    if has_explicit_extension(&filename) && !crate::library_files::is_packaged_asset(&filename) {
        return Err(BROWSER_UNSUPPORTED_FILE_MESSAGE.into());
    }
    let downloadable_id = match resolve_extension_download_id(
        connection, booth_id, &variation, &filename,
    )? {
        ExtensionDownloadId::Resolved(id) => id,
        ExtensionDownloadId::Ambiguous => return Err(EXTENSION_AMBIGUOUS_ID_MESSAGE.into()),
        ExtensionDownloadId::Missing => {
            let exists: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM product_files WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3)",
                    params![booth_id, variation, filename],
                    |row| row.get(0),
                )
                .sql()?;
            if !exists {
                return Err("ダウンロード項目がありません".into());
            }
            return Err(BROWSER_MISSING_ID_MESSAGE.into());
        }
    };
    Ok(BrowserFilePlan {
        account_id: String::new(),
        booth_id: booth_id.to_string(),
        variation,
        filename,
        downloadable_id,
    })
}

fn plan_download_for_account(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
    explicit_account_id: Option<&str>,
    require_builtin_browser: bool,
) -> Result<BrowserFilePlan, String> {
    let booth_id = booth_id.trim();
    if !crate::library_files::valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    if product_excluded(connection, booth_id)? {
        return Err("この商品は除外されています".into());
    }
    let saved = settings(connection)?;
    if require_builtin_browser && !saved.builtin_browser {
        return Err(BROWSER_OFF_MESSAGE.into());
    }
    if !saved.route_downloads {
        return Err("ダウンロードの自動整理はオフです".into());
    }
    if saved.library_folder.trim().is_empty() {
        return Err("ライブラリのフォルダを選んでから、自動整理をオンにしてください".into());
    }
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let filename = crate::library_files::safe_filename(filename)
        .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let default_account = default_booth_account_id(connection)?;
    let explicit = explicit_account_id
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if let Some(acc) = explicit
        && booth_account_by_id(connection, acc)?.is_none()
    {
        return Err("指定された BOOTH アカウントが見つかりません".into());
    }
    if let Some((account_id, downloadable_id)) = resolve_account_download(
        connection,
        booth_id,
        &variation,
        &filename,
        &default_account,
        explicit,
    )? {
        if has_explicit_extension(&filename) && !crate::library_files::is_packaged_asset(&filename)
        {
            return Err(BROWSER_UNSUPPORTED_FILE_MESSAGE.into());
        }
        return Ok(BrowserFilePlan {
            account_id,
            booth_id: booth_id.to_string(),
            variation,
            filename,
            downloadable_id,
        });
    }
    let stored: Option<Option<String>> = connection
        .query_row(
            "SELECT downloadable_id FROM product_files
             WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
            params![booth_id, variation, filename],
            |row| row.get(0),
        )
        .optional()
        .sql()?;
    let Some(stored) = stored else {
        return Err("ダウンロード項目がありません".into());
    };
    if let Some(acc) = explicit {
        // Explicit account requested, but this file is owned only by another account slot.
        let owned_elsewhere: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM booth_account_files
                 WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3 AND account_id <> ?4",
                params![booth_id, variation, filename, acc],
                |row| row.get(0),
            )
            .sql()?;
        if owned_elsewhere > 0 {
            return Err("指定された BOOTH アカウントにこのファイルがありません".into());
        }
    }
    // A real name that is not an asset (.mkv, .pdf, ...) would be thrown away after the
    // download. Say so before any request instead of blaming the login afterwards.
    if has_explicit_extension(&filename) && !crate::library_files::is_packaged_asset(&filename) {
        return Err(BROWSER_UNSUPPORTED_FILE_MESSAGE.into());
    }
    let downloadable_id = stored
        .as_deref()
        .filter(|id| crate::library_files::valid_booth_id(id))
        .map(str::to_string)
        .or_else(|| crate::library_files::filename_is_number(&filename).then(|| filename.clone()))
        .ok_or_else(|| BROWSER_MISSING_ID_MESSAGE.to_string())?;
    Ok(BrowserFilePlan {
        account_id: explicit.map(str::to_string).unwrap_or(default_account),
        booth_id: booth_id.to_string(),
        variation,
        filename,
        downloadable_id,
    })
}

/// Whether `filename` ends in a real extension such as `.mp4`. A number-only placeholder
/// (`2336025`) and a version-like tail (`衣装 v1.0`) do not count: their real type is unknown.
fn has_explicit_extension(filename: &str) -> bool {
    if crate::library_files::filename_is_number(filename) {
        return false;
    }
    std::path::Path::new(filename)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            !ext.is_empty()
                && ext.len() <= 10
                && ext.bytes().all(|byte| byte.is_ascii_alphanumeric())
                && ext.bytes().any(|byte| byte.is_ascii_alphabetic())
        })
}

/// A number-only row takes the real filename. A real filename is left as it is.
pub(crate) fn adopt_download_filename(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    old_filename: &str,
    new_filename: &str,
    downloadable_id: &str,
) -> Result<(), String> {
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let old_filename = crate::library_files::safe_filename(old_filename)
        .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let new_filename = crate::library_files::safe_filename(new_filename)
        .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let downloadable_id = if crate::library_files::valid_booth_id(downloadable_id) {
        downloadable_id.to_string()
    } else {
        String::new()
    };
    let mut target = old_filename.clone();
    if old_filename != new_filename
        && filename_is_placeholder(&old_filename, &downloadable_id)
        && !filename_is_placeholder(&new_filename, &downloadable_id)
    {
        let clash: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM product_files
                 WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3
                   AND NOT (variation = ?2 AND filename = ?4)",
                params![booth_id, variation, new_filename, old_filename],
                |row| row.get(0),
            )
            .sql()?;
        if clash == 0 {
            connection
                .execute(
                    "UPDATE product_files
                     SET filename = ?1, downloadable_id = COALESCE(NULLIF(?2, ''), downloadable_id)
                     WHERE booth_id = ?3 AND variation = ?4 AND filename = ?5",
                    params![
                        new_filename,
                        downloadable_id,
                        booth_id,
                        variation,
                        old_filename
                    ],
                )
                .sql()?;
            target = new_filename.clone();
        }
        if target == new_filename {
            let mut stmt = connection
                .prepare(
                    "SELECT account_id, downloadable_id, size_bytes, seen_at
                     FROM booth_account_files
                     WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3
                       AND (?4 = '' OR downloadable_id = '' OR downloadable_id = ?4)",
                )
                .sql()?;
            let acc_rows: Vec<(String, String, Option<i64>, String)> = stmt
                .query_map(
                    params![booth_id, variation, old_filename, downloadable_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .sql()?
                .collect::<Result<Vec<_>, _>>()
                .sql()?;
            drop(stmt);
            for (acc_id, row_dl_id, row_size, row_seen) in acc_rows {
                let effective_dl = if !downloadable_id.is_empty() {
                    downloadable_id.as_str()
                } else {
                    row_dl_id.as_str()
                };
                connection
                    .execute(
                        "INSERT INTO booth_account_files (
                            account_id, booth_id, variation, filename, downloadable_id, size_bytes, seen_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                         ON CONFLICT(account_id, booth_id, variation, filename) DO UPDATE SET
                           downloadable_id = CASE
                             WHEN excluded.downloadable_id <> '' THEN excluded.downloadable_id
                             ELSE booth_account_files.downloadable_id
                           END,
                           size_bytes = COALESCE(excluded.size_bytes, booth_account_files.size_bytes),
                           seen_at = CASE
                             WHEN excluded.seen_at > booth_account_files.seen_at THEN excluded.seen_at
                             ELSE booth_account_files.seen_at
                           END",
                        params![
                            acc_id,
                            booth_id,
                            variation,
                            new_filename,
                            effective_dl,
                            row_size,
                            row_seen
                        ],
                    )
                    .sql()?;
                connection
                    .execute(
                        "DELETE FROM booth_account_files
                         WHERE account_id = ?1 AND booth_id = ?2 AND variation = ?3 AND filename = ?4",
                        params![acc_id, booth_id, variation, old_filename],
                    )
                    .sql()?;
            }
            let ext_row: Option<(String, Option<i64>, String)> = connection
                .query_row(
                    "SELECT downloadable_id, size_bytes, seen_at
                     FROM extension_current_files
                     WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3
                       AND (?4 = '' OR downloadable_id = '' OR downloadable_id = ?4)",
                    params![booth_id, variation, old_filename, downloadable_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .sql()?;
            if let Some((row_dl_id, row_size, row_seen)) = ext_row {
                let effective_dl = if !downloadable_id.is_empty() {
                    downloadable_id.as_str()
                } else {
                    row_dl_id.as_str()
                };
                connection
                    .execute(
                        "INSERT INTO extension_current_files (
                            booth_id, variation, filename, downloadable_id, size_bytes, seen_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                         ON CONFLICT(booth_id, variation, filename) DO UPDATE SET
                           downloadable_id = CASE
                             WHEN excluded.downloadable_id <> '' THEN excluded.downloadable_id
                             ELSE extension_current_files.downloadable_id
                           END,
                           size_bytes = COALESCE(excluded.size_bytes, extension_current_files.size_bytes),
                           seen_at = CASE
                             WHEN excluded.seen_at > extension_current_files.seen_at THEN excluded.seen_at
                             ELSE extension_current_files.seen_at
                           END",
                        params![
                            booth_id,
                            variation,
                            new_filename,
                            effective_dl,
                            row_size,
                            row_seen
                        ],
                    )
                    .sql()?;
                connection
                    .execute(
                        "DELETE FROM extension_current_files
                         WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
                        params![booth_id, variation, old_filename],
                    )
                    .sql()?;
            }
        }
    }
    if !downloadable_id.is_empty() {
        connection
            .execute(
                "UPDATE product_files SET downloadable_id = ?1
                 WHERE booth_id = ?2 AND variation = ?3 AND filename = ?4
                   AND (downloadable_id IS NULL OR downloadable_id = '')",
                params![downloadable_id, booth_id, variation, target],
            )
            .sql()?;
    }
    Ok(())
}

pub(crate) fn commit_browser_download(
    connection: &mut Connection,
    plan: &BrowserFilePlan,
    source: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let downloads = crate::library_files::downloads_folder()?;
    let source = crate::library_files::staged_download_ok(source, &downloads, &plan.booth_id)?;
    if crate::library_files::file_looks_like_login_page(&source) {
        let _ = std::fs::remove_file(&source);
        return Err(BROWSER_LOGIN_MESSAGE.into());
    }
    let actual = crate::library_files::safe_filename(
        source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    )
    .ok_or_else(|| "ファイル名を読めません".to_string())?;
    if !crate::library_files::is_packaged_asset(&actual) {
        let _ = std::fs::remove_file(&source);
        return Err(BROWSER_UNSUPPORTED_FILE_MESSAGE.into());
    }
    adopt_download_filename(
        connection,
        &plan.booth_id,
        &plan.variation,
        &plan.filename,
        &actual,
        &plan.downloadable_id,
    )?;
    let notice = crate::model::DownloadFinished {
        booth_id: plan.booth_id.clone(),
        path: source.display().to_string(),
        filename: actual,
        size: std::fs::metadata(&source).ok().map(|meta| meta.len()),
        is_free: None,
        is_adult: None,
        variation: plan.variation.clone(),
        title: String::new(),
    };
    let ready = prepare_download(connection, &notice)?;
    let placed = crate::library_files::place_into_library(
        &ready.source,
        ready.library.as_deref(),
        &ready.booth_id,
    )?;
    record_extension_download(
        connection,
        &ready.booth_id,
        &ready.variation,
        &placed,
        notice.size,
        Some(plan.downloadable_id.as_str()),
    )?;
    Ok(placed)
}

/// 画面から「開く」を頼まれたパスが、スキャン済みのファイルか、
/// 商品ファイルとして記録した手元の保存先とちょうど一致するときだけ真。
/// 画面から任意のパスを開けないようにするための境界である。
pub(crate) fn is_known_local_path(connection: &Connection, path: &str) -> Result<bool, String> {
    if path.trim().is_empty() {
        return Ok(false);
    }
    let found: i64 = connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM local_files WHERE path = ?1)
                 OR EXISTS(SELECT 1 FROM product_files WHERE local_path = ?1)",
            [path],
            |row| row.get(0),
        )
        .sql()?;
    Ok(found != 0)
}

/// File tab: titles for folder labels. Only what is already in the local DB; nothing is fetched.
/// Empty titles are left out, so those folders show their plain name.
pub(crate) fn product_labels(
    connection: &Connection,
    booth_ids: &[String],
) -> Result<HashMap<String, crate::file_browser::EntryLabel>, String> {
    let mut labels = HashMap::new();
    if booth_ids.is_empty() {
        return Ok(labels);
    }
    let mut statement = connection
        .prepare("SELECT title, IFNULL(is_adult, 0) FROM products WHERE booth_id = ?1")
        .sql()?;
    for booth_id in booth_ids {
        if labels.contains_key(booth_id) {
            continue;
        }
        let found = statement
            .query_row([booth_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? != 0))
            })
            .optional()
            .sql()?;
        if let Some((title, adult)) = found {
            let title = title.trim();
            if !title.is_empty() {
                labels.insert(
                    booth_id.clone(),
                    crate::file_browser::EntryLabel {
                        title: title.to_string(),
                        adult,
                        booth_id: Some(booth_id.clone()),
                    },
                );
            }
        }
    }
    Ok(labels)
}

/// File tab: files whose product is known, as `(path, booth_id)`. Scan links
/// (`local_files.linked_product_id`) and recorded downloads (`product_files.local_path`).
pub(crate) fn linked_file_products(
    connection: &Connection,
) -> Result<Vec<(String, String)>, String> {
    let mut statement = connection
        .prepare(
            "SELECT path, linked_product_id FROM local_files
              WHERE linked_product_id IS NOT NULL AND is_dir = 0
             UNION ALL
             SELECT local_path, booth_id FROM product_files
              WHERE local_path IS NOT NULL AND local_path <> ''",
        )
        .sql()?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .sql()?;
    rows.collect::<Result<Vec<_>, _>>().sql()
}

/// 商品のファイル行のうち、版の並びに使うもの（Unity プロジェクトの「入っている版」）。
pub(crate) struct PackageFileRow {
    pub booth_id: String,
    pub variation: String,
    pub filename: String,
    pub downloadable_id: Option<String>,
    pub local_path: Option<String>,
}

pub(crate) fn package_file_rows(
    connection: &Connection,
    booth_ids: &[String],
) -> Result<Vec<PackageFileRow>, String> {
    let mut statement = connection
        .prepare(
            "SELECT booth_id, variation, filename, downloadable_id, local_path
               FROM product_files WHERE booth_id = ?1",
        )
        .sql()?;
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for booth_id in booth_ids {
        if !seen.insert(booth_id) {
            continue;
        }
        let rows = statement
            .query_map([booth_id], |row| {
                Ok(PackageFileRow {
                    booth_id: row.get(0)?,
                    variation: row.get(1)?,
                    filename: row.get(2)?,
                    downloadable_id: row.get(3)?,
                    local_path: row.get(4)?,
                })
            })
            .sql()?;
        for row in rows {
            found.push(row.sql()?);
        }
    }
    Ok(found)
}

pub(crate) struct SweepReport {
    pub moved: u32,
    pub left: Vec<crate::model::StagedLeftover>,
}

/// `manual` は利用者が「移す」を押したとき。自動整理がオフでも移し、移したあと空になった
/// 商品フォルダを片付ける。
pub(crate) fn route_staged_download(
    connection: &mut Connection,
    source: &Path,
    manual: bool,
) -> Result<(), String> {
    let booth_id = source
        .parent()
        .and_then(|parent| parent.file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("");
    let filename = crate::library_files::safe_filename(
        source
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    )
    .ok_or_else(|| "ファイル名を読めません".to_string())?;
    if !crate::library_files::valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    let notice = DownloadFinished {
        booth_id: booth_id.to_string(),
        path: source.display().to_string(),
        filename,
        size: None,
        is_free: None,
        is_adult: None,
        variation: String::new(),
        title: String::new(),
    };
    let plan = prepare_download_with(connection, &notice, !manual)?;
    if crate::library_files::file_looks_like_login_page(&plan.source) {
        return Err(BROWSER_LOGIN_MESSAGE.into());
    }
    let placed = crate::library_files::place_into_library(
        &plan.source,
        plan.library.as_deref(),
        &plan.booth_id,
    )?;
    crate::extension_delivery::remember(connection, &plan.source, &plan.booth_id, &placed)?;
    // 保存先が待機フォルダと同じ場合、起動のたびに同じファイルを見つける。
    // 購入した版まで記録済みの実ファイルを、版の分からない別の行として追加しない。
    if !manual
        && crate::library_files::same_path(&plan.source, &placed)
        && connection
            .query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM product_files f JOIN local_files l ON l.path = f.local_path
                    WHERE f.booth_id = ?1 AND f.local_path = ?2 AND f.downloaded = 1
                      AND f.variation <> '' AND l.linked_product_id = f.booth_id AND l.is_dir = 0
                      AND l.size = ?3
                )",
                params![
                    plan.booth_id,
                    placed.display().to_string(),
                    std::fs::metadata(&placed)
                        .ok()
                        .map(|meta| meta.len() as i64),
                ],
                |row| row.get::<_, bool>(0),
            )
            .sql()?
    {
        return Ok(());
    }
    record_placed_download(
        connection,
        &plan.booth_id,
        &plan.variation,
        &placed,
        notice.size,
    )?;
    if manual
        && !crate::library_files::same_path(&plan.source, &placed)
        && let (Some(dir), Ok(downloads)) = (
            plan.source.parent(),
            crate::library_files::downloads_folder(),
        )
    {
        crate::library_files::remove_empty_staged_dir(&downloads, dir);
    }
    Ok(())
}

/// One pass over `Downloads/VRCLibMan/<booth id>/<file>`. No network and no directory walk
/// past that exact shape. Files that fail the same checks as `/download-finished` stay put.
pub(crate) fn sweep_staged_downloads(connection: &mut Connection) -> SweepReport {
    let mut report = SweepReport {
        moved: 0,
        left: Vec::new(),
    };
    let Ok(downloads) = crate::library_files::downloads_folder() else {
        return report;
    };
    for path in crate::library_files::staged_download_candidates(&downloads) {
        let booth_id = path
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        let filename = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        match route_staged_download(connection, &path, false) {
            Ok(()) => report.moved += 1,
            Err(reason) => report.left.push(crate::model::StagedLeftover {
                path: path.display().to_string(),
                booth_id,
                filename,
                title: None,
                reason,
                ready: false,
            }),
        }
    }
    // 前に移したあとに残った空の商品フォルダを片付ける（中身のあるフォルダには触れない）。
    crate::library_files::remove_empty_staged_dirs(&downloads);
    report
}

/// 移せる状態のファイルに付ける言葉（自動整理はオンで、何かの理由で残ったもの）。
pub(crate) const STAGED_READY_NOTE: &str = "ライブラリへ移せます";

/// 自動整理がオフのため残っているが、ボタンを押せば移せるファイルに付ける言葉。
pub(crate) const STAGED_ROUTE_OFF_NOTE: &str = "自動整理がオフのため、ここに残っています";

/// `list_staged_downloads` が DB から一度に読む設定と除外印。
pub(crate) struct StagedScanDb {
    route_downloads: bool,
    library_folder: String,
    excluded: std::collections::HashSet<String>,
    titles: std::collections::HashMap<String, String>,
}

/// 待機中ファイルの一覧に必要な DB 値だけを読む（ファイルやフォルダの確認は外で行う）。
pub(crate) fn staged_scan_snapshot(
    connection: &Connection,
    paths: &[std::path::PathBuf],
) -> Result<StagedScanDb, String> {
    let saved = settings(connection)?;
    let mut excluded = std::collections::HashSet::new();
    let mut titles = std::collections::HashMap::new();
    for path in paths {
        let Some(booth_id) = path
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
        else {
            continue;
        };
        if !crate::library_files::valid_booth_id(booth_id) || titles.contains_key(booth_id) {
            continue;
        }
        if product_excluded(connection, booth_id)? {
            excluded.insert(booth_id.to_string());
        }
        let title: Option<String> = connection
            .query_row(
                "SELECT title FROM products WHERE booth_id = ?1",
                [booth_id],
                |row| row.get(0),
            )
            .optional()
            .sql()?;
        titles.insert(booth_id.to_string(), title.unwrap_or_default());
    }
    Ok(StagedScanDb {
        route_downloads: saved.route_downloads,
        library_folder: saved.library_folder,
        excluded,
        titles,
    })
}

/// DB ロックを持たずに、待機中ファイルのパスと自動で移せない理由を確かめる。
pub(crate) fn evaluate_staged_leftovers(
    downloads: &Path,
    paths: &[std::path::PathBuf],
    snapshot: &StagedScanDb,
) -> Vec<crate::model::StagedLeftover> {
    // ライブラリが `Downloads/VRCLibMan` そのものなら、置いてあるファイルはもう整理済み。
    if !paths.is_empty()
        && crate::library_files::staging_is_library(
            downloads,
            Path::new(snapshot.library_folder.trim()),
        )
    {
        return Vec::new();
    }
    let mut library_probe: Option<Result<(), String>> = None;
    let mut left = Vec::new();
    for path in paths {
        let booth_id = path
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        let filename = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_string();
        let checked =
            staged_leftover_reason(snapshot, downloads, path, &booth_id, &mut library_probe);
        let ready = checked.is_ok();
        let reason = checked.unwrap_or_else(|reason| reason);
        let title = snapshot
            .titles
            .get(&booth_id)
            .filter(|title| !title.is_empty())
            .cloned();
        left.push(crate::model::StagedLeftover {
            path: path.display().to_string(),
            booth_id,
            filename,
            title,
            reason,
            ready,
        });
    }
    left
}

/// `Downloads/VRCLibMan/<booth id>/<file>` に残っているファイルと、いま自動で移せない理由。
/// ディスク上のファイルは動かさず、書き換えもしない（読み取りだけ）。データベースにも書かない。
/// 移せる状態のものには [`STAGED_READY_NOTE`] を付ける。
pub(crate) fn scan_staged_leftovers(
    connection: &Connection,
) -> Result<Vec<crate::model::StagedLeftover>, String> {
    let downloads = crate::library_files::downloads_folder()?;
    let paths = crate::library_files::staged_download_candidates(&downloads);
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let snapshot = staged_scan_snapshot(connection, &paths)?;
    Ok(evaluate_staged_leftovers(&downloads, &paths, &snapshot))
}

/// The checks `route_staged_download` makes, without its writes: no product row, no move.
fn staged_leftover_reason(
    snapshot: &StagedScanDb,
    downloads: &Path,
    path: &Path,
    booth_id: &str,
    library_probe: &mut Option<Result<(), String>>,
) -> Result<String, String> {
    if !crate::library_files::valid_booth_id(booth_id) {
        return Err("商品IDを特定できません".into());
    }
    let filename = crate::library_files::safe_filename(
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(""),
    )
    .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let source = crate::library_files::staged_download_ok(path, downloads, booth_id)?;
    if snapshot.excluded.contains(booth_id) {
        return Err("この商品は除外されています".into());
    }
    if crate::library_files::file_looks_like_login_page(&source) {
        return Err(BROWSER_LOGIN_MESSAGE.into());
    }
    if !crate::library_files::is_packaged_asset(&filename) {
        return Err(BROWSER_UNSUPPORTED_FILE_MESSAGE.into());
    }
    let library = snapshot.library_folder.trim();
    if library.is_empty() {
        return Err(if snapshot.route_downloads {
            "ライブラリのフォルダを選ぶと移せます".into()
        } else {
            "ダウンロードの自動整理はオフです。ライブラリのフォルダを選ぶと移せます".into()
        });
    }
    library_probe
        .get_or_insert_with(|| {
            match crate::library_files::probe_path(
                Path::new(library),
                crate::library_files::PROBE_TIMEOUT,
            ) {
                crate::library_files::Probe::Present => Ok(()),
                crate::library_files::Probe::Absent => {
                    Err("ライブラリのフォルダが見つかりません".into())
                }
                crate::library_files::Probe::Unreachable => {
                    Err("ライブラリのフォルダに届きません。接続を確認してからもう一度".into())
                }
            }
        })
        .clone()?;
    Ok(if snapshot.route_downloads {
        STAGED_READY_NOTE.to_string()
    } else {
        STAGED_ROUTE_OFF_NOTE.to_string()
    })
}

pub(crate) fn require_download(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
) -> Result<(), String> {
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let filename = crate::library_files::safe_filename(filename)
        .ok_or_else(|| "ファイル名を読めません".to_string())?;
    let found: Option<String> = connection
        .query_row(
            "SELECT filename FROM product_files
             WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
            params![booth_id, variation, filename],
            |row| row.get(0),
        )
        .optional()
        .sql()?;
    if found.is_none() {
        return Err("ダウンロード項目がありません".into());
    }
    Ok(())
}

pub(crate) fn local_source_for(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
) -> Result<std::path::PathBuf, String> {
    require_download(connection, booth_id, variation, filename)?;
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let filename = crate::library_files::safe_filename(filename).unwrap();
    let stored: Option<String> = connection
        .query_row(
            "SELECT local_path FROM product_files
             WHERE booth_id = ?1 AND variation = ?2 AND filename = ?3",
            params![booth_id, variation, filename],
            |row| row.get(0),
        )
        .optional()
        .sql()?
        .flatten();
    if let Some(path) = stored.filter(|path| !path.is_empty()) {
        return Ok(std::path::PathBuf::from(path));
    }
    let scanned: Option<String> = connection
        .query_row(
            "SELECT path FROM local_files
             WHERE linked_product_id = ?1 AND filename = ?2 AND is_dir = 0
             LIMIT 1",
            params![booth_id, filename],
            |row| row.get(0),
        )
        .optional()
        .sql()?;
    scanned
        .map(std::path::PathBuf::from)
        .ok_or_else(|| "ローカルにファイルがありません".into())
}

pub(crate) fn remember_file_size(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    filename: &str,
    size: u64,
) -> Result<(), String> {
    let variation = crate::library_files::clean_variation(variation).unwrap_or_default();
    let filename = crate::library_files::safe_filename(filename)
        .ok_or_else(|| "ファイル名を読めません".to_string())?;
    connection
        .execute(
            "UPDATE product_files SET size_bytes = ?1
             WHERE booth_id = ?2 AND variation = ?3 AND filename = ?4",
            params![size as i64, booth_id, variation, filename],
        )
        .sql()?;
    Ok(())
}

pub(crate) fn note_downloaded_file(
    connection: &Connection,
    booth_id: &str,
    variation: &str,
    _filename: &str,
    path: &std::path::Path,
) -> Result<(), String> {
    let size = std::fs::metadata(path).ok().map(|meta| meta.len());
    record_placed_download(connection, booth_id, variation, path, size)
}

pub(super) fn booth_id_from_url(url: &str) -> Option<String> {
    let start = url.find("/items/")?;
    let rest = &url[start + "/items/".len()..];
    let id: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
    if crate::library_files::valid_booth_id(&id) {
        Some(id)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ClearDownloads;
    impl Drop for ClearDownloads {
        fn drop(&mut self) {
            crate::library_files::set_test_downloads(None);
        }
    }

    #[test]
    fn only_asset_files_leave_the_staging_folder() {
        let root = tempfile::tempdir().unwrap();
        let root =
            crate::library_files::without_verbatim_prefix(&root.path().canonicalize().unwrap());
        let downloads = root.join("Downloads");
        let library = root.join("library");
        let staging = downloads.join("VRCLibMan").join("818181");
        std::fs::create_dir_all(&staging).unwrap();
        std::fs::create_dir_all(&library).unwrap();
        let _clear = ClearDownloads;
        crate::library_files::set_test_downloads(Some(downloads.clone()));
        let mut connection = open_memory().unwrap();
        update_settings(
            &connection,
            &crate::model::SettingsPatch {
                library_folder: Some(library.display().to_string()),
                route_downloads: Some(true),
                ..Default::default()
            },
        )
        .unwrap();

        for name in ["run.exe", "page.html", "notes.txt", "body.zip.lnk", "noext"] {
            let staged = staging.join(name);
            std::fs::write(&staged, b"MZ not an asset").unwrap();
            let err = route_staged_download(&mut connection, &staged, true).unwrap_err();
            assert!(err.contains("アセットのファイルだけ"), "{name}: {err}");
            assert!(staged.exists(), "{name} stays where it was");
            assert!(!library.join("818181").join(name).exists(), "{name}");
        }
        assert!(product_by_id(&connection, "818181").unwrap().is_none());
        // The direct move refuses the same files.
        let err = crate::library_files::place_into_library(
            &staging.join("run.exe"),
            Some(&library),
            "818181",
        )
        .unwrap_err();
        assert!(err.contains("アセットのファイルだけ"), "{err}");

        let package = staging.join("body.unitypackage");
        std::fs::write(&package, b"package").unwrap();
        route_staged_download(&mut connection, &package, true).unwrap();
        assert!(!package.exists());
        assert!(library.join("818181").join("body.unitypackage").is_file());
    }
}
