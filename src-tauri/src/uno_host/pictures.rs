//! Local image choices from the native file picker. Project and avatar IDs
//! select the destination in the active library, never a client-provided path.
use super::{AppHandle, AppState, database, projects};
use crate::{db::asset_sets, hero_image, project_thumb};
use serde_json::Value;
use std::path::{Component, Path};
use tauri::Manager;

const INVALID: &str = "この画像は使用できません。ローカルの PNG、JPEG、WebP を選んでください。";
const UNSAFE: &str = "画像の保存先を確認できません。ライブラリを確認してください。";

pub(super) fn real(path: &Path, directory: bool) -> bool {
    path.symlink_metadata().is_ok_and(|metadata| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return false; // junctions and other reparse points
            }
        }
        if directory {
            metadata.is_dir()
        } else {
            metadata.is_file()
        }
    })
}

// Callers check the parent directory first. Reject hard links and reparse
// points on the open handle, even if the name changed during the check.
pub(super) fn private_file(path: &Path) -> Option<std::fs::File> {
    if !real(path, false) {
        return None;
    }
    let mut options = std::fs::File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        options
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
            GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file remains open and info is writable throughout this call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
            || info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)
                != 0
        {
            return None;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().ok()?.nlink() != 1 {
            return None;
        }
    }
    Some(file)
}

pub(super) fn prune_heroes(db: &rusqlite::Connection, state: &AppState, root: &Path) {
    let directory = &state.hero_images_dir;
    if *directory == root.join("hero_images") && real(root, true) && real(directory, true) {
        let _ = hero_image::prune(db, directory);
    }
}

pub(super) fn local_path(path: &Path) -> bool {
    #[cfg(windows)]
    if !matches!(
        path.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_))
    ) {
        return false;
    }
    path.is_absolute()
        && !path.components().any(|part| match part {
            Component::ParentDir => true,
            Component::Normal(name) => name.to_string_lossy().contains(':'),
            _ => false,
        })
        && path.parent().is_some_and(|dir| {
            // Check from the drive down before resolving a child beneath
            // a potential junction.
            dir.ancestors()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .all(|ancestor| real(ancestor, true))
        })
}

fn local_source(path: &Path) -> bool {
    local_path(path) && real(path, false)
}

// Do not let an imported or stale database row turn into an arbitrary image URL.
pub(super) fn managed(directory: &Path, stem: &str, raw: &str) -> bool {
    let path = Path::new(raw);
    path.parent() == Some(directory)
        && path.file_stem().and_then(|name| name.to_str()) == Some(stem)
        && matches!(
            path.extension().and_then(|ext| ext.to_str()),
            Some("png" | "jpg" | "jpeg" | "webp")
        )
        && directory.parent().is_some_and(|parent| real(parent, true))
        && real(directory, true)
        && real(path, false)
}

fn registered_hero(state: &AppState, id: &str) -> Result<Option<String>, String> {
    database(state)?
        .query_row(
            "SELECT hero_image_path FROM avatars WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .map_err(|_| "アバターが見つかりません。".to_string())
}

pub(super) fn avatar_image(state: &AppState, root: &Path, id: &str) -> Result<Value, String> {
    let directory = &state.hero_images_dir;
    if !real(root, true) || *directory != root.join("hero_images") {
        return Err(UNSAFE.into());
    }
    Ok(registered_hero(state, id)?
        .filter(|raw| managed(directory, &hero_image::file_stem(id), raw))
        .map_or(Value::Null, Value::String))
}

pub(super) fn prune_covers(db: &rusqlite::Connection, hero: &Path) {
    if hero.parent().is_some_and(|root| real(root, true))
        && real(hero, true)
        && real(&hero.join("sets"), true)
    {
        let _ = hero_image::prune_set_covers(db, hero);
    }
}

pub(super) async fn change(
    app: &AppHandle,
    root: &Path,
    id: String,
    op: &str,
    request: &Value,
) -> Result<(), String> {
    let portrait = op == "savedAvatarPortrait";
    let key = request["key"].as_str().unwrap_or_default().to_owned();
    let project = op == "projectThumbnail" || portrait;
    let cover = op == "setCover";
    let source = match (request.get("path"), request.get("clear")) {
        (Some(Value::String(path)), None | Some(Value::Bool(false))) => Some(path.clone()),
        (None, Some(Value::Bool(true))) => None,
        _ => return Err(INVALID.into()),
    };
    let app = app.clone();
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (directory, name) = if project {
            (&state.project_thumbs_dir, "project_thumbs")
        } else {
            (&state.hero_images_dir, "hero_images")
        };
        let check_destination = || {
            if *directory == root.join(name) && real(&root, true) && real(directory, true) {
                Ok(())
            } else {
                Err(UNSAFE.to_string())
            }
        };
        check_destination()?;
        let source = source.as_deref().map(Path::new);
        if source.is_some_and(|path| !local_source(path)) {
            return Err(INVALID.to_string());
        }
        // Same decoders, limits, transactional copies and ID-based cleanup as
        // the 2.x commands. Keep decoding and project discovery outside the DB lock.
        if portrait {
            // Resolve against the current saved scene. A client-provided portrait
            // ID or a path in the project must never choose the destination.
            let target = projects::avatar_project(&app, &id)?;
            let picture = crate::saved_avatar::list(&app, target)?.portrait_id(&key)?;
            check_destination()?;
            crate::avatar_portrait::manual(
                &app,
                &id,
                picture,
                source.map(|p| p.to_string_lossy().into_owned()),
            )?;
        } else if cover {
            {
                let db = database(&state)?;
                asset_sets::load(&db, &id)?.ensure_editable(&db)?;
            }
            let sets = directory.join("sets");
            if source.is_some()
                && !real(&sets, true)
                && !sets
                    .symlink_metadata()
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                return Err(UNSAFE.into());
            }
            let stored = source
                .map(|path| hero_image::set_cover(directory, path))
                .transpose()?;
            let action = asset_sets::Action::Cover {
                set_id: id,
                path: stored.as_ref().map(|p| p.to_string_lossy().into_owned()),
            };
            let result = database(&state)
                .and_then(|mut db| asset_sets::apply_for_editor(&mut db, action, true));
            if let Err(error) = result {
                if let Some(path) = stored {
                    let _ = std::fs::remove_file(path);
                }
                return Err(error);
            }
        } else if project {
            let target = projects::visible_project(&app, &id)?;
            let prepared = source.map(project_thumb::prepare_file).transpose()?;
            check_destination()?;
            let mut db = database(&state)?;
            if let Some(image) = prepared {
                project_thumb::store(
                    &mut db,
                    directory,
                    &target.id,
                    &target.path,
                    &image,
                    project_thumb::SOURCE_MANUAL,
                    true,
                )?;
            } else {
                project_thumb::clear(&mut db, directory, &target.id, &target.path)?;
            }
        } else {
            registered_hero(&state, &id)?;
            let prepared = source.map(hero_image::prepare).transpose()?;
            check_destination()?;
            let mut db = database(&state)?;
            if let Some(image) = prepared {
                hero_image::store(&mut db, directory, &id, &image)?;
            } else {
                hero_image::clear(&db, directory, &id)?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| "画像を変更できませんでした。".to_string())?
}
