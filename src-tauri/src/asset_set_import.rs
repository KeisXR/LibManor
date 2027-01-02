//! マイセット一括 Import の計画作成（`plan_asset_set_import`）と
//! 受け渡し準備（`prepare_asset_set_import`）。
//!
//! - 対象は `.unitypackage` 単体および対応書庫（ZIP・7z・RAR）中の `.unitypackage` に限定する。
//!   単体素材（`loose`）や `.unitypackage` を含まない書庫（`looseZip`）は扱わない。
//! - セット直下と各派生フォルダの現在の中身（`base` は含めない）を集約し、商品 ID と
//!   同一ファイルの重複を除き、ファイル指定を維持する。
//! - データベースのロックはセット・商品・ファイル記録・設定の読み取りだけに留め、
//!   ディスク確認・書庫一覧・プロジェクト走査・検査・受け渡し中は保持しない。
//! - 受け渡し準備は既存の `unity_handoff::review_for_project` に `Owner::Desktop(LaunchMode::Unity, target)`
//!   で委譲し、事前検査・確認レベル・改ざん防止・上限・1 件ごとの待機・中止機構をそのまま共有する。
use crate::db;
use crate::library_files::{self, PROBE_TIMEOUT, Probe, RemoteHit};
use crate::unity_handoff::{self, Owner, Review};
use crate::unity_import::{self, LaunchMode, UnityTarget};
use crate::unity_index::Verdict;
use crate::unity_index_jobs;
use crate::unity_index_store::{self, EntryInstall, ProductInstall, ProjectContents};
use crate::unity_projects::UnityProject;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::AppHandle;

/// `prepare_asset_set_import` で一度に受け付けるファイル数上限（`unity_handoff` と同一）。
pub(crate) const MAX_PREPARE_FILES: usize = 100;
/// `prepare_asset_set_import` で一度に受け付ける総パッケージ数上限（`unity_handoff` と同一）。
pub(crate) const MAX_PREPARE_PACKAGES: usize = 256;
/// `request_id` の最大バイト長（`unity_handoff::Registry::start` と同一）。
const MAX_REQUEST_ID_LEN: usize = 80;
/// `plan_asset_set_import` 1 回あたりに目次を開く書庫の上限（巨大セットでの長時間停止を防ぐ）。
pub(crate) const MAX_PLAN_ARCHIVES: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AssetSetImportStatus {
    Installed,
    Ready,
    Missing,
    Unknown,
    Review,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetSetImportEntry {
    /// 書庫内の `/` 区切りパス。単体の `.unitypackage` は既存 `unity_packages` と同じ空文字。
    pub entry: String,
    pub name: String,
    pub selected: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetSetImportFile {
    pub path_key: String,
    pub path: String,
    pub name: String,
    pub entries: Vec<AssetSetImportEntry>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetSetImportItem {
    pub booth_id: String,
    pub title: String,
    pub status: AssetSetImportStatus,
    pub reason: String,
    pub files: Vec<AssetSetImportFile>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetSetImportPlan {
    pub items: Vec<AssetSetImportItem>,
    pub project_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AssetSetImportSelection {
    pub booth_id: String,
    pub path: String,
    pub entries: Vec<String>,
}

/// DB ロックの中で読み切るセットと関連商品のスナップショット。
#[derive(Clone, Debug)]
pub(crate) struct SetContext {
    pub library: String,
    pub remote: String,
    pub entries: Vec<db::asset_sets::Entry>,
    pub products: HashMap<String, ProductRecord>,
}

#[derive(Clone, Debug)]
pub(crate) struct ProductRecord {
    pub title: String,
    pub excluded: bool,
    pub download_rows: Vec<(String, Option<String>)>,
    pub local_files: Vec<(String, String)>,
}

/// `library.sqlite` のロック内で、セットの集約結果と対象商品の記録だけを読む。
pub(crate) fn load_set_context(db: &Connection, set_id: &str) -> Result<SetContext, String> {
    let set = db::asset_sets::load(db, set_id)?;
    let entries = set.aggregated_entries();
    let settings = db::settings(db)?;
    let mut products = HashMap::new();
    let mut title_stmt = db
        .prepare("SELECT title FROM products WHERE booth_id = ?1")
        .map_err(|err| format!("商品情報を読めません: {err}"))?;
    let mut excluded_stmt = db
        .prepare("SELECT 1 FROM product_exclusions WHERE booth_id = ?1")
        .map_err(|err| format!("除外情報を読めません: {err}"))?;
    let mut dl_stmt = db
        .prepare(
            "SELECT filename, local_path FROM product_files
             WHERE booth_id = ?1
             ORDER BY variation, filename",
        )
        .map_err(|err| format!("ダウンロード記録を読めません: {err}"))?;
    let mut local_stmt = db
        .prepare(
            "SELECT path, filename FROM local_files
             WHERE is_dir = 0 AND linked_product_id = ?1
             ORDER BY filename, path",
        )
        .map_err(|err| format!("手元ファイル記録を読めません: {err}"))?;

    for entry in &entries {
        if products.contains_key(&entry.booth_id) {
            continue;
        }
        let title: Option<String> = title_stmt
            .query_row(params![&entry.booth_id], |row| row.get(0))
            .optional()
            .map_err(|err| format!("商品情報を読めません: {err}"))?;
        let Some(title) = title else {
            continue;
        };
        let excluded = excluded_stmt
            .exists(params![&entry.booth_id])
            .map_err(|err| format!("除外情報を読めません: {err}"))?;
        if excluded {
            products.insert(
                entry.booth_id.clone(),
                ProductRecord {
                    title,
                    excluded: true,
                    download_rows: Vec::new(),
                    local_files: Vec::new(),
                },
            );
            continue;
        }
        let download_rows = dl_stmt
            .query_map(params![&entry.booth_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|err| format!("ダウンロード記録を読めません: {err}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("ダウンロード記録を読めません: {err}"))?;
        let local_files = local_stmt
            .query_map(params![&entry.booth_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|err| format!("手元ファイル記録を読めません: {err}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|err| format!("手元ファイル記録を読めません: {err}"))?;
        products.insert(
            entry.booth_id.clone(),
            ProductRecord {
                title,
                excluded: false,
                download_rows,
                local_files,
            },
        );
    }

    Ok(SetContext {
        library: settings.library_folder,
        remote: settings.remote_library_folder,
        entries,
        products,
    })
}

#[derive(Clone, Debug)]
struct RemoteProbeState {
    configured: bool,
    reachable: bool,
    root: PathBuf,
}

impl RemoteProbeState {
    fn probe(remote: &str) -> Self {
        let trimmed = remote.trim();
        if trimmed.is_empty() {
            return Self {
                configured: false,
                reachable: false,
                root: PathBuf::new(),
            };
        }
        let root = PathBuf::from(trimmed);
        let reachable = library_files::probe_path(&root, PROBE_TIMEOUT) == Probe::Present;
        Self {
            configured: true,
            reachable,
            root,
        }
    }
}

fn is_package_or_archive(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("unitypackage"))
        || crate::archive::supported(path)
}

fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\").to_lowercase()
    } else {
        path.to_string()
    }
}

fn filename_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_lowercase()
    } else {
        name.to_string()
    }
}

fn path_file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

#[derive(Clone, Debug)]
struct ResolvedSource {
    path: PathBuf,
    name: String,
    in_library: bool,
}

#[derive(Default, Debug)]
struct ProductFiles {
    sources: Vec<ResolvedSource>,
    has_outside_package: bool,
    has_unacquired_package: bool,
    remote_unreachable_missing: bool,
    has_non_package_files: bool,
}

/// 商品の手元・リモートから `.unitypackage` と対応書庫を収集する。
/// `keep_remote_duplicates` が偽のとき、同名ファイルがローカルとリモート双方にあればローカルを優先する。
fn collect_product_files(
    booth_id: &str,
    product: &ProductRecord,
    library: &str,
    remote: &str,
    remote_state: &mut RemoteProbeState,
    keep_remote_duplicates: bool,
) -> ProductFiles {
    let mut out = ProductFiles::default();
    let mut seen_paths = HashSet::<String>::new();
    let mut local_names = HashSet::<String>::new();
    let mut present_names = HashSet::<String>::new();
    let mut outside_names = HashSet::<String>::new();
    let mut raw_sources: Vec<ResolvedSource> = Vec::new();

    let mut try_recorded = |raw_path: &str, fallback_name: &str| {
        let trimmed = raw_path.trim();
        if trimmed.is_empty() {
            return;
        }
        let candidate = Path::new(trimmed);
        if !is_package_or_archive(candidate) {
            if library_files::probe_file(candidate, PROBE_TIMEOUT) == Probe::Present {
                out.has_non_package_files = true;
            }
            return;
        }
        match unity_import::allowed_source_location(trimmed, library, remote) {
            Ok((resolved, in_library)) => {
                let key = path_key(&resolved.display().to_string());
                if seen_paths.insert(key) {
                    let name = {
                        let n = path_file_name(&resolved);
                        if n.is_empty() {
                            fallback_name.to_string()
                        } else {
                            n
                        }
                    };
                    let name_k = filename_key(&name);
                    if in_library {
                        local_names.insert(name_k.clone());
                    }
                    present_names.insert(name_k);
                    raw_sources.push(ResolvedSource {
                        path: resolved,
                        name,
                        in_library,
                    });
                }
            }
            Err(_) => {
                if library_files::probe_file(candidate, PROBE_TIMEOUT) == Probe::Present {
                    let name = path_file_name(candidate);
                    let name = if name.is_empty() {
                        fallback_name.to_string()
                    } else {
                        name
                    };
                    outside_names.insert(filename_key(&name));
                }
            }
        }
    };

    // 先にローカル・記録済みパスを確認する。
    for (filename, local_path) in &product.download_rows {
        if let Some(path) = local_path {
            try_recorded(path, filename);
        }
    }
    for (path, filename) in &product.local_files {
        try_recorded(path, filename);
    }

    // ダウンロード一覧にあるファイルで未確認のものはリモートを探索し、無ければ未取得として記録する。
    let mut checked_dl_names = HashSet::<String>::new();
    for (filename, _) in &product.download_rows {
        let trimmed = filename.trim();
        if trimmed.is_empty() {
            continue;
        }
        let name_k = filename_key(trimmed);
        if !checked_dl_names.insert(name_k.clone()) {
            continue;
        }
        if !is_package_or_archive(Path::new(trimmed)) {
            continue;
        }
        let already_local = local_names.contains(&name_k);
        if already_local && !keep_remote_duplicates {
            continue;
        }
        if remote_state.configured {
            if remote_state.reachable {
                match library_files::locate_remote(&remote_state.root, booth_id, trimmed) {
                    RemoteHit::Found(path) => {
                        if let Ok(resolved) = unity_import::allowed_source(
                            &path.display().to_string(),
                            library,
                            remote,
                        ) {
                            let key = path_key(&resolved.display().to_string());
                            if seen_paths.insert(key) {
                                let name = path_file_name(&resolved);
                                present_names.insert(filename_key(&name));
                                raw_sources.push(ResolvedSource {
                                    path: resolved,
                                    name,
                                    in_library: false,
                                });
                            }
                        }
                    }
                    RemoteHit::Missing => {
                        if !present_names.contains(&name_k) && !outside_names.contains(&name_k) {
                            out.has_unacquired_package = true;
                        }
                    }
                    RemoteHit::Unreachable => {
                        remote_state.reachable = false;
                        if !present_names.contains(&name_k) {
                            out.remote_unreachable_missing = true;
                        }
                    }
                }
            } else if !present_names.contains(&name_k) {
                out.remote_unreachable_missing = true;
            }
        } else if !present_names.contains(&name_k) && !outside_names.contains(&name_k) {
            out.has_unacquired_package = true;
        }
    }

    out.has_outside_package = outside_names
        .iter()
        .any(|name| !present_names.contains(name));

    // 同名ファイルがローカルとリモート双方にある場合、計画ではローカルのみを残す。
    if keep_remote_duplicates {
        out.sources = raw_sources;
    } else {
        out.sources = raw_sources
            .into_iter()
            .filter(|source| {
                source.in_library || !local_names.contains(&filename_key(&source.name))
            })
            .collect();
    }
    out
}

/// セットで指定されたファイル名に一致する候補を抽出する。
/// 1 件でも見つからない指定があれば `pinned_mismatch = true` とし、残りの利用可能候補も後ろへ並べる。
fn filter_pinned_sources(
    sources: &[ResolvedSource],
    pinned: &[String],
) -> (Vec<ResolvedSource>, bool) {
    if pinned.is_empty() {
        return (sources.to_vec(), false);
    }
    let mut matched: Vec<ResolvedSource> = Vec::new();
    let mut matched_keys = HashSet::<String>::new();
    let mut mismatch = false;

    for pin in pinned {
        let exact: Vec<&ResolvedSource> = sources.iter().filter(|s| s.name == *pin).collect();
        let chosen: Vec<&ResolvedSource> = if !exact.is_empty() {
            exact
        } else if cfg!(windows) {
            let key = filename_key(pin);
            sources
                .iter()
                .filter(|s| filename_key(&s.name) == key)
                .collect()
        } else {
            Vec::new()
        };
        if chosen.is_empty() {
            mismatch = true;
        } else {
            for source in chosen {
                let key = path_key(&source.path.display().to_string());
                if matched_keys.insert(key) {
                    matched.push(source.clone());
                }
            }
        }
    }
    if mismatch {
        for source in sources {
            let key = path_key(&source.path.display().to_string());
            if matched_keys.insert(key) {
                matched.push(source.clone());
            }
        }
    }
    (matched, mismatch)
}

/// 渡す先の登録済みプロジェクトと、ロック外で採取したスタンプ。
#[derive(Clone, Debug)]
pub(crate) struct ResolvedProject {
    pub project: UnityProject,
    pub stamps: (Option<i64>, Option<i64>),
}

enum ProjectInstallState {
    NoProject,
    Unscanned,
    Stale,
    PartialScan(ProjectContents),
    FreshComplete(ProjectContents),
}

fn evaluate_project_state(
    resolved: Option<&ResolvedProject>,
    index: Option<&Connection>,
) -> ProjectInstallState {
    let Some(resolved) = resolved else {
        return ProjectInstallState::NoProject;
    };
    let Some(index) = index else {
        return ProjectInstallState::Unscanned;
    };
    let Ok(Some(state)) = unity_index_store::project_scan_state(index, &resolved.project.id) else {
        return ProjectInstallState::Unscanned;
    };
    // `Assets` のスタンプが読めなかった場合は新鮮さを確認できないため古い扱いとする。
    if state.stale
        || resolved.stamps.0.is_none()
        || unity_index_jobs::project_needs_scan(Some(&state), resolved.stamps)
    {
        return ProjectInstallState::Stale;
    }
    let Ok(contents) = unity_index_store::project_contents(index, &resolved.project.id) else {
        return ProjectInstallState::Stale;
    };
    if contents.scanned_at.is_none() || contents.stale {
        return ProjectInstallState::Stale;
    }
    if contents.complete {
        ProjectInstallState::FreshComplete(contents)
    } else {
        ProjectInstallState::PartialScan(contents)
    }
}

struct ListedFile {
    path: PathBuf,
    display_path: String,
    name: String,
    entries: Vec<(String, String)>,
}

/// 登録済みプロジェクト・新鮮な導入判定・手元の実ファイルから一括インポート計画を組み立てる。
pub(crate) fn build_plan(
    ctx: SetContext,
    resolved_project: Option<&ResolvedProject>,
    index: Option<&Connection>,
) -> AssetSetImportPlan {
    build_plan_with_cap(ctx, resolved_project, index, MAX_PLAN_ARCHIVES)
}

fn build_plan_with_cap(
    ctx: SetContext,
    resolved_project: Option<&ResolvedProject>,
    index: Option<&Connection>,
    archive_cap: usize,
) -> AssetSetImportPlan {
    let project_name = resolved_project.map(|p| p.project.name.clone());
    let project_state = evaluate_project_state(resolved_project, index);
    let product_installs: HashMap<&str, &ProductInstall> = match &project_state {
        ProjectInstallState::PartialScan(contents)
        | ProjectInstallState::FreshComplete(contents) => contents
            .products
            .iter()
            .map(|p| (p.booth_id.as_str(), p))
            .collect(),
        _ => HashMap::new(),
    };
    let mut remote_state = RemoteProbeState::probe(&ctx.remote);
    let mut listed_archives = 0usize;
    let mut items = Vec::with_capacity(ctx.entries.len());

    for set_entry in &ctx.entries {
        let booth_id = &set_entry.booth_id;
        let Some(product) = ctx.products.get(booth_id) else {
            items.push(AssetSetImportItem {
                booth_id: booth_id.clone(),
                title: format!("見つからない商品（{booth_id}）"),
                status: AssetSetImportStatus::Missing,
                reason: "ライブラリに商品が見つかりません".into(),
                files: Vec::new(),
            });
            continue;
        };
        if product.excluded {
            items.push(AssetSetImportItem {
                booth_id: booth_id.clone(),
                title: product.title.clone(),
                status: AssetSetImportStatus::Missing,
                reason: "除外された商品のため一括インポートの対象外です".into(),
                files: Vec::new(),
            });
            continue;
        }

        let collected = collect_product_files(
            booth_id,
            product,
            &ctx.library,
            &ctx.remote,
            &mut remote_state,
            false,
        );
        let (candidate_sources, pinned_mismatch) =
            filter_pinned_sources(&collected.sources, &set_entry.files);

        let mut listed_files: Vec<ListedFile> = Vec::new();
        let mut had_truncated = false;
        let mut had_duplicate_entries = false;
        let mut had_unreadable = false;
        let mut had_loose_only = false;
        let mut had_plan_limit = false;

        for source in &candidate_sources {
            let is_archive = crate::archive::supported(&source.path);
            if is_archive {
                if listed_archives >= archive_cap {
                    had_plan_limit = true;
                    continue;
                }
                listed_archives += 1;
            }
            match unity_import::list_packages(&source.path) {
                Ok(list) => match list.kind {
                    "package" => {
                        if let Some(pkg) = list.packages.first() {
                            listed_files.push(ListedFile {
                                path: source.path.clone(),
                                display_path: list.path,
                                name: source.name.clone(),
                                entries: vec![(pkg.entry.clone(), pkg.name.clone())],
                            });
                        } else {
                            had_unreadable = true;
                        }
                    }
                    "zip" => {
                        if list.truncated {
                            had_truncated = true;
                            continue;
                        }
                        if list.packages.is_empty() {
                            continue;
                        }
                        let mut seen_entry = HashSet::new();
                        if list.packages.iter().any(|p| !seen_entry.insert(&p.entry)) {
                            had_duplicate_entries = true;
                            continue;
                        }
                        let mut name_counts = HashMap::<&str, usize>::new();
                        for pkg in &list.packages {
                            *name_counts.entry(pkg.name.as_str()).or_default() += 1;
                        }
                        let entries = list
                            .packages
                            .iter()
                            .map(|pkg| {
                                let label =
                                    if name_counts.get(pkg.name.as_str()).copied().unwrap_or(0) > 1
                                    {
                                        crate::file_browser::display_zip_path(pkg.entry.clone())
                                    } else {
                                        pkg.name.clone()
                                    };
                                (pkg.entry.clone(), label)
                            })
                            .collect();
                        listed_files.push(ListedFile {
                            path: source.path.clone(),
                            display_path: list.path,
                            name: source.name.clone(),
                            entries,
                        });
                    }
                    "loose" | "looseZip" => {
                        had_loose_only = true;
                    }
                    _ => {
                        had_unreadable = true;
                    }
                },
                Err(_) => {
                    had_unreadable = true;
                }
            }
        }

        if listed_files.is_empty() {
            let (status, reason) = if had_plan_limit {
                (
                    AssetSetImportStatus::Unknown,
                    "セット内の書庫が多すぎるため一部を確認できませんでした",
                )
            } else if had_truncated {
                (
                    AssetSetImportStatus::Unknown,
                    "書庫の一覧を最後まで確認できないため対象にできません",
                )
            } else if had_duplicate_entries {
                (
                    AssetSetImportStatus::Review,
                    "書庫内に同名のパッケージ経路が重複しているため対象にできません",
                )
            } else if had_unreadable {
                (
                    AssetSetImportStatus::Unknown,
                    "書庫またはパッケージを読み込めませんでした",
                )
            } else if collected.remote_unreachable_missing {
                (
                    AssetSetImportStatus::Unknown,
                    "リモートライブラリに接続できないためファイルを確認できません",
                )
            } else if collected.has_outside_package {
                (
                    AssetSetImportStatus::Missing,
                    "ライブラリまたはリモートフォルダ外のファイルは一括インポートの対象にできません",
                )
            } else if !set_entry.files.is_empty() && pinned_mismatch {
                (
                    AssetSetImportStatus::Missing,
                    "セットで指定されたファイルが見つかりません（未取得または削除された可能性があります）",
                )
            } else if !set_entry.files.is_empty() && had_loose_only {
                (
                    AssetSetImportStatus::Missing,
                    "セットで指定されたファイルに .unitypackage が含まれていません",
                )
            } else if collected.has_unacquired_package {
                (
                    AssetSetImportStatus::Missing,
                    "対象のパッケージファイルが未取得です",
                )
            } else if had_loose_only || collected.has_non_package_files {
                (
                    AssetSetImportStatus::Missing,
                    "対象となる .unitypackage が見つかりません（単体素材や書庫内素材は一括インポート対象外です）",
                )
            } else {
                (
                    AssetSetImportStatus::Missing,
                    "手元にインポート可能な .unitypackage がありません",
                )
            };
            items.push(AssetSetImportItem {
                booth_id: booth_id.clone(),
                title: product.title.clone(),
                status,
                reason: reason.into(),
                files: Vec::new(),
            });
            continue;
        }

        // 各エントリの新鮮な導入判定を引く（対象プロジェクトが新鮮に走査済みのときのみ）。
        let mut entry_verdicts: Vec<HashMap<String, EntryInstall>> =
            Vec::with_capacity(listed_files.len());
        let has_fresh_scan = matches!(
            project_state,
            ProjectInstallState::PartialScan(_) | ProjectInstallState::FreshComplete(_)
        );
        if has_fresh_scan && let (Some(resolved), Some(conn)) = (resolved_project, index) {
            for lf in &listed_files {
                let names: Vec<String> = lf.entries.iter().map(|(e, _)| e.clone()).collect();
                let map = unity_index_store::project_entry_verdicts(
                    conn,
                    &resolved.project.id,
                    booth_id,
                    &lf.path,
                    &names,
                )
                .unwrap_or_default();
                entry_verdicts.push(map);
            }
        } else {
            entry_verdicts.resize_with(listed_files.len(), HashMap::new);
        }

        let is_installed_bundled = |info: Option<&EntryInstall>| -> bool {
            let (Some(info), Some(resolved)) = (info, resolved_project) else {
                return false;
            };
            info.verdict == Verdict::Bundled
                && info
                    .bundled_with
                    .as_deref()
                    .is_some_and(|vpm| crate::commands::project_has_vpm(&resolved.project, vpm))
        };

        let mut non_bundled_positions: Vec<(usize, usize)> = Vec::new();
        let mut bundled_excluded_count = 0usize;
        let mut any_entry_installed = false;
        let mut any_entry_partial = false;

        for (fi, lf) in listed_files.iter().enumerate() {
            for (ei, (entry_key, _)) in lf.entries.iter().enumerate() {
                let info = entry_verdicts[fi].get(entry_key);
                if is_installed_bundled(info) {
                    bundled_excluded_count += 1;
                    continue;
                }
                if let Some(info) = info {
                    if info.verdict == Verdict::Installed {
                        any_entry_installed = true;
                    } else if info.verdict == Verdict::Partial {
                        any_entry_partial = true;
                    }
                }
                non_bundled_positions.push((fi, ei));
            }
        }

        let product_install = product_installs.get(booth_id.as_str()).copied();
        let product_verdict = product_install.map(|p| p.verdict);
        let pinned_exact = !set_entry.files.is_empty() && !pinned_mismatch;
        let had_archive_issue =
            had_truncated || had_duplicate_entries || had_unreadable || had_plan_limit;

        let mut selected_pos: Option<(usize, usize)> = None;
        let (status, reason) = if had_archive_issue {
            if has_fresh_scan
                && (any_entry_installed
                    || (!pinned_exact && product_verdict == Some(Verdict::Installed)))
            {
                (
                    AssetSetImportStatus::Installed,
                    "対象プロジェクトに導入済みです（一部の書庫は確認できませんでした）",
                )
            } else if had_duplicate_entries {
                (
                    AssetSetImportStatus::Review,
                    "一部の書庫でパッケージ経路が重複しているため自動選択していません。対象を確認してください",
                )
            } else if had_truncated {
                (
                    AssetSetImportStatus::Unknown,
                    "一部の書庫を最後まで確認できないため自動選択していません。対象を確認してください",
                )
            } else if had_plan_limit {
                (
                    AssetSetImportStatus::Unknown,
                    "セット内の書庫が多すぎるため一部を確認できませんでした。対象を確認してください",
                )
            } else {
                (
                    AssetSetImportStatus::Unknown,
                    "一部の書庫を読み込めなかったため自動選択していません。対象を確認してください",
                )
            }
        } else if has_fresh_scan && non_bundled_positions.is_empty() && bundled_excluded_count > 0 {
            (
                AssetSetImportStatus::Installed,
                "同等の VPM パッケージが対象プロジェクトに導入済みです",
            )
        } else if has_fresh_scan
            && (any_entry_installed
                || (!pinned_exact && product_verdict == Some(Verdict::Installed)))
        {
            if non_bundled_positions.len() > 1 {
                (
                    AssetSetImportStatus::Installed,
                    "対象プロジェクトに導入済みです（別パッケージも含まれるため必要に応じて選択してください）",
                )
            } else {
                (
                    AssetSetImportStatus::Installed,
                    "対象プロジェクトに導入済みです",
                )
            }
        } else if has_fresh_scan && pinned_exact && product_verdict == Some(Verdict::Installed) {
            (
                AssetSetImportStatus::Review,
                "この商品の別のパッケージが対象プロジェクトに導入済みです。指定したファイルを取り込むか確認してください",
            )
        } else if has_fresh_scan && (any_entry_partial || product_verdict == Some(Verdict::Partial))
        {
            (
                AssetSetImportStatus::Review,
                "対象プロジェクトに一部が導入済みです。内容を確認して選択してください",
            )
        } else if pinned_mismatch {
            (
                AssetSetImportStatus::Review,
                "セットで指定されたファイルが見つからないため自動選択していません。別の候補ファイルを確認してください",
            )
        } else if non_bundled_positions.len() > 1 {
            if listed_files.len() > 1 {
                (
                    AssetSetImportStatus::Review,
                    "複数の版・ファイルがあるため自動選択していません。取り込むファイルを選んでください",
                )
            } else {
                (
                    AssetSetImportStatus::Review,
                    "書庫内に複数の .unitypackage があるため自動選択していません。取り込むパッケージを選んでください",
                )
            }
        } else if set_entry.files.is_empty() && collected.has_unacquired_package {
            (
                AssetSetImportStatus::Review,
                "未取得のパッケージファイルが他にあるため自動選択していません。対象ファイルを確認してください",
            )
        } else if set_entry.files.is_empty() && collected.remote_unreachable_missing {
            (
                AssetSetImportStatus::Unknown,
                "リモートライブラリに接続できないため他の候補を確認できません。手動で選択してください",
            )
        } else {
            // ここに来た時点で非同梱候補はちょうど 1 件かつ曖昧さなし。
            let (fi, ei) = non_bundled_positions[0];
            match &project_state {
                ProjectInstallState::NoProject => (
                    AssetSetImportStatus::Unknown,
                    "渡す先の登録済み Unity プロジェクトを特定できないため導入状況を判定できません",
                ),
                ProjectInstallState::Unscanned => (
                    AssetSetImportStatus::Unknown,
                    "対象プロジェクトが未調査のため導入状況を判定できません",
                ),
                ProjectInstallState::Stale => (
                    AssetSetImportStatus::Unknown,
                    "対象プロジェクトの導入状況が古いため自動選択していません（プロジェクトを再調査すると判定できます）",
                ),
                ProjectInstallState::PartialScan(_) => (
                    AssetSetImportStatus::Unknown,
                    "対象プロジェクトの走査が途中までのため未導入と断定できません",
                ),
                ProjectInstallState::FreshComplete(_) => {
                    let entry_key = &listed_files[fi].entries[ei].0;
                    match entry_verdicts[fi].get(entry_key) {
                        Some(info) if info.verdict == Verdict::Missing => {
                            let product_clean_missing = product_install
                                .map(ProductInstall::missing_candidate)
                                .unwrap_or(false);
                            if info.matched == 0 && product_clean_missing {
                                selected_pos = Some((fi, ei));
                                if bundled_excluded_count > 0 {
                                    (
                                        AssetSetImportStatus::Ready,
                                        "未導入のため選択しました（同梱の VPM パッケージは除外しています）",
                                    )
                                } else {
                                    (
                                        AssetSetImportStatus::Ready,
                                        "未導入のためインポート候補として選択しました",
                                    )
                                }
                            } else {
                                (
                                    AssetSetImportStatus::Review,
                                    "一部のファイルが対象プロジェクトに一致するため自動選択していません。内容を確認してください",
                                )
                            }
                        }
                        Some(info) if info.verdict == Verdict::Unknown => (
                            AssetSetImportStatus::Unknown,
                            "固有の GUID がないため導入状況を判定できません",
                        ),
                        Some(info) if info.verdict == Verdict::Bundled => (
                            AssetSetImportStatus::Review,
                            "VPM パッケージの同梱版です。ALCOM 等での導入を確認してください",
                        ),
                        Some(_) => (AssetSetImportStatus::Review, "導入状況を確認してください"),
                        None => (
                            AssetSetImportStatus::Unknown,
                            "このファイルの索引が未作成または古いため導入状況を判定できません",
                        ),
                    }
                }
            }
        };

        let files = listed_files
            .into_iter()
            .enumerate()
            .map(|(fi, lf)| AssetSetImportFile {
                path_key: path_key(&lf.display_path),
                path: lf.display_path,
                name: lf.name,
                entries: lf
                    .entries
                    .into_iter()
                    .enumerate()
                    .map(|(ei, (entry, name))| AssetSetImportEntry {
                        entry,
                        name,
                        selected: selected_pos == Some((fi, ei)),
                    })
                    .collect(),
            })
            .collect();

        items.push(AssetSetImportItem {
            booth_id: booth_id.clone(),
            title: product.title.clone(),
            status,
            reason: reason.into(),
            files,
        });
    }

    AssetSetImportPlan {
        items,
        project_name,
    }
}

/// `prepare_asset_set_import` の要求を、現在のセット・ライブラリ・ファイル実体に対して検証する。
/// 戻り値は `unity_handoff::review` にそのまま渡せる `(正規化済みパス, entries)` の列。
pub(crate) fn validate_prepare_request(
    ctx: &SetContext,
    selections: &[AssetSetImportSelection],
    request_id: &str,
    target: Option<&UnityTarget>,
) -> Result<Vec<(String, Vec<String>)>, String> {
    if request_id.is_empty() || request_id.len() > MAX_REQUEST_ID_LEN {
        return Err("検査の識別子が正しくありません".into());
    }
    if let Some(t) = target
        && (t.pid == 0 || t.window.trim().is_empty())
    {
        return Err("渡す先の Unity の指定が正しくありません".into());
    }
    if selections.is_empty() {
        return Err("インポートするパッケージを選んでください".into());
    }
    if selections.len() > MAX_PREPARE_FILES {
        return Err(format!(
            "一度に検査できるファイルは {MAX_PREPARE_FILES} 件までです"
        ));
    }

    let set_booth_ids: HashSet<&str> = ctx.entries.iter().map(|e| e.booth_id.as_str()).collect();
    let mut remote_state = RemoteProbeState::probe(&ctx.remote);
    let mut owned_cache: HashMap<String, HashSet<String>> = HashMap::new();
    let mut list_cache: HashMap<String, unity_import::UnityPackageList> = HashMap::new();
    let mut seen_packages: HashSet<(String, String)> = HashSet::new();
    let mut total_packages = 0usize;
    let mut handoff_files: Vec<(String, Vec<String>)> = Vec::with_capacity(selections.len());

    for sel in selections {
        let booth_id = sel.booth_id.trim();
        if booth_id.is_empty() || !set_booth_ids.contains(booth_id) {
            return Err("現在のセットに含まれていない商品は渡せません".into());
        }
        let Some(product) = ctx.products.get(booth_id) else {
            return Err("ライブラリに存在しない商品は渡せません".into());
        };
        if product.excluded {
            return Err("除外された商品は渡せません".into());
        }
        if sel.entries.is_empty() {
            return Err("各ファイルで 1 件以上のパッケージを選んでください".into());
        }

        let source = unity_import::allowed_source(&sel.path, &ctx.library, &ctx.remote)?;
        let source_display = source.display().to_string();
        let source_key = path_key(&source_display);

        // 指定ファイルが実際にその商品に属しているか確認する（他商品・未関連ファイルのすり替え防止）。
        let owned = owned_cache.entry(booth_id.to_string()).or_insert_with(|| {
            collect_product_files(
                booth_id,
                product,
                &ctx.library,
                &ctx.remote,
                &mut remote_state,
                true,
            )
            .sources
            .into_iter()
            .map(|s| path_key(&s.path.display().to_string()))
            .collect()
        });
        if !owned.contains(&source_key) {
            return Err(
                "指定されたファイルは対象商品のライブラリ登録ファイルと一致しません".into(),
            );
        }

        let list = match list_cache.get(&source_key) {
            Some(cached) => cached,
            None => {
                let listed = unity_import::list_packages(&source)?;
                list_cache.insert(source_key.clone(), listed);
                list_cache.get(&source_key).unwrap()
            }
        };
        if list.truncated {
            return Err("書庫の一覧を最後まで確認できないため渡せません".into());
        }
        if !matches!(list.kind, "package" | "zip") || list.packages.is_empty() {
            return Err(
                "一括インポートの対象は .unitypackage 単体または対応書庫内の .unitypackage のみです"
                    .into(),
            );
        }

        if list.kind == "package" {
            if sel.entries.len() != 1 || !sel.entries[0].is_empty() {
                return Err("単体の .unitypackage の指定が正しくありません".into());
            }
            if !seen_packages.insert((source_key.clone(), String::new())) {
                return Err("同じパッケージが重複して指定されています".into());
            }
            total_packages += 1;
            if total_packages > MAX_PREPARE_PACKAGES {
                return Err(format!(
                    "一度に検査できるパッケージは {MAX_PREPARE_PACKAGES} 件までです"
                ));
            }
            handoff_files.push((source_display, vec![String::new()]));
        } else {
            let mut archive_entries = HashSet::new();
            for pkg in &list.packages {
                if !archive_entries.insert(pkg.entry.as_str()) {
                    return Err("書庫内に同名のパッケージ経路が重複しているため渡せません".into());
                }
            }
            let mut validated_entries = Vec::with_capacity(sel.entries.len());
            for entry in &sel.entries {
                if entry.is_empty() || !archive_entries.contains(entry.as_str()) {
                    return Err("書庫内に存在しないパッケージが指定されています".into());
                }
                if !seen_packages.insert((source_key.clone(), entry.clone())) {
                    return Err("同じパッケージが重複して指定されています".into());
                }
                total_packages += 1;
                if total_packages > MAX_PREPARE_PACKAGES {
                    return Err(format!(
                        "一度に検査できるパッケージは {MAX_PREPARE_PACKAGES} 件までです"
                    ));
                }
                validated_entries.push(entry.clone());
            }
            handoff_files.push((source_display, validated_entries));
        }
    }

    Ok(handoff_files)
}

/// `plan_asset_set_import` の本体（`spawn_blocking` 内から呼ぶ）。
pub(crate) fn plan_blocking(
    app: &AppHandle,
    set_id: &str,
    target: Option<&UnityTarget>,
) -> Result<AssetSetImportPlan, String> {
    use tauri::Manager;
    let ctx = {
        let state = app.state::<crate::AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        load_set_context(&connection, set_id)?
    };
    let resolved_project = crate::commands::instance_project(app, target).map(|project| {
        let stamps = unity_index_store::project_stamps(Path::new(&project.path));
        ResolvedProject { project, stamps }
    });
    if let Some(resolved) = resolved_project.as_ref() {
        if let Ok(plan) = unity_index_jobs::read(app, |index| {
            Ok(build_plan(ctx.clone(), Some(resolved), Some(index)))
        }) {
            return Ok(plan);
        }
        return Ok(build_plan(ctx, Some(resolved), None));
    }
    Ok(build_plan(ctx, None, None))
}

/// `prepare_asset_set_import` の本体（`spawn_blocking` 内から呼ぶ）。
pub(crate) fn prepare_blocking(
    app: &AppHandle,
    set_id: &str,
    target: Option<UnityTarget>,
    request_id: String,
    files: Vec<AssetSetImportSelection>,
    expected_project: Option<&str>,
) -> Result<Review, String> {
    use tauri::Manager;
    let ctx = {
        let state = app.state::<crate::AppState>();
        let connection = state
            .db
            .lock()
            .map_err(|_| "データベースをロックできません".to_string())?;
        load_set_context(&connection, set_id)?
    };
    let handoff_files = validate_prepare_request(&ctx, &files, &request_id, target.as_ref())?;
    // Capture the project on the batch itself so a later busy retry or
    // continuation must still pass the same window and folder checks.
    unity_handoff::review_for_project(
        app,
        Owner::Desktop(LaunchMode::Unity, target),
        Some(request_id),
        &handoff_files,
        None,
        expected_project,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unity_index::tests::{guid, package as make_pkg};
    use crate::unity_index_store::Source;
    use crate::unity_projects::VpmPackage;
    use serde_json::json;
    use std::fs;
    use std::io::Write;
    use tempfile::TempDir;

    fn open_test_db(library: &Path, remote: Option<&Path>) -> Connection {
        let conn = crate::db::open_memory().unwrap();
        db::set_setting(&conn, "library_folder", &library.display().to_string()).unwrap();
        if let Some(r) = remote {
            db::set_setting(&conn, "remote_library_folder", &r.display().to_string()).unwrap();
        }
        conn
    }

    fn insert_product(conn: &Connection, booth_id: &str, title: &str) {
        conn.execute(
            "INSERT INTO products (booth_id, title, imported_at, updated_at) VALUES (?1, ?2, 't', 't')",
            params![booth_id, title],
        )
        .unwrap();
    }

    fn exclude_product(conn: &Connection, booth_id: &str) {
        conn.execute(
            "INSERT INTO product_exclusions (booth_id, excluded_at) VALUES (?1, 't')",
            params![booth_id],
        )
        .unwrap();
    }

    fn insert_download(
        conn: &Connection,
        booth_id: &str,
        variation: &str,
        filename: &str,
        local_path: Option<&Path>,
    ) {
        conn.execute(
            "INSERT INTO product_files (booth_id, variation, filename, downloaded, local_path)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                booth_id,
                variation,
                filename,
                i32::from(local_path.is_some()),
                local_path.map(|p| p.display().to_string()),
            ],
        )
        .unwrap();
    }

    fn insert_local_file(conn: &Connection, booth_id: &str, path: &Path) {
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let size = fs::metadata(path).map(|m| m.len() as i64).unwrap_or(0);
        conn.execute(
            "INSERT INTO local_files (path, filename, is_dir, size, linked_product_id, scanned_at)
             VALUES (?1, ?2, 0, ?3, ?4, 't')",
            params![path.display().to_string(), name, size, booth_id],
        )
        .unwrap();
    }

    fn apply_set(conn: &mut Connection, value: serde_json::Value) -> String {
        let action: db::asset_sets::Action = serde_json::from_value(value).unwrap();
        let mutation = db::asset_sets::apply(conn, action).unwrap();
        serde_json::to_value(&mutation).unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn pkg_bytes(guids: &[(String, &str, &[u8])]) -> Vec<u8> {
        let entries: Vec<(String, &str, Option<&[u8]>)> = guids
            .iter()
            .map(|(g, p, b)| (g.clone(), *p, Some(*b)))
            .collect();
        make_pkg(&entries)
    }

    fn write_unitypackage(path: &Path, guids: &[(String, &str, &[u8])]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, pkg_bytes(guids)).unwrap();
    }

    fn write_zip(path: &Path, entries: &[(&str, Vec<u8>)]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let file = fs::File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for (name, bytes) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
    }

    fn create_unity_project_dir(
        root: &Path,
        metas: &[(&str, &str, &[u8])],
        vpm: &[(&str, &str)],
    ) -> ResolvedProject {
        let assets = root.join("Assets");
        let packages_dir = root.join("Packages");
        let settings_dir = root.join("ProjectSettings");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir_all(&packages_dir).unwrap();
        fs::create_dir_all(&settings_dir).unwrap();
        fs::write(
            settings_dir.join("ProjectVersion.txt"),
            "m_EditorVersion: 2022.3.22f1\n",
        )
        .unwrap();
        for (rel, guid_hex, content) in metas {
            let file_path = assets.join(rel);
            if let Some(parent) = file_path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&file_path, content).unwrap();
            fs::write(
                format!("{}.meta", file_path.display()),
                format!("fileFormatVersion: 2\nguid: {guid_hex}\n"),
            )
            .unwrap();
        }
        let mut locked = serde_json::Map::new();
        for (name, version) in vpm {
            locked.insert((*name).into(), json!({ "version": version }));
            let pkg_dir = packages_dir.join(name);
            fs::create_dir_all(&pkg_dir).unwrap();
        }
        fs::write(
            packages_dir.join("vpm-manifest.json"),
            serde_json::to_string(&json!({ "dependencies": {}, "locked": locked })).unwrap(),
        )
        .unwrap();
        let id = crate::unity_projects::project_id(
            &root.display().to_string(),
            crate::unity::Os::current(),
        );
        let project = UnityProject {
            id,
            name: "ManukaProject".into(),
            path: root.display().to_string(),
            state: "ok",
            version: "2022.3.22f1".into(),
            kind: "avatar",
            packages: vpm
                .iter()
                .map(|(n, v)| VpmPackage {
                    name: (*n).into(),
                    version: (*v).into(),
                })
                .collect(),
            source: "manual",
            hidden: false,
            running: "open",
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
        let stamps = unity_index_store::project_stamps(root);
        ResolvedProject { project, stamps }
    }

    fn scan_into_index(index: &mut Connection, sources: &[Source], resolved: &ResolvedProject) {
        unity_index_store::refresh(index, sources, |_, _| {}, || false).unwrap();
        let vpm: Vec<(String, String)> = resolved
            .project
            .packages
            .iter()
            .map(|p| (p.name.clone(), p.version.clone()))
            .collect();
        unity_index_store::scan_project(
            index,
            &resolved.project.id,
            Path::new(&resolved.project.path),
            &vpm,
        )
        .unwrap();
    }

    #[test]
    fn aggregates_root_and_folders_excluding_base_and_deduplicates_files() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        fs::create_dir_all(&lib).unwrap();
        let mut conn = open_test_db(&lib, None);
        for (id, title) in [
            ("1001", "ドレス"),
            ("1002", "共通ギミック"),
            ("1003", "外したギミック"),
            ("1004", "髪型"),
        ] {
            insert_product(&conn, id, title);
        }
        let parent = apply_set(
            &mut conn,
            json!({"type":"create","name":"いつもの","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":parent,"entry":{"boothId":"1002","files":["g.zip"]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":parent,"entry":{"boothId":"1003","files":["removed.zip"]}}),
        );

        let child = apply_set(
            &mut conn,
            json!({"type":"create","name":"春改変","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":child,"entry":{"boothId":"1001","files":["a.zip"]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":child,"entry":{"boothId":"1002","files":["g.zip","extra.zip"]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"fork","setId":child,"parentId":parent}),
        );
        let loaded = db::asset_sets::load(&conn, &child).unwrap();
        let folder_id = serde_json::to_value(&loaded).unwrap()["folders"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        // フォルダから 1003 を外す（base には 1003 が残る）
        apply_set(
            &mut conn,
            json!({"type":"remove","setId":child,"folderId":folder_id,"boothId":"1003"}),
        );
        // フォルダに 1004 を追加
        apply_set(
            &mut conn,
            json!({"type":"put","setId":child,"folderId":folder_id,"entry":{"boothId":"1004","files":["hair.unitypackage"]}}),
        );

        let ctx = load_set_context(&conn, &child).unwrap();
        let ids: Vec<&str> = ctx.entries.iter().map(|e| e.booth_id.as_str()).collect();
        assert_eq!(ids, vec!["1001", "1002", "1004"]);
        assert_eq!(ctx.entries[0].files, vec!["a.zip"]);
        assert_eq!(ctx.entries[1].files, vec!["g.zip", "extra.zip"]);
        assert_eq!(ctx.entries[2].files, vec!["hair.unitypackage"]);
    }

    #[test]
    fn plan_classifies_installed_ready_missing_unknown_review_safely() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let proj_dir = dir.path().join("proj");
        fs::create_dir_all(&lib).unwrap();
        let mut conn = open_test_db(&lib, None);

        // 1001: 未導入の単体 .unitypackage -> Ready & selected: true, entry == ""
        insert_product(&conn, "1001", "未導入衣装");
        let p_ready = lib.join("1001").join("ReadyDress.unitypackage");
        let g_ready = guid(1);
        write_unitypackage(
            &p_ready,
            &[(g_ready.clone(), "Assets/Ready/dress.mat", b"ready")],
        );
        insert_download(
            &conn,
            "1001",
            "通常",
            "ReadyDress.unitypackage",
            Some(&p_ready),
        );

        // 1002: 導入済み ZIP -> Installed & selected: false
        insert_product(&conn, "1002", "導入済み髪");
        let p_inst = lib.join("1002").join("Hair.zip");
        let g_inst = guid(2);
        write_zip(
            &p_inst,
            &[(
                "Hair/Main.unitypackage",
                pkg_bytes(&[(g_inst.clone(), "Assets/Hair/hair.prefab", b"hair")]),
            )],
        );
        insert_download(&conn, "1002", "通常", "Hair.zip", Some(&p_inst));

        // 1003: 複数候補 (ZIP 内に 2 個の .unitypackage) -> Review & selected: false
        insert_product(&conn, "1003", "複数版アクセ");
        let p_multi = lib.join("1003").join("Multi.zip");
        write_zip(
            &p_multi,
            &[
                (
                    "Manuka/Acc.unitypackage",
                    pkg_bytes(&[(guid(3), "Assets/Acc/m.mat", b"m")]),
                ),
                (
                    "Shinano/Acc.unitypackage",
                    pkg_bytes(&[(guid(4), "Assets/Acc/s.mat", b"s")]),
                ),
            ],
        );
        insert_download(&conn, "1003", "通常", "Multi.zip", Some(&p_multi));

        // 1004: 除外商品 -> Missing & files empty
        insert_product(&conn, "1004", "除外品");
        exclude_product(&conn, "1004");
        let p_excl = lib.join("1004").join("Excl.unitypackage");
        write_unitypackage(&p_excl, &[(guid(5), "Assets/Excl/a.mat", b"x")]);
        insert_download(&conn, "1004", "通常", "Excl.unitypackage", Some(&p_excl));

        // 1005: 未取得商品 -> Missing
        insert_product(&conn, "1005", "未取得ギミック");
        insert_download(&conn, "1005", "通常", "NotYet.zip", None);

        // 1006: 削除済み商品（セットには残る） -> Missing
        insert_product(&conn, "1006", "削除予定");

        // 1007: 素材のみ ZIP (looseZip) -> Missing (対象外)
        insert_product(&conn, "1007", "テクスチャのみ");
        let p_loose = lib.join("1007").join("Tex.zip");
        write_zip(&p_loose, &[("eye.png", b"PNGDATA".to_vec())]);
        insert_download(&conn, "1007", "通常", "Tex.zip", Some(&p_loose));

        // 1008: 未索引の単体パッケージ -> Unknown & selected: false
        insert_product(&conn, "1008", "未索引アイテム");
        let p_unindexed = lib.join("1008").join("New.unitypackage");
        write_unitypackage(&p_unindexed, &[(guid(8), "Assets/New/n.mat", b"n")]);
        insert_download(
            &conn,
            "1008",
            "通常",
            "New.unitypackage",
            Some(&p_unindexed),
        );

        // 1009: 一部導入済み -> Review & selected: false
        insert_product(&conn, "1009", "一部導入ギミック");
        let p_partial = lib.join("1009").join("Partial.unitypackage");
        let g_p1 = guid(9);
        let g_p2 = guid(10);
        write_unitypackage(
            &p_partial,
            &[
                (g_p1.clone(), "Assets/Part/a.mat", b"a"),
                (g_p2.clone(), "Assets/Part/b.mat", b"b"),
            ],
        );
        insert_download(
            &conn,
            "1009",
            "通常",
            "Partial.unitypackage",
            Some(&p_partial),
        );

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"テストセット","avatarIds":[]}),
        );
        for id in [
            "1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "1009",
        ] {
            apply_set(
                &mut conn,
                json!({"type":"put","setId":set_id,"entry":{"boothId":id,"files":[]}}),
            );
        }
        conn.execute("DELETE FROM products WHERE booth_id = '1006'", [])
            .unwrap();

        let resolved = create_unity_project_dir(
            &proj_dir,
            &[
                ("Hair/hair.prefab", &g_inst, b"hair"),
                ("Part/a.mat", &g_p1, b"a"),
            ],
            &[],
        );
        let mut index = unity_index_store::open_memory();
        scan_into_index(
            &mut index,
            &[
                Source {
                    booth_id: "1001".into(),
                    path: p_ready.clone(),
                },
                Source {
                    booth_id: "1002".into(),
                    path: p_inst.clone(),
                },
                Source {
                    booth_id: "1003".into(),
                    path: p_multi.clone(),
                },
                Source {
                    booth_id: "1009".into(),
                    path: p_partial.clone(),
                },
            ],
            &resolved,
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();
        let plan = build_plan(ctx, Some(&resolved), Some(&index));
        assert_eq!(plan.project_name.as_deref(), Some("ManukaProject"));
        assert_eq!(plan.items.len(), 9);

        // 1001: Ready, standalone entry == "", selected == true
        assert_eq!(plan.items[0].booth_id, "1001");
        assert_eq!(plan.items[0].status, AssetSetImportStatus::Ready);
        assert_eq!(plan.items[0].files.len(), 1);
        assert_eq!(plan.items[0].files[0].entries.len(), 1);
        assert_eq!(plan.items[0].files[0].entries[0].entry, "");
        assert_eq!(
            plan.items[0].files[0].entries[0].name,
            "ReadyDress.unitypackage"
        );
        assert!(plan.items[0].files[0].entries[0].selected);

        // 1002: Installed, selected == false
        assert_eq!(plan.items[1].status, AssetSetImportStatus::Installed);
        assert!(!plan.items[1].files[0].entries[0].selected);

        // 1003: Review (複数候補), 同名ベース名のため書庫内パスを表示、どちらも未選択
        assert_eq!(plan.items[2].status, AssetSetImportStatus::Review);
        assert_eq!(plan.items[2].files[0].entries.len(), 2);
        assert!(plan.items[2].files[0].entries.iter().all(|e| !e.selected));
        assert_eq!(
            plan.items[2].files[0].entries[0].name,
            "Manuka/Acc.unitypackage"
        );
        assert_eq!(
            plan.items[2].files[0].entries[1].name,
            "Shinano/Acc.unitypackage"
        );

        // 1004: 除外 -> Missing & files empty
        assert_eq!(plan.items[3].status, AssetSetImportStatus::Missing);
        assert!(plan.items[3].files.is_empty());
        assert!(plan.items[3].reason.contains("除外"));

        // 1005: 未取得 -> Missing & files empty
        assert_eq!(plan.items[4].status, AssetSetImportStatus::Missing);
        assert!(plan.items[4].files.is_empty());

        // 1006: 削除済み -> Missing & files empty
        assert_eq!(plan.items[5].status, AssetSetImportStatus::Missing);
        assert!(plan.items[5].files.is_empty());

        // 1007: looseZip -> Missing & files empty
        assert_eq!(plan.items[6].status, AssetSetImportStatus::Missing);
        assert!(plan.items[6].files.is_empty());

        // 1008: 未索引 -> Unknown & selected == false
        assert_eq!(plan.items[7].status, AssetSetImportStatus::Unknown);
        assert_eq!(plan.items[7].files.len(), 1);
        assert!(!plan.items[7].files[0].entries[0].selected);

        // 1009: 一部導入済み -> Review & selected == false
        assert_eq!(plan.items[8].status, AssetSetImportStatus::Review);
        assert!(!plan.items[8].files[0].entries[0].selected);
    }

    #[test]
    fn plan_respects_pinned_file_and_rejects_auto_select_when_stale_or_unacquired_sibling() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let proj_dir = dir.path().join("proj");
        fs::create_dir_all(&lib).unwrap();
        let mut conn = open_test_db(&lib, None);

        // 2001: 2つのファイルがあるがセットで Manuka.zip を指定 -> Ready & selected: true
        insert_product(&conn, "2001", "複数対応衣装");
        let p_manuka = lib.join("2001").join("Manuka.zip");
        let p_shinano = lib.join("2001").join("Shinano.zip");
        write_zip(
            &p_manuka,
            &[(
                "Manuka.unitypackage",
                pkg_bytes(&[(guid(21), "Assets/M/a.mat", b"m")]),
            )],
        );
        write_zip(
            &p_shinano,
            &[(
                "Shinano.unitypackage",
                pkg_bytes(&[(guid(22), "Assets/S/a.mat", b"s")]),
            )],
        );
        insert_download(&conn, "2001", "通常", "Manuka.zip", Some(&p_manuka));
        insert_download(&conn, "2001", "通常", "Shinano.zip", Some(&p_shinano));

        // 2002: ファイル未指定で、手元 1 件 + 未取得 1 件 -> Review (根拠が弱い版は自動選択しない)
        insert_product(&conn, "2002", "他版未取得の衣装");
        let p_only = lib.join("2002").join("v1.unitypackage");
        write_unitypackage(&p_only, &[(guid(23), "Assets/V1/a.mat", b"1")]);
        insert_download(&conn, "2002", "通常", "v1.unitypackage", Some(&p_only));
        insert_download(&conn, "2002", "通常", "v2.unitypackage", None);

        // 2003: セットで指定したファイルが欠損、別ファイルが実在 -> Review & selected: false
        insert_product(&conn, "2003", "旧版指定の衣装");
        let p_v2 = lib.join("2003").join("Dress_v2.unitypackage");
        write_unitypackage(&p_v2, &[(guid(24), "Assets/V2/a.mat", b"2")]);
        insert_download(&conn, "2003", "通常", "Dress_v2.unitypackage", Some(&p_v2));

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"指定テスト","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"2001","files":["Manuka.zip"]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"2002","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"2003","files":["Dress_v1.unitypackage"]}}),
        );

        let resolved = create_unity_project_dir(&proj_dir, &[], &[]);
        let mut index = unity_index_store::open_memory();
        scan_into_index(
            &mut index,
            &[
                Source {
                    booth_id: "2001".into(),
                    path: p_manuka.clone(),
                },
                Source {
                    booth_id: "2001".into(),
                    path: p_shinano.clone(),
                },
                Source {
                    booth_id: "2002".into(),
                    path: p_only.clone(),
                },
                Source {
                    booth_id: "2003".into(),
                    path: p_v2.clone(),
                },
            ],
            &resolved,
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();
        let plan = build_plan(ctx.clone(), Some(&resolved), Some(&index));
        assert_eq!(plan.items[0].status, AssetSetImportStatus::Ready);
        assert_eq!(plan.items[0].files.len(), 1);
        assert_eq!(plan.items[0].files[0].name, "Manuka.zip");
        assert!(plan.items[0].files[0].entries[0].selected);

        assert_eq!(plan.items[1].status, AssetSetImportStatus::Review);
        assert!(!plan.items[1].files[0].entries[0].selected);

        assert_eq!(plan.items[2].status, AssetSetImportStatus::Review);
        assert_eq!(plan.items[2].files.len(), 1);
        assert!(!plan.items[2].files[0].entries[0].selected);

        // プロジェクトの判定が古くなったら 2001 も自動選択しない (Unknown)
        unity_index_store::mark_project_stale(&index, &resolved.project.id).unwrap();
        let stale_plan = build_plan(ctx.clone(), Some(&resolved), Some(&index));
        assert_eq!(stale_plan.items[0].status, AssetSetImportStatus::Unknown);
        assert!(!stale_plan.items[0].files[0].entries[0].selected);

        // プロジェクト不明 (target 不一致など) でも自動選択しない
        let no_proj_plan = build_plan(ctx, None, Some(&index));
        assert_eq!(no_proj_plan.project_name, None);
        assert_eq!(no_proj_plan.items[0].status, AssetSetImportStatus::Unknown);
        assert!(!no_proj_plan.items[0].files[0].entries[0].selected);
    }

    #[test]
    fn plan_excludes_bundled_vpm_and_detects_project_stamp_drift() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let proj_dir = dir.path().join("proj");
        fs::create_dir_all(&lib).unwrap();
        let mut conn = open_test_db(&lib, None);

        insert_product(&conn, "3001", "lilToon同梱衣装");
        let g_dress = guid(31);
        let g_vpm = guid(32);
        let p_zip = lib.join("3001").join("Outfit.zip");
        write_zip(
            &p_zip,
            &[
                (
                    "Outfit.unitypackage",
                    pkg_bytes(&[(g_dress.clone(), "Assets/Outfit/d.mat", b"d")]),
                ),
                (
                    "lilToon.unitypackage",
                    pkg_bytes(&[(g_vpm.clone(), "Assets/lilToon/s.shader", b"s")]),
                ),
            ],
        );
        insert_download(&conn, "3001", "通常", "Outfit.zip", Some(&p_zip));
        insert_product(&conn, "3002", "単体スタンプ確認衣装");
        let p_single = lib.join("3002").join("Single.unitypackage");
        write_unitypackage(&p_single, &[(guid(33), "Assets/Single/a.mat", b"a")]);
        insert_download(
            &conn,
            "3002",
            "通常",
            "Single.unitypackage",
            Some(&p_single),
        );

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"VPMテスト","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"3001","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"3002","files":[]}}),
        );

        let mut resolved =
            create_unity_project_dir(&proj_dir, &[], &[("jp.lilxyzw.liltoon", "1.7.0")]);
        // Packages/jp.lilxyzw.liltoon に .meta を置いて VPM 持ち主を認識させる
        let vpm_pkg = proj_dir.join("Packages").join("jp.lilxyzw.liltoon");
        fs::write(vpm_pkg.join("s.shader"), b"s").unwrap();
        fs::write(
            vpm_pkg.join("s.shader.meta"),
            format!("fileFormatVersion: 2\nguid: {g_vpm}\n"),
        )
        .unwrap();
        resolved.stamps = unity_index_store::project_stamps(&proj_dir);

        let mut index = unity_index_store::open_memory();
        scan_into_index(
            &mut index,
            &[
                Source {
                    booth_id: "3001".into(),
                    path: p_zip.clone(),
                },
                Source {
                    booth_id: "3002".into(),
                    path: p_single.clone(),
                },
            ],
            &resolved,
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();
        let plan = build_plan(ctx.clone(), Some(&resolved), Some(&index));
        assert_eq!(plan.items[0].status, AssetSetImportStatus::Ready);
        assert_eq!(plan.items[0].files[0].entries.len(), 2);
        assert!(plan.items[0].files[0].entries[0].selected);
        assert!(!plan.items[0].files[0].entries[1].selected);
        assert_eq!(plan.items[1].status, AssetSetImportStatus::Ready);
        assert!(plan.items[1].files[0].entries[0].selected);

        // ディスク上のファイルが索引後に書き換わった場合は新鮮な判定を使わず Unknown
        write_unitypackage(
            &p_single,
            &[(guid(33), "Assets/Single/a.mat", b"modified-after-index")],
        );
        let modified_plan = build_plan(ctx.clone(), Some(&resolved), Some(&index));
        assert_eq!(modified_plan.items[1].status, AssetSetImportStatus::Unknown);
        assert!(!modified_plan.items[1].files[0].entries[0].selected);

        // Assets に新しいファイルが増えてスタンプが変化したら古くなったとみなして自動選択しない
        fs::write(proj_dir.join("Assets").join("added.txt"), b"x").unwrap();
        resolved.stamps = unity_index_store::project_stamps(&proj_dir);
        let drifted = build_plan(ctx, Some(&resolved), Some(&index));
        // 2 パッケージ書庫は同梱除外ができなくなるため Review・未選択
        assert_eq!(drifted.items[0].status, AssetSetImportStatus::Review);
        assert!(
            drifted.items[0].files[0]
                .entries
                .iter()
                .all(|e| !e.selected)
        );
        // 単体パッケージはプロジェクト古いため Unknown・未選択
        assert_eq!(drifted.items[1].status, AssetSetImportStatus::Unknown);
        assert!(!drifted.items[1].files[0].entries[0].selected);
    }

    #[test]
    fn plan_handles_partial_project_scan_and_other_edition_installed() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let proj_dir = dir.path().join("proj");
        fs::create_dir_all(&lib).unwrap();
        let mut conn = open_test_db(&lib, None);

        // 8001: EditionA は導入済み、セットでは未導入の EditionB を指定 -> Review (自動選択しない)
        insert_product(&conn, "8001", "版違い衣装");
        let g_a = guid(81);
        let g_b = guid(82);
        let p_a = lib.join("8001").join("EditionA.unitypackage");
        let p_b = lib.join("8001").join("EditionB.unitypackage");
        write_unitypackage(&p_a, &[(g_a.clone(), "Assets/E/a.mat", b"a")]);
        write_unitypackage(&p_b, &[(g_b.clone(), "Assets/E/b.mat", b"b")]);
        insert_download(&conn, "8001", "A", "EditionA.unitypackage", Some(&p_a));
        insert_download(&conn, "8001", "B", "EditionB.unitypackage", Some(&p_b));

        // 8002: 未導入の単体パッケージ（partial scan では Unknown になることを確認）
        insert_product(&conn, "8002", "未導入小物");
        let p_c = lib.join("8002").join("Prop.unitypackage");
        write_unitypackage(&p_c, &[(guid(83), "Assets/P/c.mat", b"c")]);
        insert_download(&conn, "8002", "通常", "Prop.unitypackage", Some(&p_c));

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"版違い","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"8001","files":["EditionB.unitypackage"]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"8002","files":[]}}),
        );

        let resolved = create_unity_project_dir(&proj_dir, &[("E/a.mat", &g_a, b"a")], &[]);
        let mut index = unity_index_store::open_memory();
        scan_into_index(
            &mut index,
            &[
                Source {
                    booth_id: "8001".into(),
                    path: p_a.clone(),
                },
                Source {
                    booth_id: "8001".into(),
                    path: p_b.clone(),
                },
                Source {
                    booth_id: "8002".into(),
                    path: p_c.clone(),
                },
            ],
            &resolved,
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();
        let plan = build_plan(ctx.clone(), Some(&resolved), Some(&index));
        assert_eq!(plan.items[0].status, AssetSetImportStatus::Review);
        assert!(!plan.items[0].files[0].entries[0].selected);
        assert_eq!(plan.items[1].status, AssetSetImportStatus::Ready);
        assert!(plan.items[1].files[0].entries[0].selected);

        // プロジェクト走査が途中まで (complete = 0) のときは未導入を断定しない (Unknown)
        index
            .execute(
                "UPDATE project_scans SET complete = 0 WHERE project_id = ?1",
                params![&resolved.project.id],
            )
            .unwrap();
        let partial_plan = build_plan(ctx, Some(&resolved), Some(&index));
        assert_eq!(partial_plan.items[0].status, AssetSetImportStatus::Review);
        assert_eq!(partial_plan.items[1].status, AssetSetImportStatus::Unknown);
        assert!(!partial_plan.items[1].files[0].entries[0].selected);
    }

    #[test]
    fn validate_prepare_accepts_remote_owned_file_and_rejects_corrupt_archive() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let remote = dir.path().join("remote");
        fs::create_dir_all(&lib).unwrap();
        fs::create_dir_all(&remote).unwrap();
        let mut conn = open_test_db(&lib, Some(&remote));

        insert_product(&conn, "9001", "リモート商品");
        let p_remote = remote.join("9001").join("Remote.unitypackage");
        write_unitypackage(&p_remote, &[(guid(91), "Assets/R/a.mat", b"r")]);
        insert_download(&conn, "9001", "通常", "Remote.unitypackage", None);

        insert_product(&conn, "9002", "破損書庫商品");
        let p_corrupt = lib.join("9002").join("Broken.zip");
        fs::create_dir_all(p_corrupt.parent().unwrap()).unwrap();
        fs::write(&p_corrupt, b"not-a-valid-zip").unwrap();
        insert_download(&conn, "9002", "通常", "Broken.zip", Some(&p_corrupt));

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"リモート確認","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"9001","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"9002","files":[]}}),
        );
        let ctx = load_set_context(&conn, &set_id).unwrap();

        let plan = build_plan(ctx.clone(), None, None);
        assert_eq!(plan.items[0].files.len(), 1);
        assert_eq!(plan.items[1].status, AssetSetImportStatus::Unknown);
        assert!(plan.items[1].files.is_empty());

        let ok = validate_prepare_request(
            &ctx,
            &[AssetSetImportSelection {
                booth_id: "9001".into(),
                path: p_remote.display().to_string(),
                entries: vec![String::new()],
            }],
            "req-remote",
            None,
        )
        .unwrap();
        assert_eq!(ok.len(), 1);
        assert_eq!(ok[0].1, vec![""]);

        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "9002".into(),
                    path: p_corrupt.display().to_string(),
                    entries: vec!["x.unitypackage".into()],
                }],
                "req-corrupt",
                None,
            )
            .is_err()
        );
    }

    #[test]
    fn plan_deduplicates_local_and_remote_copy_and_handles_offline_remote() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let remote = dir.path().join("remote");
        fs::create_dir_all(&lib).unwrap();
        fs::create_dir_all(&remote).unwrap();

        // CI の一時フォルダと同様、設定パスと実ファイルの正規化後のパスが異なる場合。
        let alias = lib.join("..").join(lib.file_name().unwrap());
        let mut conn = open_test_db(&alias, Some(&remote));
        insert_product(&conn, "4001", "同期済み衣装");
        let local_copy = lib.join("4001").join("Same.unitypackage");
        let remote_copy = remote.join("4001").join("Same.unitypackage");
        write_unitypackage(&local_copy, &[(guid(41), "Assets/Same/a.mat", b"a")]);
        write_unitypackage(&remote_copy, &[(guid(41), "Assets/Same/a.mat", b"a")]);
        insert_download(
            &conn,
            "4001",
            "通常",
            "Same.unitypackage",
            Some(&local_copy),
        );
        insert_local_file(&conn, "4001", &local_copy);
        insert_local_file(&conn, "4001", &remote_copy);

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"重複","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"4001","files":[]}}),
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();
        let plan = build_plan(ctx, None, None);
        assert_eq!(plan.items[0].files.len(), 1);
        assert_eq!(
            path_key(&plan.items[0].files[0].path),
            path_key(
                &fs::canonicalize(&local_copy)
                    .map(|p| library_files::without_verbatim_prefix(&p))
                    .unwrap()
                    .display()
                    .to_string()
            ),
        );

        // リモートが到達不能でローカルに無いファイルは Missing ではなく Unknown
        let missing_remote = dir.path().join("offline_remote");
        let mut conn2 = open_test_db(&lib, Some(&missing_remote));
        insert_product(&conn2, "4002", "リモートのみ衣装");
        insert_download(&conn2, "4002", "通常", "RemoteOnly.zip", None);
        let set_id2 = apply_set(
            &mut conn2,
            json!({"type":"create","name":"オフライン","avatarIds":[]}),
        );
        apply_set(
            &mut conn2,
            json!({"type":"put","setId":set_id2,"entry":{"boothId":"4002","files":[]}}),
        );
        let ctx2 = load_set_context(&conn2, &set_id2).unwrap();
        let plan2 = build_plan(ctx2, None, None);
        assert_eq!(plan2.items[0].status, AssetSetImportStatus::Unknown);
        assert!(plan2.items[0].files.is_empty());
    }

    #[test]
    fn validate_prepare_enforces_set_membership_ownership_roots_and_limits() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&lib).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let mut conn = open_test_db(&lib, None);

        insert_product(&conn, "5001", "セット内衣装");
        insert_product(&conn, "5002", "セット外衣装");
        insert_product(&conn, "5003", "除外商品");
        exclude_product(&conn, "5003");
        insert_product(&conn, "5004", "素材商品");

        let p_in_pkg = lib.join("5001").join("Dress.unitypackage");
        write_unitypackage(&p_in_pkg, &[(guid(51), "Assets/D/a.mat", b"d")]);
        insert_download(&conn, "5001", "通常", "Dress.unitypackage", Some(&p_in_pkg));

        let p_in_zip = lib.join("5001").join("Pack.zip");
        write_zip(
            &p_in_zip,
            &[
                (
                    "A/one.unitypackage",
                    pkg_bytes(&[(guid(52), "Assets/A/a.mat", b"1")]),
                ),
                (
                    "B/two.unitypackage",
                    pkg_bytes(&[(guid(53), "Assets/B/b.mat", b"2")]),
                ),
            ],
        );
        insert_download(&conn, "5001", "通常", "Pack.zip", Some(&p_in_zip));

        let p_other = lib.join("5002").join("Other.unitypackage");
        write_unitypackage(&p_other, &[(guid(54), "Assets/O/a.mat", b"o")]);
        insert_download(&conn, "5002", "通常", "Other.unitypackage", Some(&p_other));

        let p_excl = lib.join("5003").join("Excl.unitypackage");
        write_unitypackage(&p_excl, &[(guid(55), "Assets/E/a.mat", b"e")]);
        insert_download(&conn, "5003", "通常", "Excl.unitypackage", Some(&p_excl));

        let p_loose = lib.join("5004").join("Tex.zip");
        write_zip(&p_loose, &[("a.png", b"png".to_vec())]);
        insert_download(&conn, "5004", "通常", "Tex.zip", Some(&p_loose));
        let p_loose_single = lib.join("5004").join("icon.png");
        fs::write(&p_loose_single, b"png").unwrap();
        insert_download(&conn, "5004", "通常", "icon.png", Some(&p_loose_single));

        let p_outside = outside.join("Out.unitypackage");
        write_unitypackage(&p_outside, &[(guid(56), "Assets/Out/a.mat", b"x")]);
        insert_download(&conn, "5001", "外部", "Out.unitypackage", Some(&p_outside));

        // base にだけ残る商品 (5002) を持つ派生フォルダも作る
        let parent = apply_set(
            &mut conn,
            json!({"type":"create","name":"親","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":parent,"entry":{"boothId":"5002","files":[]}}),
        );
        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"子","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"5001","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"5003","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"5004","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"fork","setId":set_id,"parentId":parent}),
        );
        let loaded = db::asset_sets::load(&conn, &set_id).unwrap();
        let folder_id = serde_json::to_value(&loaded).unwrap()["folders"][0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        apply_set(
            &mut conn,
            json!({"type":"remove","setId":set_id,"folderId":folder_id,"boothId":"5002"}),
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();

        // 正常系: 単体 (entry == "") と書庫内複数エントリ
        let ok = validate_prepare_request(
            &ctx,
            &[
                AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_in_pkg.display().to_string(),
                    entries: vec![String::new()],
                },
                AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_in_zip.display().to_string(),
                    entries: vec!["A/one.unitypackage".into(), "B/two.unitypackage".into()],
                },
            ],
            "req-1",
            None,
        )
        .unwrap();
        assert_eq!(ok.len(), 2);
        assert_eq!(ok[0].1, vec![""]);
        assert_eq!(ok[1].1, vec!["A/one.unitypackage", "B/two.unitypackage"]);

        // 拒否: base にしか無い商品 (5002)
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5002".into(),
                    path: p_other.display().to_string(),
                    entries: vec![String::new()],
                }],
                "req-2",
                None,
            )
            .is_err()
        );

        // 拒否: セット内商品 ID に他商品のパスをすり替え
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_other.display().to_string(),
                    entries: vec![String::new()],
                }],
                "req-3",
                None,
            )
            .is_err()
        );

        // 拒否: 除外商品
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5003".into(),
                    path: p_excl.display().to_string(),
                    entries: vec![String::new()],
                }],
                "req-4",
                None,
            )
            .is_err()
        );

        // 拒否: ルート外ファイル
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_outside.display().to_string(),
                    entries: vec![String::new()],
                }],
                "req-5",
                None,
            )
            .is_err()
        );

        // 拒否: looseZip / loose 単体
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5004".into(),
                    path: p_loose.display().to_string(),
                    entries: vec!["a.png".into()],
                }],
                "req-6",
                None,
            )
            .is_err()
        );
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5004".into(),
                    path: p_loose_single.display().to_string(),
                    entries: vec![String::new()],
                }],
                "req-7",
                None,
            )
            .is_err()
        );

        // 拒否: 同一パッケージの重複指定
        assert!(
            validate_prepare_request(
                &ctx,
                &[
                    AssetSetImportSelection {
                        booth_id: "5001".into(),
                        path: p_in_pkg.display().to_string(),
                        entries: vec![String::new()],
                    },
                    AssetSetImportSelection {
                        booth_id: "5001".into(),
                        path: p_in_pkg.display().to_string(),
                        entries: vec![String::new()],
                    },
                ],
                "req-8",
                None,
            )
            .is_err()
        );

        // 拒否: 単体 .unitypackage に空文字以外の entry
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_in_pkg.display().to_string(),
                    entries: vec!["Dress.unitypackage".into()],
                }],
                "req-9",
                None,
            )
            .is_err()
        );

        // 拒否: 書庫に存在しない entry
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_in_zip.display().to_string(),
                    entries: vec!["Missing.unitypackage".into()],
                }],
                "req-10",
                None,
            )
            .is_err()
        );

        // 拒否: 空の request_id・不正な target・空の selections
        assert!(validate_prepare_request(&ctx, &[], "req-11", None).is_err());
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_in_pkg.display().to_string(),
                    entries: vec![String::new()],
                }],
                "",
                None,
            )
            .is_err()
        );
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "5001".into(),
                    path: p_in_pkg.display().to_string(),
                    entries: vec![String::new()],
                }],
                "req-12",
                Some(&UnityTarget {
                    window: "".into(),
                    pid: 0,
                }),
            )
            .is_err()
        );
    }

    #[test]
    fn validate_prepare_rejects_excess_packages_and_handoff_isolation_succeeds() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        let cache = dir.path().join("cache");
        fs::create_dir_all(&lib).unwrap();
        fs::create_dir_all(&cache).unwrap();
        let mut conn = open_test_db(&lib, None);
        insert_product(&conn, "6001", "大量書庫");

        // 257 件の .unitypackage を含む ZIP を作成し 256 件上限を確認する
        let p_big = lib.join("6001").join("Big.zip");
        let pkg = pkg_bytes(&[(guid(61), "Assets/Big/a.mat", b"b")]);
        let entries: Vec<(String, Vec<u8>)> = (0..=MAX_PREPARE_PACKAGES)
            .map(|i| (format!("p{i:03}.unitypackage"), pkg.clone()))
            .collect();
        let refs: Vec<(&str, Vec<u8>)> = entries
            .iter()
            .map(|(n, b)| (n.as_str(), b.clone()))
            .collect();
        write_zip(&p_big, &refs);
        insert_download(&conn, "6001", "通常", "Big.zip", Some(&p_big));

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"上限","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"6001","files":[]}}),
        );
        let ctx = load_set_context(&conn, &set_id).unwrap();

        let all_names: Vec<String> = entries.iter().map(|(n, _)| n.clone()).collect();
        assert!(
            validate_prepare_request(
                &ctx,
                &[AssetSetImportSelection {
                    booth_id: "6001".into(),
                    path: p_big.display().to_string(),
                    entries: all_names,
                }],
                "req-over",
                None,
            )
            .is_err()
        );

        // 2 件だけなら受理され、unity_handoff の隔離検査も通る
        let ok = validate_prepare_request(
            &ctx,
            &[AssetSetImportSelection {
                booth_id: "6001".into(),
                path: p_big.display().to_string(),
                entries: vec!["p000.unitypackage".into(), "p001.unitypackage".into()],
            }],
            "req-ok",
            None,
        )
        .unwrap();
        let prepared = unity_handoff::prepare_for_test(
            &lib.display().to_string(),
            &cache,
            "",
            &ok[0].0,
            &ok[0].1,
        )
        .unwrap();
        assert_eq!(prepared.len(), 2);
    }

    #[test]
    fn plan_serializes_with_agreed_camel_case_schema() {
        let plan = AssetSetImportPlan {
            project_name: Some("Demo".into()),
            items: vec![AssetSetImportItem {
                booth_id: "1234".into(),
                title: "衣装".into(),
                status: AssetSetImportStatus::Ready,
                reason: "未導入のためインポート候補として選択しました".into(),
                files: vec![AssetSetImportFile {
                    path_key: path_key("C:/Lib/1234/Dress.unitypackage"),
                    path: "C:/Lib/1234/Dress.unitypackage".into(),
                    name: "Dress.unitypackage".into(),
                    entries: vec![AssetSetImportEntry {
                        entry: String::new(),
                        name: "Dress.unitypackage".into(),
                        selected: true,
                    }],
                }],
            }],
        };
        let value = serde_json::to_value(&plan).unwrap();
        assert_eq!(value["projectName"], "Demo");
        let key = &value["items"][0]["files"][0]["pathKey"];
        assert_eq!(key, &path_key("C:/Lib/1234/Dress.unitypackage"));
        assert_eq!(
            key == &path_key("C:/Lib/1234/dress.unitypackage"),
            cfg!(windows)
        );
        assert_eq!(value["items"][0]["boothId"], "1234");
        assert_eq!(value["items"][0]["title"], "衣装");
        assert_eq!(value["items"][0]["status"], "ready");
        assert_eq!(value["items"][0]["files"][0]["entries"][0]["entry"], "");
        assert_eq!(
            value["items"][0]["files"][0]["entries"][0]["selected"],
            true
        );
    }

    #[test]
    fn plan_respects_archive_cap_without_auto_selecting_unchecked_items() {
        let dir = TempDir::new().unwrap();
        let lib = dir.path().join("lib");
        fs::create_dir_all(&lib).unwrap();
        let mut conn = open_test_db(&lib, None);
        insert_product(&conn, "7001", "書庫1");
        insert_product(&conn, "7002", "書庫2");
        let z1 = lib.join("7001").join("a.zip");
        let z2 = lib.join("7002").join("b.zip");
        write_zip(
            &z1,
            &[(
                "a.unitypackage",
                pkg_bytes(&[(guid(71), "Assets/A/a.mat", b"a")]),
            )],
        );
        write_zip(
            &z2,
            &[(
                "b.unitypackage",
                pkg_bytes(&[(guid(72), "Assets/B/b.mat", b"b")]),
            )],
        );
        insert_download(&conn, "7001", "通常", "a.zip", Some(&z1));
        insert_download(&conn, "7002", "通常", "b.zip", Some(&z2));

        let set_id = apply_set(
            &mut conn,
            json!({"type":"create","name":"上限テスト","avatarIds":[]}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"7001","files":[]}}),
        );
        apply_set(
            &mut conn,
            json!({"type":"put","setId":set_id,"entry":{"boothId":"7002","files":[]}}),
        );

        let ctx = load_set_context(&conn, &set_id).unwrap();
        let plan = build_plan_with_cap(ctx, None, None, 1);
        assert_eq!(plan.items[0].files.len(), 1);
        assert_eq!(plan.items[1].status, AssetSetImportStatus::Unknown);
        assert!(plan.items[1].files.is_empty());
        assert!(plan.items[1].reason.contains("書庫が多すぎる"));
    }

    #[test]
    fn commands_require_main_window_and_run_off_ui_thread() {
        let source = include_str!("commands.rs").replace("\r\n", "\n");
        for name in [
            "pub async fn plan_asset_set_import(",
            "pub async fn prepare_asset_set_import(",
        ] {
            let at = source.find(name).unwrap_or_else(|| panic!("{name} exists"));
            let body = &source[at..];
            let body = &body[..body.find("\n}\n").unwrap()];
            assert!(body.contains("require_main(&view)?;"), "{name}");
            assert!(body.contains("spawn_blocking("), "{name}");
        }
    }
}
