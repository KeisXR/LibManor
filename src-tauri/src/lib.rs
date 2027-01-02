mod agent_setup;
#[cfg(windows)]
pub mod amsi_worker;
mod archive;
mod arrival_notice;
mod asset_set_import;
mod asset_updates;
mod auto_classify;
mod av;
mod avatar_portrait;
mod avatar_set;
mod avatar_set_match;
use libmanor_domain::{
    booth_category, classifier, compat, genre, import_data, normalize, resolve, search,
};
mod booth_detail;
mod browser;
mod browser_auto;
mod browser_dark;
#[cfg(target_os = "linux")]
mod browser_linux;
mod browser_surface;
mod browser_tabs;
mod browser_url;
mod catalog;
mod changes;
mod commands;
mod db;
mod distribution;
mod edition;
mod existing_import;
mod extension_bridge;
mod extension_delivery;
mod extension_library;
mod extension_package;
mod extension_purchases;
mod extension_status;
mod file_browser;
mod free_files;
mod hero_image;
#[cfg(feature = "uno-host")]
mod history_locations;
mod integration;
mod library_files;
mod library_migration;
mod library_walk;
mod local_history;
mod local_history_registry;
mod local_history_visual_diff;
mod local_history_visuals;
mod local_import;
mod mcp_api;
pub mod mcp_stdio;
mod migration_bridge;
mod model;
#[cfg(test)]
mod nav_bench;
mod package_security;
mod presence;
#[cfg(target_os = "linux")]
mod presence_linux;
mod preview_image;
mod progress;
mod project_sync;
mod project_thumb;
mod purchase_walk;
mod purchased_editions;
mod purchases;
mod quiet;
mod received_gifts;
mod remote_sync;
#[cfg(test)]
mod resolve_dictionary_tests;
mod retired_classifier;
mod saved_avatar;
mod scan;
mod script_analysis;
mod thumb;
mod unity;
mod unity_bridge;
mod unity_handoff;
mod unity_import;
mod unity_index;
mod unity_index_jobs;
mod unity_index_store;
mod unity_project_process;
mod unity_projects;
mod unity_wrap;
#[cfg(feature = "uno-host")]
pub mod uno_host;
mod updater;
mod view;

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use tauri::Manager;

// Reuse the manifest that tauri-build generates for the app. Without it the
// Windows test loader cannot resolve Common Controls v6's TaskDialogIndirect.
#[cfg(all(test, windows, target_env = "msvc"))]
#[link(name = "resource")]
unsafe extern "C" {}

pub struct AppState {
    pub db: Mutex<rusqlite::Connection>,
    pub cancel_extract: AtomicBool,
    pub extract_running: Arc<AtomicBool>,
    pub thumbs_dir: std::path::PathBuf,
    pub previews_dir: std::path::PathBuf,
    pub hero_images_dir: std::path::PathBuf,
    pub project_thumbs_dir: std::path::PathBuf,
    pub receiver_error: Mutex<Option<String>>,
    pub import_guard: Mutex<local_import::ImportGuard>,
    pub background_mode: AtomicBool,
    pub staged_left: Mutex<Vec<model::StagedLeftover>>,
    /// 拡張の「アプリで開く」で頼まれた行き先。メイン画面が 1 回だけ受け取る。
    pub extension_route: Mutex<Option<String>>,
    /// 拡張のサイドパネルから「Unityで開く」を頼まれたファイル。メイン画面が 1 回だけ受け取る。
    pub extension_unity_open: Mutex<Option<extension_bridge::ExtensionUnityOpen>>,
    /// アプリ ⇄ 拡張の双方向リアルタイムブリッジ（コマンド配送・変更通知）。
    pub extension_bridge: extension_bridge::ExtensionBridge,
}

fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

// --mcp runs without an AppHandle. Read the same bundled configuration in both processes.
struct Identity {
    identifier: String,
    product: String,
    distribution: distribution::Distribution,
}

static IDENTITY: std::sync::OnceLock<Identity> = std::sync::OnceLock::new();

fn identity(config: &tauri::Config) -> Identity {
    Identity {
        identifier: config.identifier.clone(),
        product: config
            .product_name
            .clone()
            .unwrap_or_else(|| "VRCLibMan".into()),
        distribution: distribution::Distribution::from_config(config),
    }
}

fn bundled_identity() -> &'static Identity {
    IDENTITY.get_or_init(|| identity(context().config()))
}

pub(crate) fn product_name() -> &'static str {
    &bundled_identity().product
}

/// Only for application-owned copy, never for paths, keys, or user-supplied text.
pub(crate) fn format_product_text<'a>(text: &'a str, product: &str) -> std::borrow::Cow<'a, str> {
    if product != "VRCLibMan" && text.contains("VRCLibMan") {
        std::borrow::Cow::Owned(text.replace("VRCLibMan", product))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

fn display_text(text: &str) -> std::borrow::Cow<'_, str> {
    format_product_text(text, product_name())
}

pub(crate) fn dev_isolated_data_dir() -> Option<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("VRCLIBMAN_DEV_DATA_DIR")
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from)
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = context();
    let _ = IDENTITY.set(identity(context.config()));
    project_sync::process_start();
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    if dev_isolated_data_dir().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if app.try_state::<AppState>().is_some() || app.get_window("main").is_some() {
                edition::recheck(app);
                presence::show_main_later(app);
            }
        }));
    }
    #[cfg(target_os = "macos")]
    {
        builder = builder.on_web_content_process_terminate(|webview| {
            browser::recover_web_content_process(webview.label(), || {
                if let Err(error) = webview.reload() {
                    eprintln!("WebView を再読み込みできません: {error}");
                }
            });
        });
    }
    if !distribution::is_store() {
        builder = builder
            .plugin(
                tauri_plugin_autostart::Builder::new()
                    .args([presence::AUTOSTART_ARG])
                    .build(),
            )
            .plugin(tauri_plugin_updater::Builder::new().build());
    }
    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .on_window_event(|window, event| {
            if window.label()=="main" && matches!(event, tauri::WindowEvent::Focused(true)) {
                edition::recheck(window.app_handle());
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && (edition::busy() || library_migration::copying(window.app_handle()))
            {
                api.prevent_close();
                return;
            }
            presence::handle_main_close(window, event);
            browser_surface::handle_window_event(window, event);
        })
        .setup(|app| {
            use tauri_plugin_deep_link::DeepLinkExt;
            let isolated_dev = dev_isolated_data_dir();
            // Resolve coexistence before the old migration assistant. Only offer a new
            // library after checking for a pending VRCLibMan / Preview migration.
            if edition::intercept(app, true)?
                || (isolated_dev.is_none()
                    && !distribution::is_store()
                    && library_migration::intercept(app)?)
                || edition::intercept(app, false)?
            {
                return Ok(());
            }
            updater::initialize(app.handle());
            let directory = match isolated_dev.clone() {
                Some(dir) => dir,
                None => edition::library(app.handle()).map_err(std::io::Error::other)?,
            };
            std::fs::create_dir_all(&directory)?;
            let thumbs = directory.join("thumbs");
            let previews = directory.join("previews");
            let hero_images = directory.join("hero_images");
            let project_thumbs = directory.join("project_thumbs");
            let local_history_visual_cache = directory.join("local_history_visual_cache");
            std::fs::create_dir_all(&thumbs)?;
            std::fs::create_dir_all(&previews)?;
            std::fs::create_dir_all(&hero_images)?;
            std::fs::create_dir_all(&project_thumbs)?;
            if distribution::is_store() {
                let scope = app.asset_protocol_scope();
                for image in [&thumbs, &previews, &hero_images, &project_thumbs] {
                    if !library_migration::plain_directory(image).map_err(std::io::Error::other)? {
                        return Err(std::io::Error::other("画像フォルダが不正です。").into());
                    }
                    scope.allow_directory(image, true)?;
                }
            } else {
                std::fs::create_dir_all(&local_history_visual_cache)?;
            }
            #[cfg(debug_assertions)]
            if isolated_dev.is_some() {
                let scope = app.asset_protocol_scope();
                let _ = scope.allow_directory(&thumbs, true);
                let _ = scope.allow_directory(&previews, true);
                let _ = scope.allow_directory(&hero_images, true);
                let _ = scope.allow_directory(&project_thumbs, true);
                let _ = scope.allow_directory(&local_history_visual_cache, true);
            }
            local_history::setup(app, directory.clone());
            let connection = match db::open(&directory.join("library.sqlite")) {
                Ok(connection) => connection,
                Err(err) => {
                    if local_history::enter_db_failure_recovery(app, &directory, &err)? {
                        return Ok(());
                    }
                    return Err(std::io::Error::other(err).into());
                }
            };
            // The model classifiers are gone. Their settings go now; a saved cloud API key is
            // removed off the main thread because macOS may ask for Keychain access.
            if retired_classifier::retire_settings(&connection).unwrap_or(false) {
                let service = app.config().identifier.clone();
                std::thread::spawn(move || retired_classifier::remove_api_key(&service));
            }
            // `reresolve_all` can drop an unlinked `owned-*` row at any time. Collected here.
            let _ = hero_image::prune(&connection, &hero_images);
            let _ = hero_image::prune_set_covers(&connection, &hero_images);
            let _ = project_thumb::prune(&connection, &project_thumbs);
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
                hero_images_dir: hero_images,
                project_thumbs_dir: project_thumbs,
                receiver_error: Mutex::new(None),
                import_guard: Mutex::new(local_import::ImportGuard::default()),
                background_mode: AtomicBool::new(false),
                staged_left: Mutex::new(Vec::new()),
                extension_route: Mutex::new(None),
                extension_unity_open: Mutex::new(None),
                extension_bridge: extension_bridge::ExtensionBridge::new(),
            });
            let _ = browser::refresh_account_cache(app.handle());
            arrival_notice::init(app.handle());
            project_sync::setup(app);
            if let Some(state) = app.try_state::<AppState>()
                && let Ok(connection) = state.db.lock() {
                    let _ = db::extension_token(&connection);
                    // AI エージェント連携の認証コードのファイルを、設定に合わせて置くか消す。
                    if let Err(error) = mcp_api::sync_token_file(&connection, &directory) {
                        eprintln!("{error}");
                    }
                    // Unity のエディタ拡張の認証コードも同じく。
                    if let Err(error) = unity_bridge::sync_token_file(&connection, &directory) {
                        eprintln!("{error}");
                    }
                }
            if let Err(err) = local_import::start_receiver(app.handle().clone())
                && let Some(state) = app.try_state::<AppState>()
                    && let Ok(mut slot) = state.receiver_error.lock() {
                        *slot = Some(err);
                    }
            #[cfg(target_os = "linux")]
            if app.deep_link().register("vrclibman").is_err() {
                // URL registration uses external desktop tools. Receiving imports in an
                // already running app and importing JSON must remain available without them.
                eprintln!("URL の関連付けを登録できませんでした。アプリを起動してから拡張機能で送信するか、JSON を読み込んでください。");
            }
            #[cfg(all(debug_assertions, windows))]
            if isolated_dev.is_none() {
                app.deep_link()
                    .register_all()
                    .map_err(|err| std::io::Error::other(err.to_string()))?;
            }
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls = event.urls();
                let ours = urls
                    .iter()
                    .any(|url| matches!(url.scheme(), "libmanor" | "vrclibman" | "libmanor-preview"));
                if ours {
                    edition::recheck(&handle);
                    presence::show_main_later(&handle);
                }
                if edition::restricted(&handle) {
                    return;
                }
                // 「プロジェクト同期」の通知を押したとき（覚えている番号の URL だけ。オフなら何もしない）。
                project_sync::notify::open_urls(&handle, urls.iter().map(|url| url.as_str()));
            });
            let (background_mode, launch_at_login, left) = {
                let state = app.state::<AppState>();
                let mut connection = state
                    .db
                    .lock()
                    .map_err(|err| std::io::Error::other(err.to_string()))?;
                let settings =
                    db::settings(&connection).map_err(std::io::Error::other)?;
                browser_dark::set_enabled(settings.browser_force_dark);
                // The staging directory in Downloads belongs to the installed
                // product. A preview must not move its pending files on launch.
                let left = if distribution::is_store() || app.config().identifier == library_migration::PREVIEW_ID {
                    Vec::new()
                } else {
                    db::sweep_staged_downloads(&mut connection).left
                };
                (
                    settings.background_mode,
                    settings.launch_at_login,
                    left,
                )
            };
            presence::remember_background(app.handle(), background_mode);
            if let Some(state) = app.try_state::<AppState>()
                && let Ok(mut slot) = state.staged_left.lock() {
                    *slot = left;
                }
            crate::remote_sync::start(app.handle());
            crate::asset_updates::start(app.handle());
            crate::unity_index_jobs::start(app.handle());
            crate::local_history::maybe_start_watcher(app.handle());
            {
                // 手動導入用に展開済みのフォルダだけを更新する。
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let _ = crate::extension_package::refresh(&handle);
                });
            }
            {
                // Unity 連携がオンならエディタ拡張を用意する。展開済みの新版は維持する。
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let on = handle
                        .try_state::<AppState>()
                        .and_then(|state| state.db.lock().ok().map(|connection| {
                            unity_bridge::enabled(&connection).unwrap_or(false)
                        }))
                        .unwrap_or(false);
                    if on {
                        let auto_thumb = handle
                            .try_state::<AppState>()
                            .and_then(|state| {
                                state.db.lock().ok().map(|connection| {
                                    unity_bridge::auto_thumb_enabled(&connection).unwrap_or(false)
                                })
                            })
                            .unwrap_or(false);
                        let _ = unity_bridge::status(&handle, true, auto_thumb);
                    }
                });
            }
            if let Ok(cache) = commands::unity_cache_root(app.handle()) {
                // 「Unityで開く」で取り出した古いパッケージを消す。名前はログに出さない。
                std::thread::spawn(move || {
                    let _ = unity_import::clean_cache(
                        &cache.join(unity_import::CACHE_DIR),
                        unity_import::CACHE_MAX_AGE,
                        std::time::SystemTime::now(),
                    );
                });
            }
            presence::start(app.handle(), background_mode, launch_at_login)
                .map_err(std::io::Error::other)?;
            Ok(())
        })
        .invoke_handler(edition::guard(tauri::generate_handler![
            edition::edition_status,
            edition::edition_action,
            library_migration::library_migration_status,
            library_migration::migrate_library,
            library_migration::acknowledge_legacy_changes,
            library_migration::restart_after_migration,
            library_migration::close_migration_window,
            library_migration::libmanor_bridge_platform,
            migration_bridge::start_libmanor_migration,
            commands::updater_status,
            commands::open_store_listing,
            commands::check_app_update,
            commands::download_app_update,
            commands::install_app_update,
            commands::import_export,
            commands::extension_link,
            commands::take_extension_route,
            commands::take_extension_unity_open,
            commands::extension_package_status,
            commands::install_extension_package,
            commands::integration_status,
            commands::set_booth_import_mode,
            commands::regenerate_extension_token,
            commands::mcp_status,
            commands::set_mcp_settings,
            commands::regenerate_mcp_token,
            commands::unity_bridge_status,
            commands::set_unity_bridge,
            commands::set_unity_bridge_auto_thumb,
            commands::regenerate_unity_bridge_token,
            commands::agent_clients,
            commands::change_agent_config,
            commands::change_agent_skill,
            commands::library_stats,
            commands::list_managed_products,
            commands::set_product_excluded,
            commands::list_avatars,
            commands::list_asset_sets,
            commands::asset_set_items,
            commands::asset_set_diff,
            commands::change_asset_set,
            commands::pending_avatar_sets,
            commands::list_saved_avatars,
            commands::inspect_saved_avatar,
            commands::avatar_portraits,
            commands::set_avatar_portrait,
            commands::request_avatar_portrait,
            commands::prepare_saved_avatar_set,
            commands::dismiss_avatar_set,
            commands::create_avatar_set,
            commands::plan_asset_set_import,
            commands::prepare_asset_set_import,
            commands::list_products_by_category,
            commands::list_products_by_genre,
            commands::get_avatar,
            commands::probe_remote_files,
            commands::probe_remote_products,
            commands::product_for_edit,
            commands::product_library_link,
            commands::list_unlinked_files,
            commands::classification_log_runs,
            commands::classification_log_entries,
            commands::classification_log_search,
            commands::classification_unresolved_names,
            commands::undo_classification_entry,
            commands::list_product_options,
            commands::list_knowledge,
            commands::get_settings,
            commands::update_settings,
            commands::get_booth_page_interval,
            commands::set_booth_page_interval,
            commands::unity_editors,
            commands::set_unity_editor,
            commands::update_product,
            commands::move_product_genre,
            commands::browser_auto_pending,
            commands::product_avatar_suggestions,
            commands::product_genre_suggestion,
            commands::browser_auto_finish,
            commands::restore_product_classification,
            commands::unpin_product_classification,
            commands::register_owned_body,
            commands::classification_feedback,
            commands::save_classification_feedback,
            commands::attach_product_to_avatar,
            commands::link_file,
            commands::save_avatar,
            commands::delete_avatar,
            commands::set_avatar_hero_image,
            commands::clear_avatar_hero_image,
            commands::save_base_body,
            commands::delete_base_body,
            commands::merge_avatars,
            commands::restore_seed,
            commands::reresolve,
            commands::scan_library,
            commands::preview_existing_import,
            commands::register_existing_import,
            commands::classification_status,
            commands::extract_products,
            commands::cancel_extract,
            commands::catalog_info,
            commands::refresh_avatar_catalog,
            commands::setup_status,
            commands::complete_setup,
            commands::reopen_setup,
            commands::mark_owned_avatar,
            commands::add_free_product,
            commands::pull_remote_file,
            commands::push_remote_file,
            commands::remote_sync_status,
            commands::retry_remote_sync,
            commands::search_product_ids,
            commands::cache_thumbnails,
            commands::cache_product_preview,
            commands::open_booth_browser,
            commands::browser_state,
            commands::browser_panel_snapshot,
            commands::browser_action,
            commands::save_browser_bookmark,
            commands::delete_browser_bookmark,
            commands::show_booth_library,
            commands::browse_booth_history,
            commands::import_booth_page,
            commands::import_booth_library,
            commands::cancel_booth_library,
            commands::import_booth_purchases,
            commands::cancel_booth_purchases,
            commands::purchase_history,
            commands::purchase_status,
            commands::purchase_summary,
            commands::fetch_received_gift_prices,
            commands::set_purchase_show_prices,
            commands::create_purchase_label,
            commands::rename_purchase_label,
            commands::delete_purchase_label,
            commands::set_purchase_item_labels,
            commands::set_purchase_gift,
            commands::clear_booth_session,
            commands::booth_accounts,
            commands::create_booth_account,
            commands::update_booth_account,
            commands::set_default_booth_account,
            commands::delete_booth_account,
            commands::booth_session_stored,
            commands::close_booth_browser,
            commands::booth_browser_log,
            commands::download_booth_file,
            commands::asset_update_downloads,
            commands::fetch_free_files,
            commands::fetch_purchased_files,
            commands::asset_update_status,
            commands::asset_update_history,
            commands::configure_asset_updates,
            commands::check_asset_updates,
            commands::open_local_path,
            commands::booth_account,
            commands::list_directory,
            commands::list_zip_entries,
            commands::unity_packages,
            commands::inspection_details,
            commands::inspection_summaries,
            commands::cancel_inspection,
            commands::prepare_unity_packages,
            commands::cancel_unity_packages,
            commands::unity_instances,
            commands::launch_unity_packages,
            commands::unity_import_status,
            commands::unity_projects,
            commands::product_unity_projects,
            commands::add_unity_project,
            commands::remove_unity_project,
            commands::set_unity_project_hidden,
            commands::link_unity_project_avatar,
            commands::set_unity_project_thumbnail,
            commands::clear_unity_project_thumbnail,
            commands::install_unity_bridge_to_project,
            commands::install_unity_bridge_to_all_projects,
            commands::open_unity_project,
            commands::scan_unity_project,
            commands::unity_project_contents,
            commands::product_unity_installs,
            commands::unity_package_check,
            commands::unity_project_suggestions,
            commands::list_staged_downloads,
            commands::route_staged_download,
            project_sync::project_sync_status,
            project_sync::project_sync_set_enabled,
            project_sync::project_sync_environment,
            project_sync::project_sync_token_state,
            project_sync::project_sync_pair,
            project_sync::project_sync_connect,
            project_sync::project_sync_token_forget,
            project_sync::projects::project_sync_projects,
            project_sync::projects::project_sync_sync_status,
            project_sync::projects::project_sync_dismiss,
            project_sync::projects::project_sync_add,
            project_sync::projects::project_sync_remove,
            project_sync::projects::project_sync_switch_on,
            project_sync::projects::project_sync_switch_off,
            project_sync::projects::project_sync_relocate,
            project_sync::projects::project_sync_onboard_plan,
            project_sync::projects::project_sync_onboard_run,
            project_sync::projects::project_sync_onboard_in_place,
            project_sync::projects::project_sync_onboard_copy,
            project_sync::projects::project_sync_onboard_abandon,
            project_sync::projects::project_sync_server_projects,
            project_sync::projects::project_sync_clone,
            project_sync::projects::project_sync_set_server,
            project_sync::projects::project_sync_settings,
            project_sync::projects::project_sync_save_settings,
            project_sync::projects::project_sync_launch_unity,
            project_sync::projects::project_sync_start_wait_launch,
            project_sync::projects::project_sync_cancel_wait_launch,
            project_sync::projects::project_sync_takeover_lock,
            project_sync::projects::project_sync_acknowledge_lock_lost,
            project_sync::projects::project_sync_open_folder,
            project_sync::projects::project_sync_reveal_path,
            project_sync::resolve::project_sync_conflict_view,
            project_sync::resolve::project_sync_conflict_apply,
            project_sync::resolve::project_sync_recover_view,
            project_sync::resolve::project_sync_recover_open,
            project_sync::resolve::project_sync_history,
            project_sync::resolve::project_sync_restore_view,
            project_sync::resolve::project_sync_restore_apply,
            project_sync::resolve::project_sync_name_repair_view,
            project_sync::resolve::project_sync_name_repair_apply,
            project_sync::notify::project_sync_take_route,
            project_sync::background::project_sync_close_window,
            project_sync::progress::project_sync_progress,
            local_history::local_history_status,
            local_history::local_history_set_enabled,
            local_history::local_history_tracked_projects,
            local_history::local_history_repair_registry,
            local_history::local_history_unity_extension,
            local_history::local_history_preview_init,
            local_history::local_history_start_project,
            local_history::local_history_set_project_state,
            local_history::local_history_ack_import_alert,
            local_history::local_history_stores,
            local_history::local_history_capture,
            local_history::local_history_cancel_job,
            local_history::local_history_points,
            local_history::local_history_describe,
            local_history::local_history_protect,
            local_history::local_history_promote_backup,
            local_history::local_history_dismiss_backup_recovery,
            local_history::local_history_logical_delete,
            local_history::local_history_diff,
            local_history::local_history_folder_size,
            local_history::local_history_project_size,
            local_history::local_history_reachability,
            local_history::local_history_move_store,
            local_history::local_history_plan_export,
            local_history::local_history_export,
            local_history::local_history_restore_targets,
            local_history::local_history_retry_registration,
            local_history::local_history_restore_dependencies,
            local_history::local_history_resume_export,
            local_history::local_history_cancel_export,
            local_history::local_history_recovery_status,
            local_history::local_history_recovery_confirm_input,
            local_history::local_history_recovery_add_root,
            local_history::local_history_recovery_stores,
            local_history::local_history_recovery_points,
            local_history::local_history_recovery_describe,
            local_history::local_history_recovery_plan_export,
            local_history::local_history_recovery_export,
            local_history::local_history_recovery_resume_export,
            local_history::local_history_recovery_cancel_export,
            local_history::local_history_visual_list,
            local_history::local_history_visual_compare,
            local_history::local_history_visual_set_star,
            local_history::local_history_visual_attach_photo,
            local_history::local_history_visual_update_avatar,
            local_history::local_history_visual_request_recapture,
            local_history::local_history_visual_ensure_full_cache,
            local_history::local_history_visual_settings,
            local_history::local_history_visual_storage,
            local_history::local_history_visual_clear_cache,
        ]))
        .build(context)
        .expect("error while running tauri application")
        .run(presence::handle_run_event);
}
