//! Read-only library and import folder scans. No application state or UI runtime.
use std::ffi::OsStr;
use std::path::{Component, Path};

const MAX_DEPTH: usize = 8;
const MAX_ENTRIES: usize = 20_000;
const FILE_EXTENSIONS: &[&str] = &[
    "zip",
    "rar",
    "7z",
    "unitypackage",
    "vrm",
    "fbx",
    "obj",
    "exr",
    "hdr",
    "mp4",
    "pmx",
    "pmd",
    "blend",
    "psd",
];
const SKIP_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    "__macosx",
    ".vs",
    "library",
    "temp",
    "obj",
    "logs",
    "packagecache",
];
const GENERIC_DIRS: &[&str] = &[
    "textures",
    "texture",
    "materials",
    "material",
    "plugins",
    "plugin",
    "prefabs",
    "prefab",
    "animations",
    "animation",
    "meshes",
    "mesh",
    "src",
    "bin",
    "assets",
    "meta",
    "tex",
    "downloads",
    "download",
    "desktop",
    "documents",
    "テクスチャ",
    "マテリアル",
    "プレハブ",
    "ダウンロード",
    "新しいフォルダー",
    "new folder",
];

pub use crate::local_files::{ScanEntry, ScanOutcome};

pub fn validate_scan_root(path: &Path) -> Result<(), String> {
    if !path.is_dir() {
        return Err("フォルダが見つかりません".into());
    }
    let canon = path
        .canonicalize()
        .map_err(|err| format!("フォルダを確認できません: {err}"))?;
    scan_block_reason(&canon)
}

fn normal_components(path: &Path) -> Vec<String> {
    path.components()
        .filter_map(|component| match component {
            Component::Normal(name) => Some(name.to_string_lossy().to_lowercase()),
            _ => None,
        })
        .collect()
}

pub fn scan_block_reason(canon: &Path) -> Result<(), String> {
    let normals = normal_components(canon);
    if normals.is_empty() {
        return Err(
            "ドライブ直下はスキャンできません。アセットの入ったフォルダを選んでください".into(),
        );
    }
    if let Some(first) = normals.first()
        && (first == "windows" || first.starts_with("program files"))
    {
        return Err("システムフォルダはスキャンできません".into());
    }
    #[cfg(target_os = "macos")]
    if let Some(message) = macos_scan_block(
        canon,
        home_dir().as_deref(),
        std::env::temp_dir().canonicalize().ok().as_deref(),
    ) {
        return Err(message.into());
    }
    Ok(())
}

/// macOS roots that must not be scanned. The temporary directory is allowed so tests can use it.
#[cfg(any(target_os = "macos", test, feature = "test-support"))]
pub fn macos_scan_block(
    canon: &Path,
    home: Option<&Path>,
    temp: Option<&Path>,
) -> Option<&'static str> {
    if let Some(temp) = temp.filter(|temp| !temp.as_os_str().is_empty()) {
        if canon.starts_with(temp) && canon != temp {
            return None;
        }
    }
    let normals = normal_components(canon);
    let Some(first) = normals.first() else {
        return Some("ドライブ直下はスキャンできません。アセットの入ったフォルダを選んでください");
    };
    if matches!(first.as_str(), "system" | "library" | "applications") || first == "private" {
        return Some("システムフォルダはスキャンできません");
    }
    if normals.len() == 1 && first == "volumes" {
        return Some("ボリュームの直下はスキャンできません。中のフォルダを選んでください");
    }
    if home.is_some_and(|home| canon == home) {
        return Some("ホームフォルダ直下はスキャンできません。中のフォルダを選んでください");
    }
    None
}

#[cfg(target_os = "macos")]
fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME").map(std::path::PathBuf::from)
}

pub fn scan_folder(root: &Path, found: impl FnMut(u32)) -> Result<ScanOutcome, String> {
    scan_folder_inner(root, false, found)
}

/// Saved archives, Unity packages and standalone models, lighting and movies.
pub fn scan_import_packages(root: &Path) -> Result<ScanOutcome, String> {
    scan_folder_inner(root, true, |_| {})
}

pub fn is_archive(path: &Path) -> bool {
    path.extension().and_then(|s| s.to_str()).is_some_and(|s| {
        ["zip", "7z", "rar"]
            .iter()
            .any(|ext| s.eq_ignore_ascii_case(ext))
    })
}

pub fn is_import_package(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            is_archive(path)
                || ["unitypackage", "obj", "exr", "hdr", "mp4"]
                    .iter()
                    .any(|item| item.eq_ignore_ascii_case(ext))
        })
}

fn scan_folder_inner(
    root: &Path,
    packages_only: bool,
    mut found: impl FnMut(u32),
) -> Result<ScanOutcome, String> {
    validate_scan_root(root)?;
    let mut entries = Vec::new();
    let mut truncated = false;
    let walker = walkdir::WalkDir::new(root)
        .max_depth(MAX_DEPTH)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_dir() {
                return !skip_dir(entry.file_name());
            }
            true
        });

    for item in walker {
        let entry = match item {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        // Filter before metadata reads and the result limit. Directories are still
        // traversed, but neither directories nor other asset types enter this import.
        if packages_only && (!entry.file_type().is_file() || !is_import_package(entry.path())) {
            continue;
        }
        if entries.len() >= MAX_ENTRIES {
            truncated = true;
            break;
        }
        // The walk does not follow links, so a link (a Windows junction too) is neither a
        // folder nor a file here. Only real files and folders are recorded: a recorded path
        // is one the app will later open, and a link named `x.zip` could lead anywhere.
        let is_dir = entry.file_type().is_dir();
        if entry.path_is_symlink() || !(is_dir || entry.file_type().is_file()) {
            continue;
        }
        if is_dir {
            if entry.depth() > 4 || generic_dir(entry.file_name()) {
                continue;
            }
        } else if !allowed_file(entry.path()) {
            continue;
        }
        let Some(filename) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if filename.starts_with('.') {
            continue;
        }
        let size = if is_dir {
            0
        } else {
            entry.metadata().map(|meta| meta.len()).unwrap_or(0)
        };
        let path = entry.path().display().to_string();
        let labels = labels_for(entry.path(), is_dir);
        entries.push(ScanEntry {
            path,
            filename,
            is_dir,
            size,
            labels,
        });
        if entries.len() == 1 || entries.len().is_multiple_of(128) {
            found(entries.len() as u32);
        }
    }

    Ok(ScanOutcome { entries, truncated })
}

fn labels_for(path: &Path, is_dir: bool) -> Vec<String> {
    let mut labels = Vec::new();
    if is_dir {
        if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
            labels.push(name.to_string());
        }
    } else if let Some(stem) = path.file_stem().and_then(|name| name.to_str()) {
        labels.push(stem.to_string());
        if let Some(parent) = path.parent().and_then(|parent| parent.file_name())
            && let Some(parent) = parent.to_str()
            && !generic_dir(OsStr::new(parent))
            && !skip_dir(OsStr::new(parent))
        {
            labels.push(parent.to_string());
        }
    }
    labels
}

fn allowed_file(path: &Path) -> bool {
    let Some(extension) = path.extension().and_then(|ext| ext.to_str()) else {
        return false;
    };
    FILE_EXTENSIONS
        .iter()
        .any(|allowed| extension.eq_ignore_ascii_case(allowed))
}

fn skip_dir(name: &OsStr) -> bool {
    let lowered = name.to_string_lossy().to_lowercase();
    SKIP_DIRS.iter().any(|skip| *skip == lowered)
}

fn generic_dir(name: &OsStr) -> bool {
    let lowered = name.to_string_lossy().to_lowercase();
    GENERIC_DIRS.iter().any(|generic| *generic == lowered)
}
