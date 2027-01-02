//! Discover platform-specific Unity Hub paths before querying the shared editor rules.
pub(crate) use libmanor_domain::unity::{Os, UnityStatus, validate_manual};
use std::path::PathBuf;

/// 検出に使う場所。テストではダミーのフォルダを渡す。
#[derive(Clone, Debug, Default)]
pub(crate) struct Sources {
    pub hub_dir: Option<PathBuf>,
    pub default_root: Option<PathBuf>,
}

impl Sources {
    pub(crate) fn for_current_os() -> Self {
        let os = Os::current();
        let env = |key: &str| {
            std::env::var_os(key)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        let home = env("HOME").or_else(|| env("USERPROFILE"));
        match os {
            Os::Windows => Sources {
                hub_dir: env("APPDATA").map(|dir| dir.join("UnityHub")),
                default_root: Some(
                    env("ProgramFiles")
                        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"))
                        .join("Unity")
                        .join("Hub")
                        .join("Editor"),
                ),
            },
            Os::Macos => Sources {
                hub_dir: home.as_ref().map(|home| {
                    home.join("Library")
                        .join("Application Support")
                        .join("UnityHub")
                }),
                default_root: Some(PathBuf::from("/Applications/Unity/Hub/Editor")),
            },
            Os::Linux => Sources {
                hub_dir: env("XDG_CONFIG_HOME")
                    .or_else(|| home.as_ref().map(|home| home.join(".config")))
                    .map(|dir| dir.join("UnityHub")),
                default_root: home.map(|home| home.join("Unity").join("Hub").join("Editor")),
            },
        }
    }
}

pub(crate) fn status(selected: &str, sources: &Sources, os: Os) -> UnityStatus {
    libmanor_domain::unity::status(
        selected,
        sources.hub_dir.as_deref(),
        sources.default_root.as_deref(),
        os,
    )
}
