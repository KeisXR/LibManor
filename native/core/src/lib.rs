use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    ffi::{CStr, CString, c_char},
    path::PathBuf,
};

use libmanor_domain::{
    asset_sets, booth_category, classifier, compat, download_names as library_files, genre,
    import_data, model, normalize, resolve,
    storage::{Sql, set_setting, setting},
};
mod activity;
mod catalog;
mod classification;
mod file_state;
mod ingest;
mod projection;
mod set_history;
mod thumbnails;
pub use set_history::SetHistory;
pub use thumbnails::purchase_thumbnail;

#[derive(Deserialize)]
struct Request {
    path: PathBuf,
    #[serde(flatten)]
    command: Command,
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Command {
    Load,
    ImportJson {
        json: String,
        revision: Option<u64>,
    },
    MatchFiles {
        folder: PathBuf,
        revision: Option<u64>,
        matches: Option<Vec<ingest::Candidate>>,
    },
    Create {
        name: String,
        ids: Vec<String>,
        avatar_id: Option<String>,
        avatar_ids: Option<Vec<String>>,
    },
    CreateEmpty {
        name: String,
        avatar_id: Option<String>,
        avatar_ids: Option<Vec<String>>,
    },
    Add {
        set_id: String,
        folder_id: Option<String>,
        ids: Vec<String>,
    },
    Rename {
        set_id: String,
        avatar_ids: Option<Vec<String>>,
        name: String,
    },
    Delete {
        set_id: String,
    },
    Duplicate {
        set_id: String,
    },
    SetFolder {
        set_id: String,
        folder_id: Option<String>,
        #[serde(default)]
        name: String,
        #[serde(default)]
        remove: bool,
        #[serde(default)]
        confirmed: bool,
        expected_revision: Option<String>,
    },
    MoveSetProduct {
        set_id: String,
        id: String,
        folder_id: Option<String>,
        destination_id: Option<String>,
        index: Option<usize>,
    },
    CopySetProduct {
        set_id: String,
        folder_id: String,
        id: String,
        destination_id: String,
        destination_folder_id: String,
        expected_files: Vec<String>,
    },
    SetProductFiles {
        set_id: String,
        id: String,
        folder_id: String,
        expected_files: Vec<String>,
        files: Vec<String>,
    },
    UndoSetChange {
        set_id: String,
        revision: u64,
    },
    Remove {
        set_id: String,
        folder_id: Option<String>,
        ids: Vec<String>,
    },
    Pin {
        set_id: String,
    },
    PinGenre {
        name: String,
    },
    Classify {
        ids: Vec<String>,
        genre: Option<String>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SetFolder {
    removal_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    parent_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pending: Option<usize>,
    id: String,
    name: String,
    ids: Vec<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    files_by_product: BTreeMap<String, Vec<String>>,
}

// Keep each occurrence separate. Only Unity's whole-set plan merges them.
fn file_choices(entries: &[asset_sets::Entry]) -> BTreeMap<String, Vec<String>> {
    entries
        .iter()
        .filter(|entry| !entry.files.is_empty() && asset_sets::validate_files(&entry.files).is_ok())
        .map(|entry| (entry.booth_id.clone(), entry.files.clone()))
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Set {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tools: Vec<asset_sets::Tool>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    has_cover: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    cover_path: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    files_by_product: BTreeMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    root_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    folders: Vec<SetFolder>,
    id: String,
    name: String,
    created: i64,
    updated: i64,
    pinned: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    read_only: bool,
    ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    avatar_ids: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Response {
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report: Option<ingest::Report>,
    #[serde(skip_serializing_if = "Option::is_none")]
    changed_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    undo_revision: Option<u64>,
    items: Vec<catalog::Item>,
    worlds: Vec<catalog::Item>,
    avatars: Vec<projection::Avatar>,
    sidebar_avatars: Vec<String>,
    initial_layout: projection::InitialLayout,
    projects: Vec<projection::Project>,
    purchases: Vec<activity::Record>,
    logs: Vec<activity::Record>,
    sample: bool,
    show_adult_images: bool,
    sets: Vec<Set>,
    pinned_genres: Vec<String>,
    asset_genres: Vec<&'static str>,
    world_genres: Vec<&'static str>,
}

const PINNED_GENRES: &str = "uno.pinnedGenres";

fn pinned_genres(db: &Connection) -> Result<Vec<String>, String> {
    let data = setting(db, PINNED_GENRES)?.unwrap_or_else(|| "[]".to_string());
    serde_json::from_str(&data).map_err(|_| "固定したジャンルを読み込めません。".into())
}

fn is_asset_genre_label(name: &str) -> bool {
    matches!(name, "無料" | "未分類") || genre::ASSET_GENRES.iter().any(|&(_, label)| label == name)
}

fn selected(ids: Vec<String>, items: &[catalog::Item]) -> Result<Vec<asset_sets::Entry>, String> {
    let mut available: HashSet<_> = items.iter().map(|p| p.id.as_str()).collect();
    if ids.is_empty() {
        return Err("商品を1件以上選んでください。".into());
    }
    if !ids.iter().all(|id| available.contains(id.as_str())) {
        return Err("選んだ商品が見つかりません。一覧を読み直してください。".into());
    }
    Ok(ids
        .into_iter()
        .filter(|id| available.remove(id.as_str()))
        .map(|booth_id| asset_sets::Entry {
            booth_id,
            files: vec![],
        })
        .collect())
}

// Verify the stored document inside the same transaction that updates it.
fn edit_set(
    db: &mut Connection,
    set_id: &str,
    live: bool,
    edit: impl FnOnce(&Connection, &mut asset_sets::AssetSet) -> Result<bool, String>,
) -> Result<(), String> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    let mut set = asset_sets::load(&tx, set_id)?;
    if live {
        set.ensure_editable(&tx)?;
    }
    if edit(&tx, &mut set)? {
        set.save(&tx)?;
    }
    tx.commit().sql()
}

fn targets(
    avatar_id: Option<String>,
    avatar_ids: Option<Vec<String>>,
    avatars: &[projection::Avatar],
) -> Result<Vec<String>, String> {
    if avatar_id.is_some() && avatar_ids.is_some() {
        return Err("対象アバターを選び直してください。".into());
    }
    let mut ids = avatar_ids.unwrap_or_else(|| avatar_id.into_iter().collect());
    let mut available: HashSet<_> = avatars.iter().map(|a| a.id.as_str()).collect();
    if ids.iter().any(|id| !available.contains(id.as_str())) {
        return Err("対象アバターが見つかりません。".into());
    }
    ids.retain(|id| available.remove(id.as_str()));
    Ok(ids)
}

fn run(bytes: &[u8]) -> Result<Response, String> {
    let request: Request =
        serde_json::from_slice(bytes).map_err(|_| "操作内容を確認してください。")?;
    let import = matches!(
        request.command,
        Command::ImportJson { .. } | Command::MatchFiles { .. }
    );
    if import && !ingest::destination(&request.path) {
        return Err("取り込み専用のライブラリを指定してください。".into());
    }
    let mut db = catalog::open(
        &request.path,
        matches!(request.command, Command::Load | Command::ImportJson { .. }),
    )?;
    let report = match &request.command {
        Command::ImportJson { json, revision } => Some(ingest::import(&mut db, json, *revision)?),
        Command::MatchFiles {
            folder,
            revision,
            matches,
        } => Some(ingest::link(
            &mut db,
            folder,
            *revision,
            matches.as_deref(),
        )?),
        _ => None,
    };
    if let Some(preview) = &report
        && !preview.applied
    {
        return Ok(Response {
            report,
            ..Response::default()
        });
    }
    let projection = projection::load(&db)?;
    let mut items = catalog::list(&db, projection.sample)?;
    let changes = match &request.command {
        Command::Classify { ids, genre } => Some((ids.as_slice(), genre.as_deref())),
        _ => None,
    };
    classification::apply(&mut db, &mut items, &projection.world_ids, changes)?;
    respond(
        &mut db,
        request.command,
        projection,
        items,
        report,
        &request.path,
        None,
    )
}

// The Uno host owns a full, isolated 2.x database. The UI cannot supply a database
// path. Project directly from that connection without maintaining a second copy.
pub fn live(
    mut db: std::sync::MutexGuard<'_, Connection>,
    root: &std::path::Path,
    input: serde_json::Value,
    history: &SetHistory,
) -> Result<serde_json::Value, String> {
    let command: Command =
        serde_json::from_value(input).map_err(|_| "ライブラリ操作を確認してください。")?;
    if matches!(
        command,
        Command::Classify { .. } | Command::ImportJson { .. } | Command::MatchFiles { .. }
    ) {
        return Err("この操作は専用の取り込み画面から実行してください。".into());
    }
    let scratch = Connection::open_in_memory().sql()?;
    scratch
        .execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);")
        .sql()?;
    let tx = db.transaction().sql()?;
    // Same opt-in as db::settings::show_adult_images, in the same snapshot
    // as the product ratings. JSON requests cannot supply this preference.
    let show_adult_images = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key='show_adult_images'
                AND typeof(value)='text' AND value='1')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .sql()?;
    let (metadata, items) = catalog::read_catalog(&tx, &scratch, show_adult_images).sql()?;
    tx.commit().sql()?;
    let response = respond(
        db,
        command,
        metadata,
        items,
        None,
        &root.join("library.sqlite"),
        Some(history),
    )?;
    serde_json::to_value(response).map_err(|_| "一覧を作成できません。".into())
}

fn respond(
    mut connection: impl std::ops::DerefMut<Target = Connection>,
    command: Command,
    mut projection: projection::Metadata,
    mut items: Vec<catalog::Item>,
    report: Option<ingest::Report>,
    path: &std::path::Path,
    history: Option<&SetHistory>,
) -> Result<Response, String> {
    let live = history.is_some();
    let mut undo_revision = None;
    let db = &mut *connection;
    let changed_id = match command {
        Command::Load
        | Command::ImportJson { .. }
        | Command::MatchFiles { .. }
        | Command::Classify { .. } => None,
        // The Sets page can start with no products. Creating from a reviewed
        // product selection still rejects empty or stale selections.
        Command::CreateEmpty {
            name,
            avatar_id,
            avatar_ids,
        } => {
            let avatar_ids = targets(avatar_id, avatar_ids, &projection.avatars)?;
            let action = asset_sets::Action::Create { name, avatar_ids };
            Some(asset_sets::apply_for_editor(db, action, live)?.id)
        }
        Command::Create {
            name,
            ids,
            avatar_id,
            avatar_ids,
        } => {
            let entries = selected(ids, &items)?;
            let avatar_ids = targets(avatar_id, avatar_ids, &projection.avatars)?;
            if !live && !avatar_ids.is_empty() {
                // The shared validator looks up reviewed targets in the avatars table.
                db.execute_batch("CREATE TEMP TABLE avatars(id TEXT PRIMARY KEY);")
                    .sql()?;
                for id in &avatar_ids {
                    db.execute("INSERT INTO temp.avatars VALUES (?1)", [id])
                        .sql()?;
                }
            }
            Some(asset_sets::create_with_targets(db, name, avatar_ids, entries, vec![])?.id)
        }
        Command::Add {
            set_id,
            folder_id,
            ids,
        } => {
            let mut additions = selected(ids, &items)?;
            undo_revision =
                set_history::change(db, &set_id, folder_id.as_deref(), history, |_, set| {
                    let existing: HashSet<_> = if folder_id.is_some() {
                        set.entries(folder_id.clone().filter(|id| !id.is_empty()))?
                            .iter()
                            .map(|e| e.booth_id.clone())
                            .collect()
                    } else {
                        set.aggregated_entries()
                            .into_iter()
                            .map(|e| e.booth_id)
                            .collect()
                    };
                    additions.retain(|e| !existing.contains(&e.booth_id));
                    let changed = !additions.is_empty();
                    set.entries(folder_id.clone().filter(|id| !id.is_empty()))?
                        .extend(additions);
                    Ok(changed)
                })?;
            Some(set_id)
        }
        Command::CopySetProduct {
            set_id,
            folder_id,
            id,
            destination_id,
            destination_folder_id,
            expected_files,
        } => {
            if set_id == destination_id {
                return Err("コピー先には別のセットを選んでください。".into());
            }
            undo_revision = set_history::change(
                db,
                &destination_id,
                Some(&destination_folder_id),
                history,
                |tx, destination| {
                    if !items.iter().any(|item| item.id == id)
                        || !catalog::still_listed(tx, &id, live).sql()?
                    {
                        return Err("選んだ商品が見つかりません。一覧を読み直してください。".into());
                    }
                    // Read the actual source entry under the destination write lock.
                    // expectedFiles is a precondition, never the payload to insert.
                    let mut source = asset_sets::load(tx, &set_id)?;
                    if source.id != set_id || destination.id != destination_id {
                        return Err("セットの識別子を確認できません。".into());
                    }
                    source.ensure_editable(tx)?;
                    if !live {
                        destination.ensure_editable(tx)?;
                    }
                    let entry = source
                        .entries((!folder_id.is_empty()).then_some(folder_id))?
                        .iter()
                        .find(|entry| entry.booth_id == id)
                        .ok_or("コピー元の商品が移動または削除されました。セットを開き直してください。")?;
                    if entry.files != expected_files {
                        return Err(
                            "コピー元のファイル指定が変更されました。セットを読み直してください。"
                                .into(),
                        );
                    }
                    let mut seen = HashSet::new();
                    if entry
                        .files
                        .iter()
                        .any(|name| !file_state::valid_name(name) || !seen.insert(name))
                    {
                        return Err("コピー元のファイル指定を確認してください。".into());
                    }
                    let entries = destination.entries(
                        (!destination_folder_id.is_empty()).then(|| destination_folder_id.clone()),
                    )?;
                    if entries.iter().any(|existing| existing.booth_id == id) {
                        return Err("コピー先にはこの商品がすでに追加されています。".into());
                    }
                    entries.push(entry.clone());
                    Ok(true)
                },
            )?;
            Some(destination_id)
        }
        Command::SetProductFiles {
            set_id,
            id,
            folder_id,
            expected_files,
            files,
        } => {
            let product = items.iter().find(|item| item.id == id);
            edit_set(db, &set_id, live, |_, set| {
                let entry = set
                    .entries((!folder_id.is_empty()).then_some(folder_id))?
                    .iter_mut()
                    .find(|e| e.booth_id == id)
                    .ok_or("商品が移動または削除されました。セットを開き直してください。")?;
                if entry.files != expected_files {
                    return Err("ファイル指定が変更されました。セットを読み直してください。".into());
                }
                asset_sets::validate_files(&files)?;
                // A retained filename may have disappeared from the catalog.
                // Keep or clear it, but never add a name supplied only by the UI.
                let known: HashSet<_> = entry
                    .files
                    .iter()
                    .chain(product.into_iter().flat_map(|p| p.files.iter()))
                    .collect();
                let mut seen = HashSet::new();
                if files.iter().any(|name| {
                    !file_state::valid_name(name) || !known.contains(name) || !seen.insert(name)
                }) {
                    return Err("この商品の配布ファイルを選び直してください。".into());
                }
                if files == entry.files {
                    return Ok(false);
                }
                entry.files = files;
                Ok(true)
            })?;
            Some(set_id)
        }
        Command::SetFolder {
            set_id,
            folder_id,
            name,
            remove,
            confirmed,
            expected_revision,
        } => {
            edit_set(db, &set_id, live || remove, |_, set| {
                set.edit_standalone_folder(
                    folder_id,
                    name,
                    remove,
                    confirmed,
                    expected_revision.as_deref(),
                )?;
                Ok(true)
            })?;
            Some(set_id)
        }
        Command::MoveSetProduct {
            set_id,
            id,
            folder_id,
            destination_id,
            index,
        } => {
            edit_set(db, &set_id, live, |_, set| {
                let source = set.entries(folder_id.clone())?;
                let position = source
                    .iter()
                    .position(|e| e.booth_id == id)
                    .ok_or("移動する商品が見つかりません。セットを開き直してください。")?;
                let item = source.remove(position);
                let destination = set.entries(destination_id.clone())?;
                if destination.iter().any(|e| e.booth_id == id) {
                    return Err("移動先に同じ商品があります。".into());
                }
                let to = index.unwrap_or(destination.len());
                if to > destination.len() {
                    return Err("セットの並びが変わりました。もう一度お試しください。".into());
                }
                destination.insert(to, item);
                Ok(folder_id != destination_id || position != to)
            })?;
            Some(set_id)
        }
        Command::Rename {
            set_id,
            name,
            avatar_ids,
        } => {
            let avatar_ids = match avatar_ids {
                Some(ids) => targets(None, Some(ids), &projection.avatars)?,
                None => asset_sets::load(db, &set_id)?.avatar_ids,
            };
            Some(
                asset_sets::apply_for_editor(
                    db,
                    asset_sets::Action::Rename {
                        set_id,
                        name,
                        avatar_ids,
                    },
                    live,
                )?
                .id,
            )
        }
        Command::Duplicate { set_id } => Some(
            asset_sets::apply_for_editor(db, asset_sets::Action::Duplicate { set_id }, live)?.id,
        ),
        Command::Delete { set_id } => {
            Some(asset_sets::apply_for_editor(db, asset_sets::Action::Delete { set_id }, live)?.id)
        }
        Command::Remove {
            set_id,
            folder_id,
            ids,
        } => {
            undo_revision =
                set_history::change(db, &set_id, folder_id.as_deref(), history, |_, set| {
                    let requested: HashSet<_> = ids.into_iter().collect();
                    if requested.is_empty() {
                        return Err("外す商品を選んでください。".into());
                    }
                    let mut found = HashSet::new();
                    // The old client requested removal from the combined list. Keep
                    // that behavior unless a specific folder was selected.
                    let sections = if folder_id.is_some() {
                        vec![folder_id.clone().filter(|id| !id.is_empty())]
                    } else {
                        std::iter::once(None)
                            .chain(set.sections().map(|f| Some(f.id.clone())))
                            .collect()
                    };
                    for section in sections {
                        set.entries(section)?.retain(|e| {
                            if requested.contains(&e.booth_id) {
                                found.insert(e.booth_id.clone());
                                false
                            } else {
                                true
                            }
                        });
                    }
                    if requested != found {
                        return Err("セットの内容が変わりました。商品を選び直してください。".into());
                    }
                    Ok(true)
                })?;
            Some(set_id)
        }
        Command::UndoSetChange { set_id, revision } => {
            history
                .ok_or("この操作は元に戻せません。")?
                .undo(db, &set_id, revision)?;
            Some(set_id)
        }
        Command::Pin { set_id } => {
            Some(asset_sets::apply_for_editor(db, asset_sets::Action::Pin { set_id }, live)?.id)
        }
        Command::PinGenre { name } => {
            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .sql()?;
            let mut genres = pinned_genres(&tx)?;
            if genres.contains(&name) {
                genres.retain(|genre| genre != &name);
            } else if (live && is_asset_genre_label(&name))
                || items
                    .iter()
                    .any(|item| item.genre == name && !projection.world_ids.contains(&item.id))
            {
                genres.push(name);
            } else {
                return Err("ジャンルが見つかりません。".into());
            }
            let json = serde_json::to_string(&genres).map_err(|_| "固定項目を保存できません。")?;
            set_setting(&tx, PINNED_GENRES, &json)?;
            tx.commit().sql()?;
            None
        }
    };
    let sets = asset_sets::list(db)?;
    let protected = if live {
        asset_sets::AssetSet::protected_ids(&sets)
    } else {
        HashSet::new()
    };
    let mut sets: Vec<Set> = sets
        .into_iter()
        .map(|s| {
            let folders = s
                .sections()
                .map(|f| {
                    Ok(SetFolder {
                        removal_revision: f.removal_revision(&s)?,
                        id: f.id.clone(),
                        name: f.name.clone(),
                        ids: f.entries.iter().map(|e| e.booth_id.clone()).collect(),
                        files_by_product: file_choices(&f.entries),
                        parent_id: if live { f.parent_id.clone() } else { None },
                        parent_deleted: live && f.parent_deleted,
                        pending: (live && f.pending > 0).then_some(f.pending),
                    })
                })
                .collect::<Result<Vec<_>, String>>()?;
            Ok(Set {
                files_by_product: file_choices(&s.entries),
                root_ids: (!folders.is_empty())
                    .then(|| s.entries.iter().map(|e| e.booth_id.clone()).collect()),
                folders,
                read_only: protected.contains(&s.id),
                ids: s
                    .aggregated_entries()
                    .into_iter()
                    .map(|e| e.booth_id)
                    .collect(),
                avatar_ids: s.avatar_ids,
                tools: if live { s.tools } else { vec![] },
                has_cover: live && s.cover_path.is_some(),
                cover_path: if live { s.cover_path } else { None },
                id: s.id,
                name: s.name,
                created: s.created,
                updated: s.updated,
                pinned: s.pinned,
            })
        })
        .collect::<Result<_, String>>()?;
    let pinned_genres = pinned_genres(db)?;
    drop(connection);
    for set in &mut sets {
        set.cover_path = set
            .cover_path
            .take()
            .and_then(|raw| thumbnails::cover(path, &raw));
    }
    thumbnails::attach(path, &mut projection, &mut items);
    let (worlds, items) = items
        .into_iter()
        .partition(|p| projection.world_ids.contains(&p.id));
    Ok(Response {
        report,
        changed_id,
        undo_revision,
        items,
        worlds,
        avatars: projection.avatars,
        sidebar_avatars: projection.sidebar_avatars,
        initial_layout: projection.initial_layout,
        projects: projection.projects,
        purchases: projection.purchases,
        logs: projection.logs,
        sample: projection.sample,
        show_adult_images: projection.show_adult_images,
        sets,
        pinned_genres,
        asset_genres: genre::ASSET_GENRES
            .iter()
            .map(|(_, label)| *label)
            .collect(),
        world_genres: genre::WORLD_GENRES
            .iter()
            .map(|(_, label)| *label)
            .collect(),
        error: None,
    })
}

/// Returns a new UTF-8 JSON string. The caller owns it until calling lm_free.
///
/// # Safety
/// A non-null request must point to a valid NUL-terminated string throughout this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lm_request(request: *const c_char) -> *mut c_char {
    let json = std::panic::catch_unwind(|| {
        let bytes = if request.is_null() {
            &[][..]
        } else {
            unsafe { CStr::from_ptr(request) }.to_bytes()
        };
        let result = run(bytes).unwrap_or_else(|error| Response {
            error: Some(error),
            ..Response::default()
        });
        serde_json::to_string(&result)
            .ok()
            .and_then(|s| CString::new(s).ok())
    })
    .ok()
    .flatten()
    .unwrap_or_else(|| {
        c"{\"error\":\"ライブラリの処理に失敗しました。\",\"items\":[],\"sets\":[]}".to_owned()
    });
    json.into_raw()
}

/// # Safety
/// Pass null or an outstanding pointer returned by lm_request, exactly once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn lm_free(value: *mut c_char) {
    if !value.is_null() {
        drop(unsafe { CString::from_raw(value) });
    }
}

#[cfg(test)]
mod pin_genre_tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);")
            .unwrap();
        db
    }

    fn toggle(db: &mut Connection, name: &str, live: bool) -> Result<Vec<String>, String> {
        respond(
            db,
            Command::PinGenre { name: name.into() },
            projection::Metadata::default(),
            vec![],
            None,
            std::path::Path::new("library.sqlite"),
            live.then_some(&SetHistory::default()),
        )
        .map(|response| response.pinned_genres)
    }

    #[test]
    fn empty_live_library_accepts_all_asset_labels_but_review_does_not() {
        let mut db = database();
        for name in genre::ASSET_GENRES
            .iter()
            .map(|&(_, label)| label)
            .chain(["未分類", "無料"])
        {
            assert_eq!(
                toggle(&mut db, name, false),
                Err("ジャンルが見つかりません。".into())
            );
            assert_eq!(toggle(&mut db, name, true).unwrap(), [name]);
            assert!(toggle(&mut db, name, true).unwrap().is_empty());
        }
    }

    #[test]
    fn reject_unknown_and_world_labels_but_allow_removing_stale_pins() {
        let mut db = database();
        set_setting(&db, PINNED_GENRES, r#"["旧ジャンル","衣装"]"#).unwrap();
        let world_labels = genre::WORLD_GENRES.iter().map(|&(_, label)| label);
        for name in world_labels.chain(["不明なジャンル", "outfit", ""]) {
            assert_eq!(
                toggle(&mut db, name, true),
                Err("ジャンルが見つかりません。".into())
            );
        }
        assert_eq!(toggle(&mut db, "旧ジャンル", true).unwrap(), ["衣装"]);
    }
}
