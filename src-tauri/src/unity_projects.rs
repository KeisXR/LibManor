//! プロジェクト候補を探す場所と OS の起動処理。照合・起動可否は共通 Rust で判定。
use crate::unity::Os;
pub(crate) use libmanor_domain::unity_projects::*;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// 一覧を読む場所。テストではダミーのファイルを渡す。
#[derive(Clone, Debug, Default)]
pub(crate) struct Sources {
    /// ALCOM / VCC の `settings.json`。
    pub alcom_settings: Option<PathBuf>,
}

impl Sources {
    /// Windows は確かめた場所。Mac と Linux は vrc-get が使う場所（データ用のフォルダ）で、未確認。
    pub(crate) fn for_current_os() -> Self {
        let env = |key: &str| {
            std::env::var_os(key)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        let home = env("HOME").or_else(|| env("USERPROFILE"));
        let data = match Os::current() {
            Os::Windows => env("LOCALAPPDATA"),
            Os::Macos => home.map(|home| home.join("Library").join("Application Support")),
            Os::Linux => {
                env("XDG_DATA_HOME").or_else(|| home.map(|home| home.join(".local").join("share")))
            }
        };
        Sources {
            alcom_settings: data
                .map(|dir| dir.join("VRChatCreatorCompanion").join("settings.json")),
        }
    }
}

/// `<Unity> -projectPath <フォルダ>` の引数。シェルを通さない。
pub(crate) fn project_command(editor: &Path, project: &Path) -> Command {
    let mut command = Command::new(editor);
    command
        .arg("-projectPath")
        .arg(project)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(dir) = editor.parent() {
        command.current_dir(dir);
    }
    command
}

/// Unity を起動する。Unity 本体は終わらないので待たない。
pub(crate) fn launch(editor: &Path, project: &Path) -> Result<(), String> {
    let mut child = project_command(editor, project).spawn().map_err(|_| {
        "Unity を起動できませんでした。設定の「Unity」を確かめてください".to_string()
    })?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::time::Instant;

    #[test]
    fn project_command_passes_the_folder_as_one_argument() {
        // パスは OS の区切りで組み立てる（Windows の書き方では、ほかの OS で親のフォルダが空になる）。
        let editor_dir = Path::new("Unity").join("Editor");
        let project = Path::new("My Projects").join("Plum & Lime");
        let command = project_command(&editor_dir.join("Unity.exe"), &project);
        let args: Vec<_> = command
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert_eq!(
            args,
            ["-projectPath".to_string(), project.display().to_string()]
        );
        assert_eq!(command.get_current_dir(), Some(editor_dir.as_path()));
    }

    /// この PC の ALCOM の一覧を読むだけの確認。`cargo test -- --ignored real_alcom` で動かす。
    /// 件数と状態だけを出し、名前とパスは出さない。
    #[test]
    #[ignore]
    fn real_alcom_projects() {
        let sources = Sources::for_current_os();
        let path = sources.alcom_settings.expect("no data folder");
        let json = std::fs::read_to_string(&path).expect("ALCOM settings not found");
        let alcom = parse_user_projects(&json);
        let os = Os::current();
        let editors =
            crate::unity::status("", &crate::unity::Sources::for_current_os(), os).editors;
        let running = running_projects(&crate::unity_import::running_instances());
        let input = ListInput {
            alcom: Some(&alcom),
            stored: &[],
            links: &HashMap::new(),
            editors: &editors,
            running: running.as_deref(),
            os,
        };
        let found = candidates(&input);
        let paths: Vec<String> = found.iter().map(|(_, path, _)| path.clone()).collect();
        let started = Instant::now();
        let reads = read_projects(&paths, READ_TIMEOUT, LIST_TIMEOUT);
        let took = started.elapsed();
        let list = build_list(&input, &found, &reads);
        let count = |f: &dyn Fn(&UnityProject) -> bool| list.iter().filter(|p| f(p)).count();
        eprintln!(
            "alcom={} listed={} ok={} missing={} timeout={} avatar={} world={} unknown={} editorAvailable={} running={:?} editors={} took={:?}",
            alcom.len(),
            list.len(),
            count(&|p| p.state == "ok"),
            count(&|p| p.state == "missing"),
            count(&|p| p.state == "timeout"),
            count(&|p| p.kind == "avatar"),
            count(&|p| p.kind == "world"),
            count(&|p| p.kind == "unknown"),
            count(&|p| p.editor_available),
            list.iter()
                .map(|p| p.running)
                .collect::<std::collections::BTreeSet<_>>(),
            editors.len(),
            took,
        );
        assert_eq!(list.len(), alcom.len());
    }
}
