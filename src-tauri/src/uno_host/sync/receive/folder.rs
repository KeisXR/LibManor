//! Bind the destination to the directory that exists at review time. A new
//! destination may have several missing ancestors; do not create any of them.
use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};
use vcc_git_sync::{
    onboard, pathsafe,
    registry::{RegistryOptions, list_registry},
};

const INVALID: &str =
    "クローン先はドライブから始まる絶対パスで指定してください。リンクや特殊な名前は使えません。";
const UNAVAILABLE: &str =
    "クローン先を確認できません。フォルダーの場所とアクセス権を確認してください。";
const REGISTRY: &str =
    "同期設定を読み書きできません。通常版で登録を確認してから一覧を読み直してください。";

#[derive(PartialEq)]
pub(in crate::uno_host::sync) struct Folder {
    path: PathBuf,
    anchor: PathBuf,
    identity: same_file::Handle,
}

impl Folder {
    // Hold only during the final recheck and clone, not while the user is
    // choosing. Windows refuses a rename or deletion while this file is open.
    pub(in crate::uno_host::sync) fn pin(&self) -> Result<fs::File, String> {
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
                FILE_SHARE_WRITE,
            };
            options
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let file = options.open(&self.anchor).map_err(|_| UNAVAILABLE)?;
        let current = same_file::Handle::from_file(file.try_clone().map_err(|_| UNAVAILABLE)?)
            .map_err(|_| UNAVAILABLE)?;
        if current != self.identity {
            return Err(UNAVAILABLE.into());
        }
        Ok(file)
    }
}

pub(in crate::uno_host::sync) fn anchor(path: &Path) -> Result<Folder, String> {
    // Path::components elides embedded "." components. Check the spelling
    // first, before passing it to either Win32 or Git.
    if !path.is_absolute()
        || path.file_name().is_none()
        || path
            .to_str()
            .ok_or(INVALID)?
            .split(['/', '\\'])
            .any(|s| s == "." || s == "..")
    {
        return Err(INVALID.into());
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_)))
    {
        return Err(INVALID.into());
    }
    for component in path.components() {
        if let Component::Normal(part) = component {
            let name = part.to_str().ok_or(INVALID)?;
            if crate::library_files::safe_filename(name).as_deref() != Some(name) {
                return Err(INVALID.into());
            }
        }
    }
    let mut anchor = None;
    for dir in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let meta = match dir.symlink_metadata() {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => break,
            Err(_) => return Err(UNAVAILABLE.into()),
        };
        if !meta.is_dir() || meta.is_symlink() {
            return Err(INVALID.into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(INVALID.into());
            }
        }
        anchor = Some(dir);
    }
    let anchor = anchor.ok_or(UNAVAILABLE)?;
    let canonical = anchor.canonicalize().map_err(|_| UNAVAILABLE)?;
    if pathsafe::path_key(&canonical).map_err(|_| UNAVAILABLE)?
        != pathsafe::path_key(anchor).map_err(|_| UNAVAILABLE)?
    {
        return Err(INVALID.into());
    }
    Ok(Folder {
        path: path.to_owned(),
        anchor: anchor.to_owned(),
        identity: same_file::Handle::from_path(anchor).map_err(|_| UNAVAILABLE)?,
    })
}

pub(in crate::uno_host::sync) fn check(
    path: &Path,
    opts: &RegistryOptions,
) -> Result<Folder, String> {
    let folder = anchor(path)?;
    let registry = list_registry(opts).map_err(|_| REGISTRY)?;
    if !registry.config_readable || !registry.config_writable {
        return Err(REGISTRY.into());
    }
    let mut protected: Vec<PathBuf> = registry
        .projects
        .into_iter()
        .map(|r| r.path.into())
        .collect();
    protected.push(opts.config_path.parent().ok_or(REGISTRY)?.to_owned());
    protected.push(opts.vcc_root.clone());
    onboard::check_new_folder(path, &protected).map_err(|_| {
        "新規または空のフォルダーを選んでください。既存のプロジェクトや同期設定と重なる場所は使えません。"
    })?;
    Ok(folder)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn options(root: &Path) -> RegistryOptions {
        RegistryOptions {
            config_path: root.join("settings/config.toml"),
            vcc_root: root.join("vcc"),
        }
    }

    #[test]
    fn new_and_empty_are_distinct_and_review_creates_nothing() {
        let temp = tempfile::tempdir().unwrap();
        let opts = options(temp.path());
        let dest = temp.path().join("new/衣装");
        let original = check(&dest, &opts).unwrap();
        assert!(!dest.parent().unwrap().exists() && !opts.config_path.exists());
        assert!(check(&dest, &opts).unwrap() == original);
        assert!(check(&temp.path().join("new/other"), &opts).unwrap() != original);
        fs::create_dir_all(&dest).unwrap();
        let empty = check(&dest, &opts).unwrap();
        assert!(empty != original);
        let _pin = empty.pin().unwrap();
        assert!(check(&dest, &opts).unwrap() == empty);
        fs::write(dest.join("keep"), "existing").unwrap();
        assert!(check(&dest, &opts).is_err());
        assert_eq!(fs::read(dest.join("keep")).unwrap(), b"existing");
    }

    #[test]
    fn replacing_the_parent_invalidates_the_review() {
        let temp = tempfile::tempdir().unwrap();
        let opts = options(temp.path());
        let parent = temp.path().join("projects");
        let dest = parent.join("clone");
        fs::create_dir(&parent).unwrap();
        let original = check(&dest, &opts).unwrap();
        fs::rename(&parent, temp.path().join("moved")).unwrap();
        fs::create_dir(&parent).unwrap();
        assert!(original.pin().is_err());
        assert!(check(&dest, &opts).unwrap() != original);
    }

    #[test]
    fn reject_aliases_and_project_or_config_overlap() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let opts = options(root);
        fs::create_dir_all(root.join("old/Assets")).unwrap();
        fs::create_dir_all(root.join("old/ProjectSettings")).unwrap();
        assert!(check(Path::new("relative"), &opts).is_err());
        for name in [
            "old/new",
            "settings/new",
            "vcc",
            "foo/../bar",
            "foo/./bar",
            "NUL.txt",
            "new.",
            "alt:stream",
        ] {
            assert!(check(&root.join(name), &opts).is_err(), "{name}");
        }
        fs::create_dir(root.join("settings")).unwrap();
        fs::write(&opts.config_path, "[[project]]\npath = 'broken").unwrap();
        assert!(check(&root.join("new"), &opts).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn reject_symlink_in_ancestors_of_missing_destination() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        fs::create_dir(root.join("actual")).unwrap();
        std::os::unix::fs::symlink(root.join("actual"), root.join("alias")).unwrap();
        assert!(check(&root.join("alias/new/child"), &options(root)).is_err());
    }
}
