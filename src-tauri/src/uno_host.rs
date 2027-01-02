//! Private, inherited stdio channel for the Uno desktop process. No generic
//! invoke, webview, browser cookie transfer or arbitrary database path.
use super::*;
use crate::commands as api;
use libmanor_domain::purchases as purchase_history;
use libmanor_host::receiver::{Link, STOPPED};
use libmanor_host::{Events, Signal, TransferCancellation, send};
use local_import::DesktopReceiver as Receivers;
use serde_json::{Value, json};
use std::path::PathBuf;
use tauri::AppHandle;

pub(crate) struct Desktop;
struct Trial;
mod agents;
pub(crate) mod bundle;
#[cfg(test)]
mod domain_tests;
pub(crate) mod editor;
mod extension;
pub(crate) mod index_projects;
mod inspection_settings;
mod library_source;
mod owned;
mod package_check;
mod pictures;
mod preview;
mod startup;
mod sync;

pub(crate) fn open_pending() {
    send(json!({"open":true}));
}

fn database(state: &AppState) -> Result<std::sync::MutexGuard<'_, rusqlite::Connection>, String> {
    state
        .db
        .lock()
        .map_err(|_| "ライブラリを読み取れません。".into())
}

fn product_categories() -> Value {
    use crate::model::Category::*;
    let categories = [
        (Avatar, "アバター"),
        (Outfit, "衣装"),
        (Hair, "髪"),
        (Accessory, "アクセサリ"),
        (Texture, "テクスチャ"),
        (Gimmick, "ギミック"),
        (World, "ワールド"),
        (Other, "その他"),
    ];
    Value::Array(
        categories
            .into_iter()
            .map(|(category, label)| {
                let genres: Vec<_> = crate::genre::genres(category)
                    .iter()
                    .map(|(key, name)| json!({"key":key, "label":name}))
                    .collect();
                json!({"key":category.as_str(), "label":label, "genres":genres})
            })
            .collect(),
    )
}

fn start_receiver(app: &AppHandle) -> Result<(), String> {
    let result = local_import::start_desktop_receiver(app);
    *app.state::<AppState>()
        .receiver_error
        .lock()
        .map_err(|_| "接続状態を確認できません。")? = result.clone().err();
    result
}

fn release_idle_receiver(app: &AppHandle) {
    if app.state::<Receivers>().release_idle()
        && let Ok(mut error) = app.state::<AppState>().receiver_error.lock()
    {
        *error = Some(STOPPED.into());
    }
}

fn enable_extension(app: &AppHandle) -> Result<(), String> {
    start_receiver(app)?;
    app.state::<Receivers>().set(Link::Extension, true);
    Ok(())
}

fn set_unity_receiver(app: &AppHandle, enabled: bool) {
    app.state::<Receivers>().set(Link::Unity, enabled);
}

pub(crate) fn unity_listening(app: &AppHandle) -> bool {
    app.state::<Receivers>().enabled(Link::Unity)
}

pub(crate) fn allows_request(app: &AppHandle, path: &str) -> bool {
    // The 2.x app uses the existing settings and does not install this state.
    let Some(active) = app.try_state::<Receivers>() else {
        return true;
    };
    active.allows(path, || {
        (app.try_state::<Trial>().is_some(), local_history::supported())
    })
}

// Older desktop clients always classified after a JSON import. Validate the
// optional choice before writing anything, including for a malformed request.
fn json_extract_after(req: &Value) -> Result<bool, String> {
    match req.get("extractAfter") {
        None => Ok(true),
        Some(Value::Bool(enabled)) => Ok(*enabled),
        _ => Err("読み込み後の分類を選び直してください。".into()),
    }
}

#[cfg(test)]
#[test]
fn json_import_classification_choice() {
    assert_eq!(json_extract_after(&json!({})), Ok(true));
    for enabled in [false, true] {
        assert_eq!(json_extract_after(&json!({"extractAfter":enabled})), Ok(enabled));
    }
    for value in [json!(null), json!("false"), json!(1)] {
        assert!(json_extract_after(&json!({"extractAfter":value})).is_err());
    }
}

// The chooser's fallback to the OS association still requires a review.
// A filename click is only meaningful for one registered, local package.
fn file_name_request(req: &Value) -> bool {
    req["op"] == "inspect"
        && req["fileNameOpen"] == true
        && req["direct"] == true
        && req["useAssociation"] == true
        && req["target"].is_null()
        && req["id"].as_str().is_some_and(|id| !id.is_empty())
        && req["stamp"].as_str().is_some_and(|s| !s.is_empty())
        && req["entries"] == json!([""])
        && req["path"].as_str().is_some_and(|p| {
            std::path::Path::new(p)
                .extension()
                .is_some_and(|ext| ext.to_string_lossy().eq_ignore_ascii_case("unitypackage"))
        })
        && [
            "entry",
            "projectId",
            "librarySource",
            "remoteSource",
            "unlinked",
            "checkFolder",
            "reveal",
        ]
        .iter()
        .all(|key| req.get(key).is_none())
}

#[cfg(test)]
#[test]
fn only_an_explicit_single_product_file_can_use_the_association_shortcut() {
    let req = json!({
        "op":"inspect", "id":"42", "stamp":"current", "path":"Coat.UnityPackage",
        "entries":[""], "direct":true, "useAssociation":true, "fileNameOpen":true
    });
    assert!(file_name_request(&req));
    for (key, value) in [
        ("op", json!("inspectSet")),
        ("id", Value::Null),
        ("stamp", json!("")),
        ("path", json!("Coat.zip")),
        ("entries", json!(["Coat.unitypackage"])),
        ("entries", json!(["", ""])),
        ("entry", json!("")),
        ("target", json!({"window":"1","pid":2})),
        ("projectId", json!("p")),
        ("remoteSource", json!({})),
        ("librarySource", json!({})),
        ("unlinked", json!({})),
        ("useAssociation", json!(false)),
        ("direct", json!(false)),
        ("fileNameOpen", json!(false)),
    ] {
        let mut changed = req.clone();
        changed[key] = value;
        assert!(!file_name_request(&changed), "{key}");
    }
}

async fn execute(app: &AppHandle, root: &std::path::Path, req: Value) -> Result<Value, String> {
    let state = app.state::<AppState>();
    let text = |key: &str| {
        req[key]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| "操作に必要な情報がありません。".to_string())
    };
    let flag = |key: &str| req[key].as_bool().unwrap_or(false);
    let id = || text("id");
    let path = || text("path");
    let target = || {
        serde_json::from_value::<Option<unity_import::UnityTarget>>(req["target"].clone())
            .map_err(|_| "渡す先の Unity を確認してください。")
    };
    let launch_mode = || match req.get("useAssociation") {
        None | Some(Value::Bool(false)) => Ok("unity".to_string()),
        Some(Value::Bool(true)) if req["target"].is_null() => Ok("system".to_string()),
        _ => Err("渡す先の指定を確認してください。"),
    };
    let offset = || {
        req["offset"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .unwrap_or(0)
    };
    let op = text("op")?;
    if req.get("fileNameOpen").is_some() && !file_name_request(&req) {
        return Err("単体の Unity パッケージを選び直してください。".into());
    }
    if matches!(op.as_str(), "projectOpen" | "projectScan") {
        projects::require_visible_registration(&*database(&state)?, &id()?)?;
    }
    if req.get("librarySource").is_some() && !matches!(op.as_str(), "packages" | "inspect") {
        return Err("ファイルタブから選び直してください。".into());
    }
    if matches!(
        op.as_str(),
        "library" | "purchases" | "fetchFiles" | "giftPrices"
    ) && asset_updates::desktop::running()
    {
        return Err("アセットの更新確認を停止するか、終了後に読み込んでください。".into());
    }
    Ok(match op.as_str() {
        "pending" => {
            let route = state
                .extension_route
                .lock()
                .map_err(|_| "行き先を確認できません。")?
                .take();
            let unity = state
                .extension_unity_open
                .lock()
                .map_err(|_| "対象を確認できません。")?
                .take();
            json!({"route":route,"unity":unity})
        }
        "searchProducts" => json!(search::desktop_matches(root, &text("query")?)?),
        "instances" if flag("includeProjects") => {
            projects::destinations(
                app,
                req["boothId"].as_str(),
                flag("includeLaunchProjects"),
                projects::project_scope(&req)?,
            )
            .await
        }
        "instances" => json!(unity_import::running_instances()),
        "status" => extension::status(app, flag("connectionOnly"))?,
        "inspectionSettings" => inspection_settings::execute(app, &req)?,
        "routeDownloads" => extension::route(app, &state, &req)?,
        "mcpStatus" | "mcpSettings" | "mcpRenew" | "agentClients" | "agentConfig"
        | "agentSkill" => agents::execute(app, root, &op, &req)?,
        "classificationQueue" => json!(api::browser_auto_pending(app.state())?),
        "classificationOptions" => extension::options(&state, &id()?)?,
        "confirmClassification" => {
            let avatars: Option<Vec<String>> = serde_json::from_value(req["avatarIds"].clone())
                .map_err(|_| "対応アバターを確認してください。")?;
            db::confirm_pending_selection(
                &mut *database(&state)?,
                &id()?,
                &text("kind")?,
                &text("genre")?,
                avatars,
            )?;
            state.extension_bridge.notify_library_changed();
            Value::Null
        }
        "pairingCode" => extension::pairing_code(app)?,
        "connect" | "renew" => {
            enable_extension(app)?;
            let link = if op == "renew" {
                api::regenerate_extension_token(app.clone(), app.state())?
            } else {
                api::extension_link(app.state())?
            };
            json!({"code":link.token,"connected":state.extension_bridge.is_connected()})
        }
        "library" | "purchases" => {
            if op == "library" && !flag("full") && !extension::can_incremental(&*database(&state)?)?
            {
                return Err(
                    "前回の全件取得が完了していません。先に「全件を読み込む」を実行してください。"
                        .into(),
                );
            }
            if !state.extension_bridge.is_connected() {
                return Err("拡張機能が接続されていません。接続コードを確認し、Chrome または Edge で BOOTH を開いてください。".into());
            }
            if op == "library" {
                if flag("full") {
                    integration::clear_library_complete(&*database(&state)?)?;
                }
                json!(
                    api::import_booth_library(app.clone(), Some(!flag("full")), None, None).await?
                )
            } else {
                json!(api::import_booth_purchases(app.clone(), Some(flag("full")), None).await?)
            }
        }
        "productPreview" | "fetchProductPreview" => {
            preview::request(app, root, &state, &id()?, op == "fetchProductPreview")?
        }
        "adultImages" => preview::adult_images(app, &state, &req)?,
        "product" => {
            let (product, revision) = db::product_editor(&mut *database(&state)?, &id()?)?;
            let mut result = json!(product);
            result["revision"] = json!(revision);
            result["categories"] = product_categories();
            result
        }
        "productUpdate" => {
            let update = serde_json::from_value(req["update"].clone())
                .map_err(|_| "商品の編集内容を確認してください。")?;
            let revision = if flag("editClassification") {
                Some(text("revision")?)
            } else {
                None
            };
            if db::update_product_selection(&mut *database(&state)?, update, revision.as_deref())? {
                state.extension_bridge.notify_library_changed();
            }
            Value::Null
        }
        "markOwnedAvatar" => {
            // ProductEditDialog uses the catalog/linked body. The separate
            // manual registration flow below also creates an undo snapshot.
            let avatar_id = api::mark_owned_avatar(app.state(), id()?)?;
            state.extension_bridge.notify_library_changed();
            Value::String(avatar_id)
        }
        "owned" | "ownedManual" | "ownedRelease" | "ownedUndo" => {
            owned::run(app, &op, &id()?, &req)?
        }
        "avatar" => {
            let avatar = api::get_avatar(app.clone(), id()?).await?;
            let products: Vec<_> = avatar
                .owned_products
                .iter()
                .map(|product| {
                    // Match AvatarAssetsPanel without exposing local paths or
                    // scanning the configured share just to draw the heading.
                    let bytes = product
                        .downloads
                        .iter()
                        .filter_map(|file| file.size_bytes)
                        .chain(product.local_files.iter().map(|file| file.size))
                        .fold(0u64, u64::saturating_add);
                    json!({
                        "id":product.booth_id, "title":product.title,
                        "fileCount":product.downloads.len() + product.local_files.len(),
                        "fileBytes":bytes.min(i64::MAX as u64)
                    })
                })
                .collect();
            // The same ordered candidates as the React avatar detail. Only
            // send identities: aliases, file paths and URLs stay in the host.
            let other_outfit_ids: Vec<_> = avatar
                .unsupported_outfits
                .iter()
                .map(|item| item.booth_id.as_str())
                .collect();
            json!({"products":products, "otherOutfitIds":other_outfit_ids})
        }
        "knowledge" => json!(api::list_knowledge(app.state())?),
        "catalogInfo" => json!(api::catalog_info(app.state())?),
        "refreshAvatarCatalog" => {
            // The shared command owns the fixed source, size limit, progress
            // and library-changed event. Never accept a URL from the UI.
            let report = api::refresh_avatar_catalog(app.clone(), app.state()).await?;
            state.extension_bridge.notify_library_changed();
            json!(report)
        }
        "avatarReview" | "avatarDelete" | "avatarMerge" => {
            let id = id()?;
            let into = req.get("intoId").map(|_| text("intoId")).transpose()?;
            let mut conn = database(&state)?;
            if op == "avatarReview" {
                db::avatar_review(&conn, &id, into.as_deref())?
            } else {
                if !flag("confirmed") || (op == "avatarMerge") != into.is_some() {
                    return Err("対応表の変更内容を確認してください。".into());
                }
                db::change_reviewed_avatar(&mut conn, &id, into.as_deref(), &req["review"])?;
                pictures::prune_heroes(&conn, &state, root);
                drop(conn);
                state.extension_bridge.notify_library_changed();
                Value::Null
            }
        }
        "restoreSeed" => {
            if !flag("confirmed") {
                return Err("初期データの追加を確認してください。".into());
            }
            let added = api::restore_seed(app.state())?;
            state.extension_bridge.notify_library_changed();
            json!(added)
        }
        "avatarSave" => {
            let input = serde_json::from_value(req["avatar"].clone())
                .map_err(|_| "アバターの入力内容を確認してください。")?;
            json!(api::save_avatar(app.state(), input)?)
        }
        "bodySave" if req.get("membership").is_some() => {
            if req.get("body").is_some() {
                return Err("素体の編集とアバターの所属変更は別々に保存してください。".into());
            }
            let change = serde_json::from_value(req["membership"].clone())
                .map_err(|_| "アバターと共通素体を確認してください。")?;
            let mut conn = database(&state)?;
            let latest = db::change_body_membership(&mut conn, change)?;
            drop(conn);
            state.extension_bridge.notify_library_changed();
            json!(latest)
        }
        "bodySave" => {
            let input = serde_json::from_value(req["body"].clone())
                .map_err(|_| "共通素体の入力内容を確認してください。")?;
            json!(api::save_base_body(app.state(), input)?)
        }
        "bodyDelete" => {
            api::delete_base_body(app.state(), id()?)?;
            Value::Null
        }
        "resolve" => json!(api::reresolve(app.state())?),
        "installs" => json!(api::product_unity_installs(app.clone(), id()?).await?),
        "orders" => {
            let query = serde_json::from_value(req["query"].clone())
                .map_err(|_| "検索条件を確認してください。")?;
            let mut page = crate::purchases::extension_page(
                &*database(&state)?,
                &query,
                state.extension_bridge.purchase_walk_running(),
            )?;
            let mut thumbnails = std::collections::HashMap::new();
            for item in page.orders.iter_mut().flat_map(|order| &mut order.items) {
                item.thumbnail_url = None;
                item.thumbnail_path = if item.allow_cached_thumbnail {
                    thumbnails
                        .entry(item.booth_id.clone())
                        .or_insert_with(|| libmanor_core::purchase_thumbnail(root, &item.booth_id))
                        .clone()
                } else {
                    None
                };
            }
            json!(page)
        }
        "summary" => {
            let year = serde_json::from_value(req["year"].clone())
                .map_err(|_| "対象の年を確認してください。")?;
            json!(purchase_history::summary(
                &*database(&state)?,
                year,
                crate::received_gifts::running()
            )?)
        }
        "prices" => {
            let show = req["show"]
                .as_bool()
                .ok_or("金額の表示を選んでください。")?;
            purchase_history::set_show_prices(&*database(&state)?, show)?;
            Value::Null
        }
        "giftPrices" => {
            if !extension::listening(app) || !flag("confirmed") {
                return Err(
                    "拡張の受信を開始し、ギフトの価格を取得するか確認してください。".into(),
                );
            }
            let refresh = req["refresh"]
                .as_bool()
                .ok_or("価格の取得範囲を選んでください。")?;
            if !crate::purchases::show_prices(&*database(&state)?)? {
                return Err("購入履歴の金額表示をオンにしてください。".into());
            }
            if state.extension_bridge.library_walk_running()
                || state.extension_bridge.purchase_walk_running()
            {
                return Err("BOOTH の読み込みが終わってから確認してください。".into());
            }
            json!(crate::received_gifts::fetch(app, refresh).await?)
        }
        "labelCreate" => json!(purchase_history::create_label(&*database(&state)?, &text("name")?)?),
        "labelRename" | "labelDelete" => {
            let label = req["label"].as_i64().ok_or("ラベルを選んでください。")?;
            if op == "labelRename" {
                purchase_history::rename_label(&*database(&state)?, label, &text("name")?)?;
            } else {
                purchase_history::delete_label(&mut *database(&state)?, label)?;
            }
            Value::Null
        }
        "itemLabels" => {
            let item = req["item"].as_i64().ok_or("明細を選んでください。")?;
            let labels: Vec<i64> = serde_json::from_value(req["labels"].clone())
                .map_err(|_| "ラベルを選んでください。")?;
            purchase_history::set_item_labels(&mut *database(&state)?, item, &labels)?;
            Value::Null
        }
        "gift" => {
            let gift = match req.get("gift") {
                Some(Value::Bool(value)) => Some(*value),
                Some(Value::Null) => None,
                _ => return Err("ギフトの指定を確認してください。".into()),
            };
            purchase_history::set_gift_override(&*database(&state)?, &id()?, gift)?;
            Value::Null
        }
        "interval" => {
            api::set_booth_page_interval(
                app.state(),
                req["ms"].as_u64().ok_or("間隔を選択してください。")?,
            )?;
            Value::Null
        }
        "jsonPreview" => {
            let parsed = import_data::parse_export(&text("json")?)?;
            if parsed.products.is_empty() {
                return Err("商品が1件もありません。".into());
            }
            json!({"count":parsed.products.len(),"skipped":parsed.skipped,"warnings":parsed.warnings,
                "examples":parsed.products.iter().take(8).map(|p| &p.title).collect::<Vec<_>>()})
        }
        "json" => {
            let extract_after = json_extract_after(&req)?;
            let report = db::import_export_json(&mut *database(&state)?, &text("json")?)?;
            state.extension_bridge.notify_library_changed();
            // A failed classification does not roll back the imported rows.
            let (classification, notice) = if extract_after && (report.inserted > 0 || report.updated > 0) {
                match api::extract_products(app.clone(), "unclassified".into()).await {
                    Ok(result) => (Some(result), None),
                    Err(error) => (None, Some(error)),
                }
            } else {
                (None, None)
            };
            json!({"result":report,"notice":notice,"classification":classification})
        }
        "classify" | "classifyUndo" => {
            #[derive(Default)]
            struct Recent(Mutex<Option<db::ClassificationUndo>>);
            if app.try_state::<Recent>().is_none() {
                app.manage(Recent::default());
            }
            let recent = app.state::<Recent>();
            let mut previous = recent
                .0
                .lock()
                .map_err(|_| "直前の分類を確認できません。")?;
            let result = if op == "classifyUndo" {
                previous
                    .as_ref()
                    .ok_or("直前の分類変更だけを取り消せます。")?
                    .restore(&mut *database(&state)?, &id()?, &text("revision")?)?;
                *previous = None;
                Value::Null
            } else {
                let ids: Vec<String> = serde_json::from_value(req["ids"].clone())
                    .map_err(|_| "商品を選んでください。")?;
                let label: Option<String> = serde_json::from_value(req["genre"].clone())
                    .map_err(|_| "ジャンルを確認してください。")?;
                let target_kind = req
                    .get("targetKind")
                    .map(|value| value.as_str().ok_or("移動先の種類を確認してください。"))
                    .transpose()?;
                let can_undo = match req.get("canUndo") {
                    None => false,
                    Some(Value::Bool(flag)) => *flag,
                    _ => return Err("取り消しの指定を確認してください。".into()),
                };
                *previous = db::classify_selection(
                    &mut *database(&state)?,
                    &ids,
                    label.as_deref(),
                    target_kind,
                    can_undo,
                )?;
                if can_undo {
                    json!({"revision":previous.as_ref().map(|undo| &undo.revision)})
                } else {
                    Value::Null
                }
            };
            drop(previous);
            state.extension_bridge.notify_library_changed();
            result
        }
        "attachProduct" => {
            api::attach_product_to_avatar(app.state(), text("avatarId")?, id()?)?;
            state.extension_bridge.notify_library_changed();
            Value::Null
        }
        "avatarHeroImage" => pictures::avatar_image(&state, root, &id()?)?,
        "setDiff" => {
            let db = database(&state)?;
            db::asset_sets::desktop_diff(&db, &text("setId")?, &text("folderId")?)?
        }
        "setFork" | "setDetach" | "setSync" => {
            // Always supply the allowed tag ourselves. Cover paths, in particular,
            // must come from pictures::change, never from an arbitrary Action.
            let mut input = req.clone();
            input["type"] = json!(match op.as_str() {
                "setFork" => "fork",
                "setDetach" => "detach",
                "setSync" => "sync",
                _ => unreachable!(),
            });
            let action = serde_json::from_value(input)
                .map_err(|_| "派生フォルダの操作を確認してください。")?;
            db::asset_sets::apply_for_editor(&mut *database(&state)?, action, true)?;
            state.extension_bridge.notify_library_changed();
            Value::Null
        }
        "avatarHero" | "projectThumbnail" | "setCover" | "savedAvatarPortrait" => {
            pictures::change(app, root, id()?, &op, &req).await?;
            state.extension_bridge.notify_library_changed();
            Value::Null
        }
        "load" | "create" | "createEmpty" | "add" | "remove" | "rename" | "duplicate"
        | "delete" | "pin" | "pinGenre" | "setFolder" | "moveSetProduct" | "setProductFiles"
        | "copySetProduct" | "undoSetChange" => {
            let connection = database(&state)?;
            let products = db::load_snapshot(&connection)?;
            let remote_configured = !db::settings(&connection)?.remote_library_folder.is_empty();
            // Only expose the switch for this trial. Opening the library
            // must not scan the history registry or the Unity inventory.
            let trial_history_enabled = app.try_state::<Trial>().is_some()
                && local_history::enabled(&connection)?;
            let mut snapshot = libmanor_core::live(
                connection,
                root,
                req,
                &app.state::<libmanor_core::SetHistory>(),
            )?;
            view::attach_native_coverage(&products, &mut snapshot);
            snapshot["remoteConfigured"] = json!(remote_configured);
            snapshot["trialHistoryEnabled"] = json!(trial_history_enabled);
            if op != "load" {
                state.extension_bridge.notify_library_changed();
            } else if app.try_state::<Trial>().is_some() {
                // The profile has passed startup checks. Delay the first pass
                // so opening the library never waits for the Unity inventory.
                crate::unity_index_jobs::start_trial(app);
            }
            snapshot
        }
        "free" => {
            let id = files::free_url_id(&text("url")?)?;
            let mut conn = database(&state)?;
            let registered = db::native_register_free(&mut conn, &id)?;
            let kind = db::native_file_check(&conn, &id)?;
            json!({"id":id,"existing":registered,"kind":kind})
        }
        "fileCheck" => json!({"kind":db::native_file_check(&*database(&state)?, &id()?)?}),
        "fetchFiles" => {
            if !extension::listening(app) || !flag("confirmed") {
                return Err(
                    "配布ファイルの照会を開始する前に接続と対象を確認してください。".into(),
                );
            }
            let id = id()?;
            let kind = db::native_file_check(&*database(&state)?, &id)?;
            if req["kind"] != kind || !matches!(kind, "free" | "purchased") {
                return Err(
                    "商品の状態が変わりました。配布ファイルの一覧を開き直してください。".into(),
                );
            }
            let report = if kind == "purchased" {
                extension_bridge::fetch_purchased_files(app.clone(), id).await?
            } else {
                api::fetch_free_files(app.clone(), id).await?
            };
            json!(report)
        }
        "exclude" => {
            api::set_product_excluded(app.clone(), app.state(), id()?, flag("excluded"))?;
            Value::Null
        }
        "managed" => json!(api::list_managed_products(app.state())?),
        "productLink" => json!(api::product_library_link(app.state(), id()?)?),
        "classificationFeedback" => {
            Value::String(api::classification_feedback(app.state(), text("scope")?)?)
        }
        "saveClassificationFeedback" => {
            if !flag("confirmed") {
                return Err("保存先を確認してください。".into());
            }
            let body = api::classification_feedback(app.state(), text("scope")?)?;
            files::save_feedback(app, root, &path()?, &body)?;
            Value::Null
        }
        "reclassify" => {
            let target = match (req.get("target"), req.get("full")) {
                (Some(value), None) => value.as_str().ok_or("分類の対象を選んでください。")?,
                (None, Some(Value::Bool(true))) => "all",
                (None, None | Some(Value::Bool(false))) => "unclassified",
                _ => return Err("分類の対象を一つ選んでください。".into()),
            };
            json!(api::extract_products(app.clone(), target.into()).await?)
        }
        "thumbnails" => json!(api::cache_thumbnails(app.clone(), app.state()).await?),
        "runs" => json!(api::classification_log_runs(app.state(), offset(), 50)?),
        "entries" => json!(api::classification_log_entries(
            app.state(),
            req["run"].as_i64().ok_or("実行を選んでください。")?,
            offset(),
            50
        )?),
        "entrySearch" => json!(api::classification_log_search(
            app.state(),
            text("query")?,
            200
        )?),
        "unresolved" => json!(api::classification_unresolved_names(app.state())?),
        "undoEntry" => {
            api::undo_classification_entry_native(
                app.state(),
                req["entry"].as_i64().ok_or("記録を選んでください。")?,
            )?;
            state.extension_bridge.notify_library_changed();
            Value::Null
        }
        "updateHistory" => Value::Array(asset_updates::desktop::history(&*database(&state)?)?),
        "updateStatus" => json!(asset_updates::desktop::status(&*database(&state)?)?),
        "updateTargets" => {
            json!(asset_updates::desktop::configure(
                &mut *database(&state)?,
                &req
            )?)
        }
        "updates" => {
            if flag("stop") {
                if asset_updates::desktop::running() {
                    asset_updates::desktop::stop();
                    api::cancel_booth_library(app.state());
                }
                Value::Null
            } else {
                json!({"started":asset_updates::desktop::start(app, &req)?})
            }
        }
        "remote" => {
            if !flag("confirmed") {
                return Err("リモートライブラリの設定を確認してください。".into());
            }
            let folder = path()?.trim().to_string();
            let before = db::settings(&*database(&state)?)?;
            if req["previous"] != before.remote_library_folder {
                return Err("リモートの設定が変わりました。もう一度確認してください。".into());
            }
            if !folder.is_empty() {
                files::require_directory(&folder)?;
                files::validate_remote(app, root, &folder)?;
                remote_sync::validate_remote_folder(&folder, &before.library_folder)?;
            }
            let patch = model::SettingsPatch {
                remote_library_folder: Some(folder),
                remote_auto_sync: Some(false),
                ..Default::default()
            };
            db::update_settings(&*database(&state)?, &patch)?;
            Value::Null
        }
        "remoteHints" => files::remote_hints(app, root, &state, &req)?,
        "remoteFiles" => {
            let remote = db::settings(&*database(&state)?)?.remote_library_folder;
            if req["remote"] != remote || remote.is_empty() {
                return Err("リモートの設定をもう一度確認してください。".into());
            }
            let booth = id()?;
            let mut rows = files::remote_files(app, root, &state, &booth, &remote)?;
            if flag("includePackageEntries") {
                files::attach_package_entries(app, &booth, &mut rows);
            }
            json!(rows)
        }
        "push" | "pull" | "compareRemote" => {
            let settings = db::settings(&*database(&state)?)?;
            let remote = &settings.remote_library_folder;
            let library = &settings.library_folder;
            if !flag("confirmed")
                || req.get("overwrite").is_some()
                || req["remote"] != *remote
                || req["folder"] != *library
                || remote.is_empty()
                || library.is_empty()
            {
                return Err("コピー元とコピー先のフォルダをもう一度確認してください。".into());
            }
            files::require_directory(remote)?;
            files::require_directory(library)?;
            files::validate_remote(app, root, remote)?;
            files::validate_remote(app, root, library)?;
            remote_sync::validate_remote_folder(remote, library)?;
            let choice = files::verify_copy(&state, &req, op != "pull")?;
            if op == "compareRemote" {
                return Ok(json!({ "equal": files::compare_remote(&state, &req, choice).await? }));
            }
            let copy = if op == "push" {
                api::push_remote_file_native(
                    app.clone(),
                    id()?,
                    text("variation")?,
                    text("file")?,
                    Some(false),
                )
                .await?
            } else {
                api::pull_remote_file_native(
                    app.clone(),
                    id()?,
                    text("variation")?,
                    text("file")?,
                    Some(false),
                )
                .await?
            };
            json!(copy)
        }
        "staged" => json!(api::list_staged_downloads(app.clone()).await?),
        "moveStaged" => {
            let folder = db::settings(&*database(&state)?)?.library_folder;
            if req["confirmed"] != true || folder.is_empty() || req["folder"] != folder {
                return Err(
                    "整理先のフォルダーと移動するファイルをもう一度確認してください。".into(),
                );
            }
            api::route_staged_download_native(app.clone(), app.state(), path()?)?;
            Value::Null
        }
        "folder" => {
            let folder = path()?;
            let recovery = req.get("unitySource");
            if recovery.is_some()
                && (app.try_state::<Trial>().is_none()
                    || !flag("confirmed")
                    || !files::local_unity_path(&folder))
            {
                return Err("試用版で使うローカルの保存先を選んでください。".into());
            }
            files::validate_remote(app, root, &folder)?;
            if !std::path::Path::new(&folder).is_absolute()
                || !std::path::Path::new(&folder).is_dir()
            {
                return Err("保存先を確認してください。".into());
            }
            if let Some(source) = recovery {
                files::verify_unity_folder(&state, source, &folder)?;
            }
            let connection = database(&state)?;
            let before = db::settings(&connection)?;
            if recovery.is_some() && !files::no_library(&before) {
                return Err("保存先はすでに設定されています。設定で確認してください。".into());
            }
            let changed = before.library_folder != folder && app.try_state::<Trial>().is_some();
            let patch = model::SettingsPatch {
                library_folder: Some(folder),
                route_downloads: changed.then_some(false),
                ..Default::default()
            };
            let saved = db::update_settings(&connection, &patch)?;
            drop(connection);
            if before.route_downloads != saved.route_downloads {
                state.extension_bridge.notify_route_changed();
            }
            json!({"routeDisabled":before.route_downloads && !saved.route_downloads})
        }
        "scan" => {
            let folder = db::settings(&*database(&state)?)?.library_folder;
            if folder.is_empty() {
                return Err("先に保存先を指定してください。".into());
            }
            json!(api::scan_library(app.clone(), app.state(), folder).await?)
        }
        "previewFiles" => json!(api::preview_existing_import_native(app.clone(), path()?).await?),
        "registerFiles" | "moveFiles" => {
            let receipts = flag("placementReceipts") && (op == "moveFiles" || flag("copy"));
            let selected = serde_json::from_value(req["selections"].clone())
                .map_err(|_| "ファイルを選択してください。")?;
            let source = path()?;
            let (mode, destination) = if op == "moveFiles" {
                if !flag("confirmed") || flag("copy") {
                    return Err("移動するファイルと保存先を確認してください。".into());
                }
                let folder = text("folder")?;
                for dir in [&source, &folder] {
                    if !files::local_unity_path(dir) {
                        return Err("移動には PC 上のフォルダを選んでください。".into());
                    }
                    files::validate_remote(app, root, dir)?;
                    files::require_directory(dir)?;
                }
                (existing_import::Mode::Move, Some(folder))
            } else if flag("copy") {
                let folder = if receipts {
                    let folder = text("folder")?;
                    if !files::local_unity_path(&folder) {
                        return Err("コピー先には PC 上のフォルダを選んでください。".into());
                    }
                    files::validate_remote(app, root, &folder)?;
                    files::require_directory(&folder)?;
                    Some(folder)
                } else {
                    None
                };
                (existing_import::Mode::Copy, folder)
            } else {
                (existing_import::Mode::Register, None)
            };
            let report =
                api::register_existing_import_native(app.clone(), source, selected, mode, destination)
                    .await?;
            let mut response = json!(report);
            if receipts {
                response["placements"] = json!(report.placements);
            }
            response
        }
        "unlinked" => json!(api::list_unlinked_files(app.state(), offset(), 100)?),
        "link" => {
            api::link_file_native(app.clone(), app.state(), path()?, Some(id()?))?;
            Value::Null
        }
        "local" => {
            let file = path()?;
            if req.get("unlinked").is_some() {
                files::verify_unlinked(&state, &req, &file)?;
            } else {
                files::verify(&state, &req, &file)?;
            }
            if flag("reveal") {
                if text("stamp")?.is_empty()
                    || !db::is_known_local_path(&*database(&state)?, &file)?
                {
                    return Err("保存場所が変わりました。ファイルを選び直してください。".into());
                }
                tokio::task::spawn_blocking(move || tauri_plugin_opener::reveal_item_in_dir(file))
                    .await
                    .map_err(|_| "保存先を確認できませんでした。")?
                    .map_err(|_| "保存先のフォルダーを開けませんでした。")?;
            } else {
                api::open_local_path_native(app.clone(), file).await?;
            }
            Value::Null
        }
        "files" => {
            let booth = id()?;
            let mut rows = files::list(&state, &booth)?;
            if flag("includePackageEntries") {
                files::attach_package_entries(app, &booth, &mut rows);
            }
            json!(rows)
        }
        "productFolders" => json!(files::product_folders(&state, &id()?)?),
        "directory" => {
            let listing = api::list_directory(app.clone(), path()?).await?;
            library_source::directory(&state, listing)
        }
        "zipEntries" => {
            let file = path()?;
            let listing = api::list_zip_entries(app.clone(), file.clone()).await?;
            library_source::archive(&state, &file, listing)
        }
        "revealPath" => {
            // Selecting an item in Explorer never authorizes launching it. Opening
            // a registered product file still goes through the stamped local route.
            let requested = crate::file_browser::requested_path(&path()?, "")?;
            tokio::task::spawn_blocking(move || {
                let resolved = crate::file_browser::resolve(&requested)?;
                if resolved.file_name().is_none() {
                    return Err("この場所には親フォルダがありません。".to_string());
                }
                tauri_plugin_opener::reveal_item_in_dir(resolved)
                    .map_err(|_| "フォルダを表示できませんでした。".to_string())
            })
            .await
            .map_err(|_| "選択した場所を確認できませんでした。")??;
            Value::Null
        }
        "download" => {
            extension::check_download(&state, &req)?;
            let file_id = text("downloadId")?;
            let filename = text("file")?;
            let variation = text("variation")?;
            let rows = files::list(&state, &id()?)?;
            if file_id.is_empty()
                || rows
                    .iter()
                    .any(|f| f.download_id == file_id && !f.path.is_empty())
                || (flag("retry")
                    && (rows.iter().filter(|f| f.download_id == file_id).count() != 1
                        || rows.iter().any(|f| f.download_id == file_id && f.saved)))
                || !rows.iter().any(|f| {
                    f.file == filename
                        && f.supported
                        && f.download_id == file_id
                        && f.variation == variation
                        && f.path.is_empty()
                })
            {
                return Err("配布情報が変わりました。一覧を更新してください。".into());
            }
            // A copied 2.x profile can still have builtin_browser enabled.
            // Windows trials only support the authenticated extension.
            crate::extension_bridge::download_one_file(
                app.clone(),
                id()?,
                variation,
                filename,
                Some(file_id),
                crate::extension_bridge::DownloadSource::Screen,
            )
            .await?;
            Value::Null
        }
        "editorStatus" | "editorEnable" | "editorInstall" | "editorPlan" | "editorApply"
        | "editorRenew" | "editorAutoThumb" | "editorDrafts" | "editorDismiss" | "editorCreate"
        | "editorCapture" => editor::execute(app, root, &op, &req).await?,
        "savedAvatars" | "savedAvatarInspect" | "savedAvatarPrepare" => {
            let app = app.clone();
            let id = id()?;
            let key = req["key"].as_str().unwrap_or_default().to_owned();
            tokio::task::spawn_blocking(move || {
                let project = projects::avatar_project(&app, &id)?;
                Ok::<Value, String>(match op.as_str() {
                    "savedAvatars" => json!(saved_avatar::list(&app, project)?),
                    "savedAvatarInspect" => json!(saved_avatar::inspect(&app, project, &key)?),
                    "savedAvatarPrepare" => {
                        let review = saved_avatar::prepare(&app, project, &key)?;
                        json!(app.state::<avatar_set::Inbox>().saved_draft(&review)?)
                    }
                    _ => unreachable!(),
                })
            })
            .await
            .map_err(|_| "改変アバターを確認できませんでした。".to_string())??
        }
        "savedAvatarDismiss" => {
            let inbox = app.state::<avatar_set::Inbox>();
            let id = id()?;
            inbox.saved_draft(&id)?;
            inbox.dismiss(&id)?;
            Value::Null
        }
        "savedAvatarCreate" => {
            let app = app.clone();
            let selection = serde_json::from_value(req["selection"].clone())
                .map_err(|_| "保存する商品と使用ツールを確認してください。")?;
            let change =
                tokio::task::spawn_blocking(move || avatar_set::create_saved(&app, selection))
                    .await
                    .map_err(|_| "マイセットを保存できませんでした。".to_string())??;
            state.extension_bridge.notify_library_changed();
            json!({"id":change.id})
        }
        // Background events must not trigger another discovery pass, probe
        // an editor, or replace the current project list.
        "projects" if flag("countsOnly") => {
            let counts = crate::unity_index_jobs::read(
                app,
                crate::unity_index_store::project_installed_counts,
            )?;
            json!({"counts":counts})
        }
        "projects" => projects::list(app, api::unity_projects(app.clone()).await?).await,
        "projectSyncStatus" => {
            let selected = if req["id"].is_null() {
                None
            } else {
                Some(id()?)
            };
            projects::sync_status(app, selected).await?
        }
        "projectAdd" => {
            projects::list(
                app,
                api::add_unity_project_native(app.clone(), path()?).await?,
            )
            .await
        }
        "projectRemove" => {
            projects::list(
                app,
                api::remove_unity_project_native(app.clone(), id()?).await?,
            )
            .await
        }
        "projectHide" => {
            projects::list(
                app,
                api::set_unity_project_hidden_native(app.clone(), id()?, flag("hidden")).await?,
            )
            .await
        }
        "projectAvatar" => {
            projects::list(
                app,
                api::link_unity_project_avatar_native(
                    app.clone(),
                    id()?,
                    text("avatarId")?,
                    flag("linked"),
                )
                .await?,
            )
            .await
        }
        "projectOpen" => json!(api::open_unity_project_native(app.clone(), id()?).await?),
        "projectScan" => {
            projects::scan(app, id()?, req["force"].as_bool().unwrap_or(true), &req).await?
        }
        "projectContents" => projects::contents(app, id()?, flag("suggestions")).await?,
        "hiddenProjectContents" => projects::hidden_contents(app, &req).await?,
        "projectNeeds" => projects::needs(app, id()?, text("boothId")?).await?,
        "historyWork" => history::work::execute(app, root, &req).await?,
        "syncWork" => sync::execute(app, &req).await?,
        "projectHistory" => {
            let trial = flag("trialHistory").then_some(root);
            history::page(
                app,
                id()?,
                flag("backups"),
                offset(),
                &req["compare"],
                trial,
            )
            .await?
        }
        "editors" => json!(api::unity_editors(app.clone()).await?),
        "editor" => json!(api::set_unity_editor_native(app.clone(), path()?).await?),
        "inspectionSummaries" => {
            let paths = serde_json::from_value::<Vec<String>>(req["paths"].clone())
                .map_err(|_| "検査するファイルを確認してください。")?;
            let app = app.clone();
            json!(
                tokio::task::spawn_blocking(move || {
                    unity_handoff::cache::summaries(&app, paths)
                })
                .await
                .map_err(|_| "静的検査の要約を取得できません。")??
            )
        }
        "inspectionDetails" => {
            let file = path()?;
            let request = req
                .get("requestId")
                .map(|_| text("requestId"))
                .transpose()?;
            let baseline = req.get("baseline").map(|_| text("baseline")).transpose()?;
            if let Some(key) = &baseline
                && (key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err("検査の比較元を選び直してください。".into());
            }
            let app = app.clone();
            json!(
                tokio::task::spawn_blocking(move || {
                    unity_handoff::cache::details(&app, file, request, baseline)
                })
                .await
                .map_err(|_| "静的検査の記録を確認できません。")??
            )
        }
        "packages" => {
            let file = path()?;
            if req.get("librarySource").is_some() {
                let list = library_source::packages(app, root, &state, &req, &file, None).await?;
                let mut result = json!(list);
                result["stamp"] = req["stamp"].clone();
                return Ok(result);
            }
            if req.get("unlinked").is_some() {
                let stamp = files::verify_unlinked(&state, &req, &file)?;
                let list = api::unity_packages(app.clone(), file, None).await?;
                if list.kind != "package"
                    || list.truncated
                    || list.packages.len() != 1
                    || !list.packages[0].entry.is_empty()
                {
                    return Err("単体の Unity パッケージを選び直してください。".into());
                }
                let mut result = json!(list);
                result["stamp"] = json!(stamp);
                return Ok(result);
            }
            let project = projects::project_scope(&req)?;
            let stamp = files::verify_unity(app, root, &state, &req, &file)?;
            if flag("checkFolder")
                && app.try_state::<Trial>().is_some()
                && req.get("remoteSource").is_none()
                && req["stamp"] == stamp
                && files::local_unity_path(&file)
                && files::no_library(&db::settings(&*database(&state)?)?)
            {
                return Ok(json!({"needsFolder":true}));
            }
            let booth = id()?;
            let list = api::unity_packages(app.clone(), file, Some(booth.clone())).await?;
            let mut result = json!(list);
            if let Some(project) = project
                && let Some((time, hints)) =
                    projects::archive_hints(app, project, booth, list, stamp.clone()).await
            {
                result["projectId"] = json!(project);
                result["scannedAt"] = json!(time);
                for (index, hint) in hints.into_iter().enumerate() {
                    if let Some(verdict) = hint {
                        result["packages"][index]["projectVerdict"] = verdict;
                    }
                }
            }
            result["stamp"] = json!(stamp);
            result
        }
        "setImportPlan" => {
            let app = app.clone();
            let set_id = text("setId")?;
            let target = target()?;
            json!(
                tokio::task::spawn_blocking(move || {
                    asset_set_import::plan_blocking(&app, &set_id, target.as_ref())
                })
                .await
                .map_err(|_| "セットの候補を確認できません。")??
            )
        }
        "packageCheck" => package_check::execute(app, root, req).await?,
        "inspectSet" => {
            let project = projects::inspection_scope(&req)?;
            let expected_project = project.map(str::to_owned);
            let handle = app.clone();
            let set_id = text("setId")?;
            let target = target()?;
            let request_id = text("requestId")?;
            let request = request_id.clone();
            let selected: Vec<asset_set_import::AssetSetImportSelection> =
                serde_json::from_value(req["files"].clone())
                    .map_err(|_| "セットのファイルを選び直してください。")?;
            let (review, files) = tokio::task::spawn_blocking(move || {
                asset_set_import::prepare_blocking(
                    &handle,
                    &set_id,
                    target,
                    request,
                    selected.clone(),
                    expected_project.as_deref(),
                )
                .map(|review| (review, selected))
            })
            .await
            .map_err(|_| "セットのファイルを検査できません。")??;
            desktop_review(
                app,
                review,
                files.into(),
                flag("direct"),
                project,
                request_id,
            )
            .await?
        }
        "inspect" => {
            let file = path()?;
            let project = projects::inspection_scope(&req)?;
            let entries: Vec<String> = if let Some(entries) = req.get("entries") {
                serde_json::from_value(entries.clone())
                    .map_err(|_| "パッケージを選び直してください。")?
            } else {
                vec![text("entry")?]
            };
            if entries.is_empty()
                || entries
                    .iter()
                    .collect::<std::collections::HashSet<_>>()
                    .len()
                    != entries.len()
            {
                return Err("パッケージを重複しないように選んでください。".into());
            }
            let mut direct = flag("direct") && !flag("useAssociation");
            let item_id = if req.get("librarySource").is_some() {
                let list = library_source::packages(app, root, &state, &req, &file, Some(&entries))
                    .await?;
                direct &= matches!(list.kind, "package" | "zip") && files::local_unity_path(&file);
                None
            } else if req.get("unlinked").is_some() {
                files::verify_unlinked(&state, &req, &file)?;
                None
            } else if flag("fileNameOpen") {
                direct = files::file_name_direct(app, &state, &req, &file)?;
                Some(id()?)
            } else {
                files::verify_unity(app, root, &state, &req, &file)?;
                Some(id()?)
            };
            let request_id = text("requestId")?;
            let review = api::prepare_unity_packages_native(
                app.clone(),
                file.clone(),
                entries.clone(),
                item_id.clone(),
                launch_mode()?,
                target()?,
                request_id.clone(),
                project.map(str::to_owned),
            )
            .await?;
            let sources = if let Some(booth_id) = item_id {
                vec![asset_set_import::AssetSetImportSelection {
                    booth_id,
                    path: file,
                    entries,
                }]
                .into()
            } else if direct && req.get("librarySource").is_some() {
                projects::DependencySources::Library {
                    path: file,
                    entries,
                }
            } else {
                Vec::new().into()
            };
            desktop_review(app, review, sources, direct, project, request_id).await?
        }
        "importStatus" => {
            let next = serde_json::from_value(req["nextIndex"].clone())
                .map_err(|_| "次のパッケージを確認できません。")?;
            json!(
                app.state::<unity_handoff::Registry>()
                    .import_status(&id()?, next)?
            )
        }
        "cancelReview" => {
            api::cancel_unity_packages_native(app.clone(), text("requestId")?).await?;
            Value::Null
        }
        "launch" => {
            let indices = if let Some(indices) = req.get("indices") {
                serde_json::from_value(indices.clone())
                    .map_err(|_| "パッケージを選び直してください。")?
            } else {
                vec![
                    serde_json::from_value(req["index"].clone())
                        .map_err(|_| "パッケージを選択してください。")?,
                ]
            };
            let operation = id()?;
            let confirmed = flag("confirmed");
            if !confirmed
                && (req["confirmed"] != false
                    || !app
                        .state::<unity_handoff::Registry>()
                        .permits_direct_desktop(&operation, &indices))
            {
                return Err("検査結果を確認してから渡してください。".into());
            }
            json!(
                api::launch_unity_packages_native(
                    app.clone(),
                    operation,
                    indices,
                    confirmed,
                    launch_mode()?,
                    target()?
                )
                .await?
            )
        }
        _ => return Err("未対応のライブラリ操作です。".into()),
    })
}

async fn desktop_review(
    app: &AppHandle,
    review: unity_handoff::Review,
    files: projects::DependencySources,
    direct: bool,
    project: Option<&str>,
    request_id: String,
) -> Result<Value, String> {
    // Both import routes must reject a mismatched or now hidden project
    // before granting direct handoff or exposing the review to the UI.
    if let Some(expected) = project {
        let checked = database(&app.state::<AppState>()).and_then(|db| {
            projects::check_destination(&db, expected, review.destination_project.as_deref())
        });
        if let Err(error) = checked {
            api::cancel_unity_packages_native(app.clone(), request_id).await?;
            return Err(error);
        }
    }
    let mut result = json!(review);
    result["destinationLabel"] = json!(review.destination_label);
    result["destinationProjectId"] = json!(review.destination_project);
    result["expiresAtMs"] = json!(review.expires_at_ms);
    if let (Some(project), projects::DependencySources::Products(products)) =
        (review.destination_project.as_deref(), &files)
    {
        projects::delivery::annotate(&mut result, project, products, &review.source_stamps);
    }
    let hints = projects::dependencies(app, review.destination_project, files).await;
    let auto = direct
        && projects::no_dependency_warning(&hints)
        && result["operationId"].as_str().is_some_and(|id| {
            app.state::<unity_handoff::Registry>()
                .offer_direct_desktop(id)
        });
    result["directHandoff"] = json!(auto);
    result["dependencies"] = hints;
    Ok(result)
}

// Tests get a newly allocated, private directory. No path comes from the pipe.
#[cfg(debug_assertions)]
pub(crate) fn isolated_root(trial: bool) -> std::io::Result<Option<PathBuf>> {
    if let Some(name) = std::env::var_os("LIBMANOR_UNO_TEST_NAME") {
        let name = name.to_string_lossy();
        if !name.starts_with("LibManor-Uno-")
            || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        {
            return Err(std::io::Error::other("確認用の保存先を指定してください。"));
        }
        let dir = std::env::temp_dir().join(name.as_ref());
        let meta = std::fs::symlink_metadata(&dir)?;
        if !meta.is_dir() || meta.is_symlink() {
            return Err(std::io::Error::other("確認用の保存先を確認してください。"));
        }
        return Ok(Some(if trial {
            dir.join("trial").join("uno-live")
        } else {
            dir.join("uno-live")
        }));
    }
    Ok(None)
}

#[cfg(debug_assertions)]
pub(crate) fn isolated_unity_cache(app: &AppHandle) -> std::io::Result<Option<PathBuf>> {
    if app.try_state::<Desktop>().is_none() {
        return Ok(None);
    }
    Ok(isolated_root(app.try_state::<Trial>().is_some())?.map(|root| root.join("unity-cache")))
}

fn storage(app: &AppHandle) -> std::io::Result<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(root) = isolated_root(app.try_state::<Trial>().is_some())? {
        return Ok(root);
    }
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(std::io::Error::other)?
        .join("uno-live"))
}

mod files;
pub(crate) mod history;
#[cfg(all(windows, feature = "experimental-local-history"))]
pub(crate) use history::work::registration as trial_history_registration;
pub(crate) mod projects;

fn initialize(app: &AppHandle, root: &std::path::Path) -> Result<(), String> {
    let thumbs = root.join("thumbs");
    let previews = root.join("previews");
    let hero = root.join("hero_images");
    let projects = root.join("project_thumbs");
    for dir in [&thumbs, &previews, &hero, &projects] {
        std::fs::create_dir_all(dir).map_err(|_| "画像の保存先を作成できません。")?;
    }
    let path = root.join("library.sqlite");
    if root.is_symlink() || path.is_symlink() {
        return Err("開発用の保存先を確認してください。".into());
    }
    let mut connection = db::open(&path)
        .map_err(|_| "ライブラリを開けません。保存先とデータ形式を確認してください。")?;
    pictures::prune_covers(&connection, &hero);
    agents::reset(&mut connection, root)?;
    editor::reset(&mut connection, root)?;
    app.manage(editor::OpenRoute::default());
    app.manage(Receivers::default());
    app.manage(preview::Job::default());
    integration::set_mode(&mut connection, "extension")?;
    app.manage(Desktop);
    app.manage(sync::Session::default());
    local_history::setup_desktop(app, root);
    app.manage(libmanor_core::SetHistory::default());
    app.manage(unity_handoff::Registry::default());
    app.manage(avatar_set::Inbox::default());
    app.manage(avatar_portrait::Registry::default());
    app.manage(unity_handoff::cache::Manual::default());
    app.manage(AppState {
        db: Mutex::new(connection),
        cancel_extract: AtomicBool::new(false),
        extract_running: Arc::new(AtomicBool::new(false)),
        thumbs_dir: thumbs,
        previews_dir: previews,
        hero_images_dir: hero,
        project_thumbs_dir: projects,
        receiver_error: Mutex::new(Some(STOPPED.into())),
        import_guard: Mutex::new(local_import::ImportGuard::default()),
        background_mode: AtomicBool::new(false),
        staged_left: Mutex::new(Vec::new()),
        extension_route: Mutex::new(None),
        extension_unity_open: Mutex::new(None),
        extension_bridge: extension_bridge::ExtensionBridge::new(),
    });
    if app.try_state::<Trial>().is_some() {
        // A missing or damaged extension must not prevent opening the library.
        let _ = bundle::refresh(root);
        local_history::maybe_start_watcher(app);
    }

    Ok(())
}

fn cancel(app: &AppHandle) {
    if app.try_state::<AppState>().is_some() {
        api::cancel_booth_library(app.state());
        api::cancel_booth_purchases(app.state());
        api::cancel_extract(app.state());
    }
}

fn shutdown_links(app: &AppHandle, root: &std::path::Path) {
    if app.try_state::<AppState>().is_none() {
        return;
    }
    crate::unity_index_jobs::stop_trial(app);
    preview::cancel(app);
    asset_updates::desktop::stop();
    sync::shutdown(app);
    agents::shutdown(app, root);
    editor::shutdown(app, root);
    app.state::<Receivers>().set(Link::Extension, false);
    release_idle_receiver(app);
}

// Keep the profile lease through a refused close and the final reply.
struct DesktopWorker {
    app: AppHandle,
    runtime: tokio::runtime::Handle,
    root: PathBuf,
    session: Option<startup::Session>,
}

impl libmanor_host::Worker for DesktopWorker {
    fn dispatch(&mut self, request: Value) -> Result<Value, String> {
        let session = match self.session.as_mut() {
            Some(session) => session,
            None => self.session.insert(startup::Session::new(
                &self.app,
                &self.root,
                self.runtime.clone(),
            )?),
        };
        session.dispatch(&self.app, &self.root, request)
    }

    fn prepare_close(&self) -> Result<(), String> {
        sync::can_shutdown(&self.app)?;
        local_history::prepare_desktop_close(&self.app)
    }

    fn close(&self, graceful: bool) {
        shutdown_links(&self.app, &self.root);
        // Process exit skips SQLite destructors. Flush committed WAL pages
        // under the profile lease on a normal close. Never delete a WAL.
        if graceful
            && let Some(state) = self.app.try_state::<AppState>()
            && let Ok(connection) = state.db.lock()
        {
            let _ = connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        }
    }

    fn exit(&self) {
        self.app.exit(0);
    }
}

fn serve(
    app: AppHandle,
    root: PathBuf,
    runtime: tokio::runtime::Handle,
    events: Arc<Events>,
) {
    app.manage(TransferCancellation::default());
    let worker = app.clone();
    libmanor_host::serve(
        move || DesktopWorker {
            app: worker,
            runtime,
            root,
            session: None,
        },
        |signal| match signal {
            Signal::Extract(id) => {
                if let Some(state) = app.try_state::<AppState>() {
                    events.extracts.cancel(id, &state.extract_running, || {
                        api::cancel_extract(app.state())
                    });
                }
            }
            Signal::Transfer(id) => app.state::<TransferCancellation>().cancel(id),
            Signal::Inspection(id) => {
                if let Some(manual) = app.try_state::<unity_handoff::cache::Manual>() {
                    manual.cancel(id);
                }
            }
            Signal::History(id) => {
                if let Some(history) = app.try_state::<local_history::LocalHistoryState>() {
                    history.cancel_desktop_job(id);
                }
            }
            Signal::Review(id) => {
                if let Some(registry) = app.try_state::<unity_handoff::Registry>() {
                    registry.cancel_desktop_request(id);
                }
            }
            Signal::Cancel => cancel(&app),
            Signal::Disconnected => {
                app.state::<TransferCancellation>().disconnect();
                cancel(&app);
            }
        },
    );
}

// The published host's --mcp always targets the Windows trial. No fallback
// to a 2.x profile or to another library, even with a missing token.
pub fn relay(trial: bool) {
    #[cfg(debug_assertions)]
    match isolated_root(trial) {
        Ok(Some(root)) => {
            if let Some(port) = std::env::var("LIBMANOR_UNO_TEST_PORT")
                .ok()
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p > 0)
            {
                mcp_stdio::run_uno(root, port);
            }
            return;
        }
        Err(_) => return,
        Ok(None) => {}
    }
    #[cfg(windows)]
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base =
        std::env::var_os("HOME").map(|p| PathBuf::from(p).join("Library/Application Support"));
    #[cfg(target_os = "linux")]
    let base = dirs::data_local_dir();
    if let Some(base) = base.filter(|p| p.is_absolute()) {
        let root = base.join(profile(trial)).join("uno-live");
        mcp_stdio::run_uno(root, local_import::LOCAL_IMPORT_PORT);
    }
}

fn profile(trial: bool) -> &'static str {
    if trial {
        "app.libmanor.uno.trial"
    } else {
        "app.libmanor.uno.dev"
    }
}

pub fn run(trial: bool) {
    // The host owns the runtime until the process exits. Commands that still
    // use Tauri share it, including background work between stdin requests.
    let Ok(runtime) = libmanor_host::request_runtime() else {
        send(json!({"error":"バックグラウンド処理を開始できません。"}));
        return;
    };
    let handle = runtime.handle().clone();
    tauri::async_runtime::set(handle.clone());
    let mut context = context();
    context.config_mut().identifier = profile(trial).into();
    let _ = IDENTITY.set(identity(context.config()));
    let setup = move |app: &mut tauri::App| -> Result<(), Box<dyn std::error::Error>> {
        if trial {
            app.manage(Trial);
        }
        let root = storage(app.handle())?;
        let events = Arc::new(Events::default());
        app.manage(Arc::clone(&events));
        let desktop = app.handle().clone();
        std::thread::spawn(move || serve(desktop, root, handle, events));
        Ok(())
    };
    let result = tauri::Builder::default().setup(setup).build(context);
    match result {
        Ok(service) => service.run(|_, _| {}),
        Err(_) => send(json!({"error":"専用ライブラリを初期化できません。"})),
    }
}
