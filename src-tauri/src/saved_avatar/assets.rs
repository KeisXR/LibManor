//! A scan-local index. Only .meta headers are read until a saved asset is requested.
use crate::unity_index::{
    Guid, MAX_PROJECT_FILES, PROJECT_TIMEOUT, is_builtin_guid, meta_guid, parse_guid,
};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, Metadata};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};

const MAX_NAMES: usize = 64 * 1024 * 1024;
const MAX_TEXT: usize = 128 * 1024 * 1024;
const LIMIT: &str = "プロジェクトのファイル数またはフォルダの深さが読み取り上限を超えました";
const TIMEOUT: &str =
    "プロジェクトの確認が時間内に終わりませんでした。保存先の接続を確認してください";
const CHANGED: &str =
    "確認したファイルが変更されたか、読み取れません。保存後にもう一度スキャンしてください";

#[derive(Clone, Copy, PartialEq, Eq)]
struct Stamp {
    bytes: u64,
    modified: SystemTime,
}

impl Stamp {
    fn new(meta: &Metadata) -> Option<Self> {
        (meta.is_file() && available(meta)).then_some(Self {
            bytes: meta.len(),
            modified: meta.modified().ok()?,
        })
    }

    fn matches(self, file: &File) -> bool {
        file.metadata().ok().as_ref().and_then(Self::new) == Some(self)
    }

    fn open(self, path: &Path) -> Option<File> {
        // Re-check containment after enumeration: a parent may have become a junction.
        if Self::new(&path.symlink_metadata().ok()?)? != self || path.canonicalize().ok()? != path {
            return None;
        }
        let mut opts = File::options();
        opts.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        let file = opts.open(path).ok()?;
        self.matches(&file).then_some(file)
    }
}

fn available(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Hidden, system, reparse point, offline, recall on open / data access.
        if meta.file_attributes() & (0x2 | 0x4 | 0x400 | 0x1000 | 0x40000 | 0x400000) != 0 {
            return false;
        }
    }
    !meta.is_symlink()
}

fn directory(path: &Path) -> bool {
    path.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && available(&m))
}

fn read_guid(path: &Path, stamp: Stamp) -> Option<Guid> {
    let mut file = stamp.open(path)?;
    let mut buf = [0u8; 512];
    let len = stamp.bytes.min(buf.len() as u64) as usize;
    file.read_exact(&mut buf[..len]).ok()?;
    let mut head = &buf[..len];
    if stamp.bytes > len as u64 {
        // Do not accept a GUID cut off in the middle of the last line.
        head = &head[..head.iter().rposition(|b| *b == b'\n')?];
    }
    let id = meta_guid(head.strip_prefix(b"\xef\xbb\xbf").unwrap_or(head))?;
    (stamp.matches(&file) && !is_builtin_guid(&id)).then_some(id)
}

fn source_file(path: &str) -> bool {
    path.starts_with("Assets/")
        && path.rsplit_once('.').is_some_and(|(_, ext)| {
            ext.eq_ignore_ascii_case("unity") || ext.eq_ignore_ascii_case("prefab")
        })
}

// Packages supplies dependencies, never additional avatar choices. Only index
// the asset types the hierarchy and animation readers can follow. In particular
// don't follow manifest file: URLs or visit the package cache or script files.
fn package_dependency(name: &str) -> bool {
    let file = name.strip_suffix(".meta").unwrap_or(name);
    file.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "prefab"
                | "fbx"
                | "obj"
                | "dae"
                | "blend"
                | "glb"
                | "gltf"
                | "mat"
                | "controller"
                | "overridecontroller"
                | "anim"
                | "asset"
        )
    })
}

struct Asset {
    stamp: Stamp,
    meta: Option<Stamp>,
    guid: Option<String>,
}

pub(super) struct Assets {
    project: PathBuf,
    files: HashMap<String, Asset>,
    paths: HashMap<Guid, String>,
    warnings: Vec<String>,
}

impl Assets {
    pub(super) fn scan(project: &Path, mut progress: impl FnMut(u32, u32)) -> Result<Self, String> {
        if !project.is_absolute() || !directory(project) {
            return Err("Unity プロジェクトの保存先を確認してください".into());
        }
        let project = project.canonicalize().map_err(|_| CHANGED)?;
        if !directory(&project.join("Assets")) {
            return Err("Assets フォルダを読み取れません".into());
        }
        let deadline = Instant::now() + PROJECT_TIMEOUT;
        let mut dirs = vec!["Assets".to_owned()];
        let mut files = HashMap::new();
        let mut metas = Vec::new();
        let mut skipped = 0usize;
        let mut names = MAX_NAMES;
        let mut count = 0;
        if directory(&project.join("Packages")) {
            dirs.push("Packages".to_owned());
        }
        while let Some(dir) = dirs.pop() {
            let path = project.join(&dir);
            if !directory(&path) || path.canonicalize().ok().as_ref() != Some(&path) {
                return Err(CHANGED.into());
            }
            let entries = match fs::read_dir(path) {
                Ok(entries) => entries,
                Err(_) if dir == "Packages" || dir.starts_with("Packages/") => {
                    skipped += 1;
                    continue;
                }
                Err(_) => return Err("Assets 内のフォルダを読み取れません".into()),
            };
            for entry in entries {
                if Instant::now() >= deadline {
                    return Err(TIMEOUT.into());
                }
                count += 1;
                if count > MAX_PROJECT_FILES {
                    return Err(LIMIT.into());
                }
                let entry = entry.map_err(|_| CHANGED)?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else {
                    skipped += 1;
                    continue;
                };
                if name.starts_with('.') || name.ends_with('~') {
                    continue;
                }
                if name.contains(['\\', ':']) {
                    skipped += 1;
                    continue;
                }
                // DirEntry::metadata does not follow symlinks. On Windows this also
                // gives us the size of each texture/mesh without opening it.
                let Ok(meta) = entry.metadata() else {
                    skipped += 1;
                    continue;
                };
                if !available(&meta) {
                    skipped += 1;
                    continue;
                }
                let source = format!("{dir}/{name}");
                names = names.checked_sub(source.len()).ok_or(LIMIT)?;
                if source.len() > 4096 {
                    return Err(LIMIT.into());
                }
                if meta.is_dir() {
                    if source.matches('/').count() > 128 {
                        return Err(LIMIT.into());
                    }
                    dirs.push(source);
                } else if let Some(stamp) = Stamp::new(&meta) {
                    if dir == "Packages"
                        || (dir.starts_with("Packages/") && !package_dependency(name))
                    {
                        continue;
                    }
                    if name.ends_with(".meta") {
                        metas.push((source, stamp));
                    } else {
                        files.insert(
                            source,
                            Asset {
                                stamp,
                                meta: None,
                                guid: None,
                            },
                        );
                    }
                } else {
                    skipped += 1;
                }
            }
        }

        let mut paths = HashMap::new();
        let mut duplicates = HashSet::new();
        let total = metas.len() as u32;
        progress(0, total);
        for (i, (source, stamp)) in metas.into_iter().enumerate() {
            if Instant::now() >= deadline {
                return Err(TIMEOUT.into());
            }
            if i != 0 && i % 256 == 0 {
                progress(i as u32, total);
            }
            let path = source.strip_suffix(".meta").unwrap();
            let Some(asset) = files.get_mut(path) else {
                continue; // Directory or orphaned .meta.
            };
            asset.meta = Some(stamp);
            let Some(id) = read_guid(&project.join(&source), stamp) else {
                skipped += 1;
                continue;
            };
            // Never let traversal order choose between two files with the same GUID.
            if duplicates.contains(&id) {
                continue;
            }
            if let Some(other) = paths.remove(&id) {
                duplicates.insert(id);
                files.get_mut(&other).unwrap().guid = None;
            } else {
                asset.guid = Some(format!("{:032x}", u128::from_be_bytes(id)));
                paths.insert(id, path.to_owned());
            }
        }
        progress(total, total);
        // Only dependencies with unambiguous, locally verified GUIDs may be read.
        files.retain(|path, asset| !path.starts_with("Packages/") || asset.guid.is_some());
        let mut warnings = Vec::new();
        if skipped != 0 {
            warnings.push(format!(
                "リンクや未取得のファイルなど、読み取れない項目を {skipped} 件除きました。"
            ));
        }
        if !duplicates.is_empty() {
            warnings.push(format!(
                "複数のファイルで重複した GUID {} 件は照合から除きました。",
                duplicates.len()
            ));
        }
        let missing = files
            .iter()
            .filter(|(p, a)| a.meta.is_none() && source_file(p))
            .count();
        if missing != 0 {
            warnings.push(format!(".meta のないシーン・Prefab が {missing} 件あります。商品を特定できない場合があります。"));
        }
        Ok(Self {
            project,
            files,
            paths,
            warnings,
        })
    }

    pub(super) fn sources(&self) -> Vec<String> {
        let mut paths: Vec<_> = self
            .files
            .keys()
            .filter(|p| source_file(p))
            .cloned()
            .collect();
        paths.sort_unstable();
        paths
    }

    pub(super) fn path(&self, guid: &str) -> Option<&str> {
        self.paths
            .get(&parse_guid(guid.as_bytes())?)
            .map(String::as_str)
    }

    pub(super) fn guid(&self, source: &str) -> Option<&str> {
        self.files.get(source)?.guid.as_deref()
    }

    pub(super) fn bytes(&self, guid: &str) -> u64 {
        self.path(guid)
            .and_then(|p| self.files.get(p))
            .map_or(0, |f| f.stamp.bytes)
    }

    pub(super) fn read(&self, source: &str, max: usize) -> Result<String, String> {
        // Always join an enumerated key, never the caller's path.
        let (key, asset) = self
            .files
            .get_key_value(source)
            .ok_or("プロジェクト内で確認したファイルを選んでください")?;
        if asset.stamp.bytes > max.min(MAX_TEXT) as u64 {
            return Err("ファイルが大きすぎるため読み取れません".into());
        }
        let path = self.project.join(key);
        let mut file = asset.stamp.open(&path).ok_or(CHANGED)?;
        let meta = self.project.join(format!("{key}.meta"));
        match (asset.meta, meta.symlink_metadata()) {
            (Some(stamp), Ok(current)) if Stamp::new(&current) == Some(stamp) => {}
            (None, Err(e)) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err(CHANGED.into()),
        }
        let mut bytes = vec![0; asset.stamp.bytes as usize];
        file.read_exact(&mut bytes).map_err(|_| CHANGED)?;
        if !asset.stamp.matches(&file) {
            return Err(CHANGED.into());
        }
        let mut text = String::from_utf8(bytes)
            .map_err(|_| "テキストとして読み取れません。Unity でテキスト形式で保存してください")?;
        if text.contains('\0') {
            return Err(
                "バイナリ形式のファイルは読み取れません。Unity でテキスト形式で保存してください"
                    .into(),
            );
        }
        if text.starts_with('\u{feff}') {
            text.remove(0);
        }
        Ok(text)
    }

    pub(super) fn warnings(&self) -> Vec<String> {
        self.warnings.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    const ID: &str = "0123456789abcdef0123456789abcdef";

    fn project() -> TempDir {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("Assets")).unwrap();
        tmp
    }

    fn write(tmp: &TempDir, path: &str, bytes: impl AsRef<[u8]>) {
        let file = tmp.path().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, bytes).unwrap();
    }

    fn scan(tmp: &TempDir) -> Assets {
        Assets::scan(tmp.path(), |_, _| {}).unwrap()
    }

    #[test]
    fn lists_only_assets_and_keeps_sources_without_meta() {
        let tmp = project();
        let scene = "Assets/試着/Room.unity";
        let yaml = "\u{feff}%YAML 1.1\n";
        write(&tmp, scene, yaml);
        write(
            &tmp,
            &format!("{scene}.meta"),
            format!(
                "\u{feff}fileFormatVersion: 2\r\nguid: {}\r\n",
                ID.to_uppercase()
            ),
        );
        write(&tmp, "Assets/Salt.PREFAB", "prefab");
        write(&tmp, "Assets/dress.mat", "material");
        write(&tmp, "Assets/.hidden/test.prefab", "ignored");
        write(&tmp, "Assets/backup~/test.unity", "ignored");
        write(&tmp, "Packages/lib/test.prefab", "ignored");
        let mut progress = vec![];
        let db = Assets::scan(tmp.path(), |done, total| progress.push((done, total))).unwrap();
        assert_eq!(progress, [(0, 1), (1, 1)]);
        assert_eq!(db.sources(), ["Assets/Salt.PREFAB", scene]);
        assert_eq!(db.guid(scene), Some(ID));
        assert_eq!(db.path(&ID.to_uppercase()), Some(scene));
        assert_eq!(db.bytes(ID), yaml.len() as u64);
        assert_eq!(db.read(scene, yaml.len()).unwrap(), "%YAML 1.1\n");
        assert!(db.read(scene, yaml.len() - 1).is_err());
        assert_eq!(db.read("Assets/dress.mat", 8).unwrap(), "material");
        assert_eq!(db.read("Assets/Salt.PREFAB", 6).unwrap(), "prefab");
        assert_eq!(db.guid("Assets/Salt.PREFAB"), None);
        assert!(db.warnings().iter().any(|w| w.contains(".meta")));
        for invalid in [
            "Assets/試着/Room.unity.meta",
            "Assets/.hidden/test.prefab",
            "Assets/試着/../dress.mat",
            "Assets\\dress.mat",
            "Packages/lib/test.prefab",
            "../Assets/dress.mat",
        ] {
            assert!(db.read(invalid, 100).is_err(), "{invalid}");
        }
        write(&tmp, "Assets/new.unity", "new");
        assert!(db.read("Assets/new.unity", 10).is_err());
    }

    #[test]
    fn packages_allow_only_verified_dependencies_and_reject_cross_root_duplicates() {
        let tmp = project();
        for (i, path) in [
            "Packages/sample/Test.cs",
            "Packages/sample/test.unity",
            "Packages/data.asset",
            "Library/PackageCache/sample/Test.prefab",
            "Packages/sample/Clips/test.anim",
        ]
        .iter()
        .enumerate()
        {
            let guid = format!("a{i:031x}");
            write(&tmp, path, "text");
            write(&tmp, &format!("{path}.meta"), format!("guid: {guid}"));
        }
        for path in ["Packages/sample/ambiguous.mat", "Assets/ambiguous.mat"] {
            write(&tmp, path, "text");
            write(&tmp, &format!("{path}.meta"), format!("guid: {ID}"));
        }
        let db = scan(&tmp);
        assert!(db.sources().is_empty());
        assert!(db.path(ID).is_none());
        for i in 0..4 {
            assert!(db.path(&format!("a{i:031x}")).is_none());
        }
        assert_eq!(
            db.path(&format!("a{:031x}", 4)),
            Some("Packages/sample/Clips/test.anim")
        );
        assert!(db.read("Packages/sample/Test.cs", 100).is_err());
        assert!(db.read("Packages/sample/ambiguous.mat", 100).is_err());
        assert!(db.read("Packages/../Assets/ambiguous.mat", 100).is_err());
    }

    #[test]
    fn duplicate_guids_never_select_an_arbitrary_copy() {
        let tmp = project();
        for stem in ["a", "b", "c"] {
            write(&tmp, &format!("Assets/{stem}.prefab"), "data");
            write(
                &tmp,
                &format!("Assets/{stem}.prefab.meta"),
                format!("guid: {ID}"),
            );
        }
        write(&tmp, "Assets/unknown.mat", "data");
        write(
            &tmp,
            "Assets/unknown.mat.meta",
            format!("guid: invalid\n  guid: {ID}"),
        );
        let db = scan(&tmp);
        assert_eq!(db.sources().len(), 3);
        assert!(db.sources().iter().all(|s| db.guid(s).is_none()));
        assert_eq!(db.path(ID), None);
        assert_eq!(db.bytes(ID), 0);
        assert_eq!(db.warnings().len(), 2);
    }

    #[test]
    fn changed_or_binary_assets_are_never_used_as_text() {
        let tmp = project();
        write(&tmp, "Assets/binary.unity", b"\0\x01");
        write(&tmp, "Assets/invalid.prefab", [0xff]);
        write(&tmp, "Assets/a.prefab", "initial");
        write(&tmp, "Assets/b.mat", "material");
        write(&tmp, "Assets/b.mat.meta", format!("guid: {ID}"));
        let db = scan(&tmp);
        assert!(db.read("Assets/binary.unity", 100).is_err());
        assert!(db.read("Assets/invalid.prefab", 100).is_err());
        write(&tmp, "Assets/a.prefab", "changed size");
        write(&tmp, "Assets/b.mat.meta", "guid: invalid");
        assert!(db.read("Assets/a.prefab", 100).is_err());
        assert!(db.read("Assets/b.mat", 100).is_err());
    }

    #[test]
    fn changing_a_meta_during_scan_does_not_silently_bind_the_wrong_file() {
        let tmp = project();
        write(&tmp, "Assets/test.prefab", "text");
        write(&tmp, "Assets/test.prefab.meta", format!("guid: {ID}"));
        let db = Assets::scan(tmp.path(), |done, _| {
            if done == 0 {
                write(&tmp, "Assets/test.prefab.meta", format!("guid: {ID}\n"));
            }
        })
        .unwrap();
        assert!(db.path(ID).is_none());
        assert!(db.read("Assets/test.prefab", 64).is_err());
        assert!(!db.warnings().is_empty());
    }

    #[test]
    fn skips_directory_links_and_refuses_a_replaced_parent() {
        let tmp = project();
        let outside = tempfile::tempdir().unwrap();
        let path = "Assets/nested/test.unity";
        write(&tmp, path, "test");
        let db = scan(&tmp);
        let folder = tmp.path().join("Assets").join("nested");
        fs::rename(&folder, outside.path().join("moved")).unwrap();
        let target = outside.path().join("moved");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &folder).unwrap();
        #[cfg(windows)]
        {
            if !std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&folder)
                .arg(&target)
                .output()
                .is_ok_and(|o| o.status.success())
            {
                if let Err(e) = std::os::windows::fs::symlink_dir(&target, &folder) {
                    eprintln!("Symlinks and junctions unavailable: {e}");
                    return;
                }
            }
        }
        assert!(db.read(path, 16).is_err());
        let db = scan(&tmp);
        assert!(db.sources().is_empty());
        assert!(!db.warnings().is_empty());
    }
}
