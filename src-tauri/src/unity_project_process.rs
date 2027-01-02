//! Extra check for an explicitly chosen project. Never fall back to a
//! window title, a project name, or a textual path comparison here.

pub(crate) use libmanor_domain::unity_projects::ProjectMatch;

#[cfg(not(windows))]
pub(crate) fn verify(_pid: u32, _registered_path: &str) -> ProjectMatch {
    ProjectMatch::Unknown
}

#[cfg(not(windows))]
pub(crate) fn snapshot() -> impl Fn(u32, &str) -> ProjectMatch {
    verify
}

#[cfg(windows)]
pub(crate) use win::{snapshot, verify};

#[cfg(windows)]
mod win {
    use super::ProjectMatch;
    use std::fs::File;
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use std::path::{Component, Path, Prefix};
    use vcc_git_sync::unity::{Freshness, ProjectArg, UnityDetector, UnityProcess};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_INFO, FILE_READ_ATTRIBUTES, FileIdInfo,
        GetFileInformationByHandleEx,
    };

    pub(crate) fn verify(pid: u32, registered_path: &str) -> ProjectMatch {
        snapshot()(pid, registered_path)
    }

    // One lazy process enumeration per list. Never reuse a display snapshot
    // for a subsequent open, inspection or handoff.
    pub(crate) fn snapshot() -> impl Fn(u32, &str) -> ProjectMatch {
        let rows = std::cell::OnceCell::new();
        move |pid, path| {
            verify_with(pid, Path::new(path), || {
                rows.get_or_init(|| UnityDetector::system().processes(Freshness::Fresh).ok())
                    .as_deref()
            })
        }
    }

    fn filesystem_path(path: &Path) -> bool {
        path.is_absolute()
            && matches!(path.components().next(), Some(Component::Prefix(p))
                if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)
                    | Prefix::UNC(..) | Prefix::VerbatimUNC(..)))
    }

    fn verify_with<'a>(
        pid: u32,
        registered: &Path,
        list: impl FnOnce() -> Option<&'a [UnityProcess]>,
    ) -> ProjectMatch {
        if pid == 0 || !filesystem_path(registered) {
            return ProjectMatch::Unknown;
        }
        let Some(rows) = list() else {
            return ProjectMatch::Unknown;
        };
        let mut matching = rows.iter().filter(|row| row.pid == pid);
        let Some(ProjectArg::Candidates(paths)) = matching.next().map(|row| &row.project) else {
            return ProjectMatch::Unknown;
        };
        let [only] = paths.as_slice() else {
            return ProjectMatch::Unknown;
        };
        if matching.next().is_some() || !filesystem_path(Path::new(only)) {
            return ProjectMatch::Unknown;
        }
        let registered = registered.to_owned();
        let candidate = Path::new(only).to_owned();
        match crate::library_files::wait_for(crate::unity_projects::READ_TIMEOUT, move || {
            same_directory(&registered, &candidate)
        }) {
            Some(Some(true)) => ProjectMatch::Ready,
            Some(Some(false)) => ProjectMatch::Different,
            _ => ProjectMatch::Unknown,
        }
    }

    fn same_directory(registered: &Path, candidate: &Path) -> Option<bool> {
        // Follow aliases and keep both handles open while comparing the
        // volume and full 128-bit file IDs, including on ReFS.
        let open = |path: &Path| {
            let file = File::options()
                .access_mode(FILE_READ_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .ok()?;
            file.metadata().ok()?.is_dir().then_some(file)
        };
        let a = open(registered)?;
        let b = open(candidate)?;
        Some(identity(&a)? == identity(&b)?)
    }

    fn identity(file: &File) -> Option<(u64, [u8; 16])> {
        let mut info = FILE_ID_INFO::default();
        // SAFETY: the file handle remains open and the output is sized for FileIdInfo.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            )
        };
        (ok != 0 && info.VolumeSerialNumber != 0 && info.FileId.Identifier != [0; 16])
            .then_some((info.VolumeSerialNumber, info.FileId.Identifier))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use ProjectMatch::*;

        fn process(pid: u32, paths: &[&Path]) -> UnityProcess {
            UnityProcess {
                pid,
                project: ProjectArg::Candidates(
                    paths
                        .iter()
                        .map(|p| p.to_str().unwrap().to_owned())
                        .collect(),
                ),
            }
        }

        #[test]
        fn unavailable_or_ambiguous_process_data_never_authorizes_delivery() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path();
            assert_eq!(verify_with(0, path, || unreachable!()), Unknown);
            assert_eq!(
                verify_with(1, Path::new("relative"), || unreachable!()),
                Unknown
            );
            assert_eq!(verify_with(1, path, || None), Unknown);
            for rows in [
                vec![],
                vec![process(2, &[path])],
                vec![UnityProcess {
                    pid: 1,
                    project: ProjectArg::Unknown,
                }],
                vec![process(1, &[])],
                vec![process(1, &[path, path])],
                vec![process(1, &[path]), process(1, &[path])],
                vec![process(1, &[Path::new(r"C:relative")])],
                vec![process(1, &[Path::new(r"\\.\pipe\invalid")])],
            ] {
                assert_eq!(verify_with(1, path, || Some(&rows)), Unknown);
            }
        }

        #[test]
        fn only_the_directory_named_by_the_selected_pid_matches() {
            let dir = tempfile::tempdir().unwrap();
            let registered = dir.path().join("A").join("同名 Project");
            let other = dir.path().join("B").join("同名 Project");
            std::fs::create_dir_all(&registered).unwrap();
            std::fs::create_dir_all(&other).unwrap();
            let check = |path: &Path| {
                let rows = [process(8, &[&registered]), process(7, &[path])];
                verify_with(7, &registered, || Some(&rows))
            };
            assert_eq!(check(&registered), Ready);
            assert_eq!(check(&registered.canonicalize().unwrap()), Ready);
            assert_eq!(check(&other), Different);
            assert_eq!(check(&registered.join("missing")), Unknown);
            let variant = registered.with_file_name("同名 project");
            if variant.is_dir() {
                assert_eq!(check(&variant), Ready);
            } else {
                // Windows also supports case-sensitive directories.
                std::fs::create_dir(&variant).unwrap();
                assert_eq!(check(&variant), Different);
            }
            let file = registered.join("file");
            File::create(&file).unwrap();
            assert_eq!(check(&file), Unknown);

            // Creating directory symlinks depends on the Windows developer setting.
            let alias = dir.path().join("alias");
            if std::os::windows::fs::symlink_dir(&other, &alias).is_ok() {
                assert_eq!(check(&alias), Different);
                std::fs::remove_dir(&alias).unwrap();
                std::os::windows::fs::symlink_dir(&registered, &alias).unwrap();
                assert_eq!(check(&alias), Ready);
            }
        }
    }
}
