//! Unity プロジェクトの一覧（docs/unity-projects.md の段階 1）。
//!
//! - 一覧は ALCOM / VCC の `settings.json` の `userProjects` と、利用者が手で足したフォルダ。
//!   ALCOM の一覧は DB に写さず、毎回読む。
//! - プロジェクトのフォルダは読むだけ。`ProjectSettings/ProjectVersion.txt` と
//!   `Packages` のパッケージ情報だけを読む。外部の `file:` 参照先は開かない。
//! - 開くのは、プロジェクトの版とちょうど同じ版の Unity だけ。違う版で開くと Unity が
//!   プロジェクトを変換し、元に戻せないため。
//! - プロジェクトの名前とパスはログに書かない。

use crate::unity::{Os, UnityEditor, UnityInstance, dedupe_key, is_unity_version};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 1 件の読み取りの上限。切れた共有や外したドライブで画面を止めないため。
pub const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// 一覧全体の上限。過ぎたら残りは読まずに「確認できません」にする。
pub const LIST_TIMEOUT: Duration = Duration::from_secs(5);

pub const VERSION_FILE: &str = "ProjectSettings/ProjectVersion.txt";
pub const VPM_MANIFEST: &str = "Packages/vpm-manifest.json";
pub const UPM_MANIFEST: &str = "Packages/manifest.json";

/// Unity 拡張の参照先を識別する固定値。配置する側と確認する側で同じ名前を使う。
pub mod bridge_paths {
    pub const OLD_ID: &str = "app.vrclibman.desktop";
    pub const NEW_ID: &str = "app.libmanor.desktop";
    pub const PACKAGE_FOLDER: &str = "unity-package";
    pub const PACKAGE_NAME: &str = "app.vrclibman.unity";
    /// 開発版と配布版の起動順で参照先のスクリプトが入れ替わらないように分ける。
    pub const DEV_PACKAGE_FOLDER: &str = "unity-package-dev";
}

/// OS 側で PID と登録済みフォルダを照合した結果。タイトルの一致だけで Ready にしない。
#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum ProjectMatch {
    Ready,
    Different,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VpmPackage {
    pub name: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAvatar {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityProject {
    /// パスから決めた 16 桁の 16 進。URL と DB のキーに使う。
    pub id: String,
    /// フォルダ名。Unity の窓のタイトルと同じ。
    pub name: String,
    pub path: String,
    /// "ok"、"missing"（プロジェクトの形のフォルダが無い）、"timeout"（読めなかった）。
    pub state: &'static str,
    /// 例: 2022.3.22f1。読めなければ空。
    pub version: String,
    /// "avatar"、"world"、"unknown"。
    pub kind: &'static str,
    pub packages: Vec<VpmPackage>,
    /// "alcom"（ALCOM / VCC の一覧）、"manual"（手で足した）、"linked"（結び付けたときに覚えた）。
    pub source: &'static str,
    pub hidden: bool,
    /// "open"、"maybe"（同名の窓のフォルダーが未確認）、"closed"、"unknown"（調べられない OS）。
    pub running: &'static str,
    /// プロジェクトの版と同じ版の Unity が見つかった。
    pub editor_available: bool,
    pub avatars: Vec<ProjectAvatar>,
    /// `Assets` の更新日時（UNIX 秒）。読めなければ `None`。
    pub modified: Option<i64>,
    /// プロジェクト専用のサムネイル（`project_thumbs`）。無ければ `None`。
    pub thumbnail_path: Option<String>,
    /// サムネイルの更新時刻（UNIX ミリ秒）。差し替えたあとの再読み込みに使う。
    pub thumbnail_version: Option<u64>,
    /// サムネイルの出どころ（`"manual"`・`"unity_manual"`・`"unity"`）。
    pub thumbnail_source: Option<String>,
    /// 調べ済みの導入済み・一部導入済みの商品数。未調査・古い結果のときは `None`。
    pub installed_count: Option<u32>,
    /// このプロジェクトに VRCLibMan の Unity エディタ拡張が入っているか。
    pub bridge_installed: bool,
    /// 別の OS のローカル参照。導入済みのまま扱い、一括追加では書き換えない。
    pub bridge_needs_repair: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnityProjectList {
    pub projects: Vec<UnityProject>,
    /// ALCOM / VCC の設定ファイルを読めた。
    pub alcom_found: bool,
    /// 読んでいる設定ファイル。表示用。
    pub alcom_path: String,
}

/// DB に残しているプロジェクトの行。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredProject {
    pub id: String,
    pub path: String,
    pub manual: bool,
    pub hidden: bool,
    pub thumbnail_path: Option<String>,
    pub thumbnail_source: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    /// すでに開いていたので起動しなかった。
    pub already_open: bool,
}

/// 前後の空白と引用符、末尾の区切りを外す。Windows では `/` を `\` にそろえる。
pub fn clean_path(path: &str, os: Os) -> String {
    let trimmed = path.trim().trim_matches('"').trim();
    let text = match os {
        Os::Windows => trimmed.replace('/', "\\"),
        _ => trimmed.to_string(),
    };
    let mut text = text.as_str();
    while text.len() > 1 && (text.ends_with('\\') || text.ends_with('/')) {
        // `C:\` と `/` はそのまま。
        if os == Os::Windows && text.len() == 3 && text.as_bytes()[1] == b':' {
            break;
        }
        text = &text[..text.len() - 1];
    }
    text.to_string()
}

/// 正規化したパスから決める id。FNV-1a 64 bit。
pub fn project_id(path: &str, os: Os) -> String {
    const OFFSET: u64 = 0xcbf29ce484222325;
    const PRIME: u64 = 0x00000100000001b3;
    let key = dedupe_key(&clean_path(path, os), os);
    let mut hash = OFFSET;
    for byte in b"vrclibman-unity-project\0".iter().chain(key.as_bytes()) {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:016x}")
}

pub fn valid_project_id(id: &str) -> bool {
    id.len() == 16
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// `settings.json` の `userProjects`。文字列でない要素と空の文字列は捨てる。壊れた JSON は空。
pub fn parse_user_projects(json: &str) -> Vec<String> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(strip_bom(json)) else {
        return Vec::new();
    };
    value
        .get("userProjects")
        .and_then(|projects| projects.as_array())
        .map(|projects| {
            projects
                .iter()
                .filter_map(|item| item.as_str())
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// `ProjectVersion.txt` の `m_EditorVersion`。Unity の版の形でなければ `None`。
pub fn parse_project_version(text: &str) -> Option<String> {
    strip_bom(text).lines().find_map(|line| {
        let version = line.trim().strip_prefix("m_EditorVersion:")?.trim();
        is_unity_version(version).then(|| version.to_string())
    })
}

/// `vpm-manifest.json` の入っているパッケージ（`locked`、無ければ `dependencies`）と、それから決まる種類。
pub fn parse_vpm_manifest(json: &str) -> (&'static str, Vec<VpmPackage>) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(strip_bom(json)) else {
        return ("unknown", Vec::new());
    };
    let section = ["locked", "dependencies"]
        .iter()
        .find_map(|key| value.get(*key).and_then(|section| section.as_object()))
        .filter(|section| !section.is_empty());
    let mut packages: Vec<VpmPackage> = section
        .map(|section| {
            section
                .iter()
                .filter(|(name, _)| !name.trim().is_empty())
                .map(|(name, entry)| VpmPackage {
                    name: name.clone(),
                    version: entry
                        .get("version")
                        .and_then(|version| version.as_str())
                        .unwrap_or("")
                        .to_string(),
                })
                .collect()
        })
        .unwrap_or_default();
    packages.sort_by(|a, b| a.name.cmp(&b.name));
    let has = |name: &str| packages.iter().any(|package| package.name == name);
    let kind = if has("com.vrchat.avatars") {
        "avatar"
    } else if has("com.vrchat.worlds") {
        "world"
    } else {
        "unknown"
    };
    (kind, packages)
}

/// `Assets` と `ProjectVersion.txt` のあるフォルダだけをプロジェクトとする。
pub fn is_project_dir(path: &Path) -> bool {
    path.join("Assets").is_dir() && path.join(VERSION_FILE).is_file()
}

/// プロジェクト 1 件から読んだもの。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectFacts {
    pub version: String,
    pub kind: &'static str,
    pub packages: Vec<VpmPackage>,
    pub modified: Option<i64>,
    pub bridge: BridgeInstallation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BridgeInstallation {
    Missing,
    Present,
    ForeignReference,
}

/// 管理下の既知の絶対パスだけを対象とする。任意の file: パスや共有先を読みに行かない。
pub fn foreign_bridge_reference(reference: &str, os: Os) -> bool {
    use bridge_paths::{DEV_PACKAGE_FOLDER, NEW_ID, OLD_ID, PACKAGE_FOLDER, PACKAGE_NAME};
    let Some(path) = reference.strip_prefix("file:") else {
        return false;
    };
    let path = path.trim_end_matches('/');
    let Some((base, name)) = path.rsplit_once('/') else {
        return false;
    };
    let Some((base, folder)) = base.rsplit_once('/') else {
        return false;
    };
    if name != PACKAGE_NAME
        || !matches!(folder, PACKAGE_FOLDER | DEV_PACKAGE_FOLDER)
        || path.split('/').any(|part| matches!(part, "." | ".."))
    {
        return false;
    }
    let Some((base, OLD_ID | NEW_ID)) = base.rsplit_once('/') else {
        return false;
    };
    if base.starts_with("/Users/") && base.ends_with("/Library/Application Support") {
        os != Os::Macos
    } else if base.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && base.get(1..3) == Some(":/")
        && base.ends_with("/AppData/Local")
    {
        os != Os::Windows
    } else {
        base.starts_with("/home/") && base.ends_with("/.local/share") && os != Os::Linux
    }
}

fn bridge_installation(path: &Path, vpm: Option<&str>) -> BridgeInstallation {
    use BridgeInstallation::*;
    let name = bridge_paths::PACKAGE_NAME;
    if vpm.is_some_and(|json| vpm_has_bridge(json).unwrap_or(false)) {
        return Present;
    }
    if path
        .join("Packages")
        .join(name)
        .join("package.json")
        .is_file()
    {
        return Present;
    }
    let reference = std::fs::read_to_string(path.join(UPM_MANIFEST))
        .ok()
        .and_then(|json| serde_json::from_str::<serde_json::Value>(strip_bom(&json)).ok())
        .and_then(|root| root.get("dependencies")?.get(name).cloned());
    match reference {
        None => Missing,
        Some(serde_json::Value::String(value))
            if foreign_bridge_reference(&value, Os::current()) =>
        {
            ForeignReference
        }
        Some(_) => Present,
    }
}

/// locked にまだ現れていない追加直後の VPM 依存も保護する。
pub fn vpm_has_bridge(json: &str) -> Option<bool> {
    let value = serde_json::from_str::<serde_json::Value>(strip_bom(json)).ok()?;
    let root = value.as_object()?;
    for key in ["locked", "dependencies"] {
        if let Some(section) = root.get(key)
            && section
                .as_object()?
                .contains_key(bridge_paths::PACKAGE_NAME)
        {
            return Some(true);
        }
    }
    Some(false)
}

/// フォルダを読む。プロジェクトの形でなければ `None`。
pub fn read_project(path: &Path) -> Option<ProjectFacts> {
    if !is_project_dir(path) {
        return None;
    }
    let version = std::fs::read_to_string(path.join(VERSION_FILE))
        .ok()
        .and_then(|text| parse_project_version(&text))
        .unwrap_or_default();
    let vpm = std::fs::read_to_string(path.join(VPM_MANIFEST)).ok();
    let (kind, packages) = vpm
        .as_deref()
        .map(parse_vpm_manifest)
        .unwrap_or(("unknown", Vec::new()));
    let bridge = bridge_installation(path, vpm.as_deref());
    let modified = std::fs::metadata(path.join("Assets"))
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|elapsed| elapsed.as_secs() as i64);
    Some(ProjectFacts {
        version,
        kind,
        packages,
        modified,
        bridge,
    })
}

/// 読み取りの結果。`Err(())` は時間切れ。
type Read = Result<Option<ProjectFacts>, ()>;

/// プロジェクトを順に読む。1 件 `per_item`、全体 `total` まで。過ぎたものは時間切れ。
pub fn read_projects(paths: &[String], per_item: Duration, total: Duration) -> Vec<Read> {
    read_projects_while(paths, per_item, total, || false, read_project)
}

/// The trial indexer checks local paths inside the same deadline as the read.
/// On shutdown the results are a prefix of the candidates passed to build_list.
pub fn read_projects_while(
    paths: &[String],
    per_item: Duration,
    total: Duration,
    stopping: impl Fn() -> bool,
    read: fn(&Path) -> Option<ProjectFacts>,
) -> Vec<Read> {
    let started = Instant::now();
    paths
        .iter()
        .take_while(|_| !stopping())
        .map(|path| {
            let left = total.saturating_sub(started.elapsed());
            if left.is_zero() {
                return Err(());
            }
            let owned = PathBuf::from(path);
            crate::library_files::wait_for(per_item.min(left), move || read(&owned)).ok_or(())
        })
        .collect()
}

/// 一覧を組み立てる入力。
pub struct ListInput<'a> {
    pub alcom: Option<&'a [String]>,
    pub stored: &'a [StoredProject],
    pub links: &'a HashMap<String, Vec<ProjectAvatar>>,
    pub editors: &'a [UnityEditor],
    /// 起動中の Unity の（窓の見出し `Project - Scene - Platform`、版）。調べられない OS では `None`。
    pub running: Option<&'a [(String, String)]>,
    pub os: Os,
}

/// 並べる順の候補。ALCOM の並び、次に DB の行。同じ id は最初の 1 つだけ。
pub fn candidates(input: &ListInput<'_>) -> Vec<(String, String, &'static str)> {
    let manual: HashSet<&str> = input
        .stored
        .iter()
        .filter(|row| row.manual)
        .map(|row| row.id.as_str())
        .collect();
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    for path in input.alcom.unwrap_or(&[]) {
        let path = clean_path(path, input.os);
        let id = project_id(&path, input.os);
        if seen.insert(id.clone()) {
            found.push((id, path, "alcom"));
        }
    }
    for row in input.stored {
        // アバターを消したあとに残った、印もサムネイルも結び付けも無い行は出さない。
        let needed = row.manual
            || row.hidden
            || row.thumbnail_path.is_some()
            || input.links.contains_key(&row.id);
        if needed && seen.insert(row.id.clone()) {
            let source = if manual.contains(row.id.as_str()) {
                "manual"
            } else {
                "linked"
            };
            found.push((row.id.clone(), row.path.clone(), source));
        }
    }
    found
}

fn folder_name(path: &str) -> String {
    path.rsplit(['\\', '/'])
        .find(|part| !part.is_empty())
        .unwrap_or(path)
        .to_string()
}

/// 窓の見出し（`Project - Scene - Platform`）がこのプロジェクト名で始まるか。
/// プロジェクト名にも「 - 」が入り得るので、見出しを区切らずに先頭で比べる。
pub fn heading_names(heading: &str, name: &str) -> bool {
    heading == name
        || heading
            .strip_prefix(name)
            .is_some_and(|rest| rest.starts_with(" - "))
}

/// 送信時の照合と候補表示で同じ条件を使う。非表示の同名プロジェクトも
/// 一意性の判定に含める。窓の表示用の短い名前から推測しない。
pub fn project_for_heading<'a>(
    projects: &'a [UnityProject],
    heading: &str,
    version: &str,
) -> Option<&'a UnityProject> {
    let mut matched = projects.iter().filter(|project| {
        project.state == "ok"
            && !project.version.is_empty()
            && project.version == version
            && heading_names(heading, &project.name)
    });
    let project = matched.next()?;
    matched.next().is_none().then_some(project)
}

/// Explicit project transfers require more than a matching window caption.
/// Ready holds an index in this snapshot only, never a reusable authorization.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectDestination {
    Ready(usize),
    Closed,
    Ambiguous,
    Different,
    Unknown,
    Changed,
}

pub fn project_destination(
    projects: &[UnityProject],
    windows: &[UnityInstance],
    expected: &str,
    verify: impl FnOnce(u32, &str) -> ProjectMatch,
) -> ProjectDestination {
    use ProjectDestination::*;

    let mut registered = projects.iter().filter(|p| p.id == expected);
    let Some(p) = registered.next() else {
        return Changed;
    };
    if p.hidden || p.state != "ok" || p.version.is_empty() || p.name.is_empty() {
        return Changed;
    }
    if registered.next().is_some()
        || p.running == "maybe"
        || projects
            .iter()
            .any(|other| other.id != expected && other.name == p.name && other.version == p.version)
    {
        return Ambiguous;
    }
    let mut matching = windows
        .iter()
        .enumerate()
        .filter(|(_, w)| w.version == p.version && heading_names(&w.heading, &p.name));
    let Some((index, w)) = matching.next() else {
        return if p.running == "closed" {
            Closed
        } else {
            Unknown
        };
    };
    if matching.next().is_some()
        || project_for_heading(projects, &w.heading, &w.version).is_none()
        || windows
            .iter()
            .enumerate()
            .any(|(i, other)| i != index && (other.pid == w.pid || other.window == w.window))
    {
        return Ambiguous;
    }
    if p.running != "open" || w.pid == 0 || w.window.parse::<usize>().unwrap_or_default() == 0 {
        return Unknown;
    }
    match verify(w.pid, &p.path) {
        ProjectMatch::Ready => Ready(index),
        ProjectMatch::Different => Different,
        ProjectMatch::Unknown => Unknown,
    }
}

/// 開いているかの判定。窓の見出しと版で照らす。1 つの窓に当てはまるプロジェクトが
/// 2 つ以上あるとき（同じ名前と版、`Avatar` と `Avatar - Main` など）は決めず `maybe` にする。
/// `projects` は（名前、版）で、結果も同じ並び。
fn running_states(
    projects: &[(String, String)],
    running: Option<&[(String, String)]>,
) -> Vec<&'static str> {
    let Some(running) = running else {
        return vec!["unknown"; projects.len()];
    };
    let mut states = vec!["closed"; projects.len()];
    for (heading, version) in running {
        let matched: Vec<usize> = projects
            .iter()
            .enumerate()
            .filter(|(_, (name, project_version))| {
                !project_version.is_empty()
                    && project_version == version
                    && heading_names(heading, name)
            })
            .map(|(index, _)| index)
            .collect();
        let state = if matched.len() == 1 { "open" } else { "maybe" };
        for index in matched {
            // ほかの窓で「開いている」と決まったものは、そのままにする。
            if states[index] != "open" {
                states[index] = state;
            }
        }
    }
    states
}

/// 一覧の起動表示と「開く」の直前に使う。見出しだけでは未登録の同名フォルダーと
/// 区別できない。候補の全てが別物と分かったときだけ、同名でも「閉じている」とする。
/// 送信先の窓の一意性は別途 project_destination で毎回確認する。
pub fn confirm_running(
    projects: &mut [UnityProject],
    windows: &[UnityInstance],
    verify: impl Fn(u32, &str) -> ProjectMatch,
) {
    let started = Instant::now();
    for project in projects {
        if project.state != "ok" || project.name.is_empty() || project.version.is_empty() {
            continue;
        }
        let mut state = "closed";
        for window in windows
            .iter()
            .filter(|w| w.version == project.version && heading_names(&w.heading, &project.name))
        {
            if started.elapsed() >= READ_TIMEOUT {
                state = "maybe";
                break;
            }
            match verify(window.pid, &project.path) {
                ProjectMatch::Ready => {
                    state = "open";
                    break;
                }
                ProjectMatch::Unknown => state = "maybe",
                ProjectMatch::Different => {}
            }
        }
        project.running = state;
    }
}

/// 版がちょうど同じ Unity。
pub fn matching_editor<'a>(editors: &'a [UnityEditor], version: &str) -> Option<&'a UnityEditor> {
    if version.is_empty() {
        return None;
    }
    editors.iter().find(|editor| editor.version == version)
}

/// 候補と読み取りの結果から一覧を作る。`reads` は `candidates` と同じ並び。
pub fn build_list(
    input: &ListInput<'_>,
    candidates: &[(String, String, &'static str)],
    reads: &[Read],
) -> Vec<UnityProject> {
    let hidden: HashSet<&str> = input
        .stored
        .iter()
        .filter(|row| row.hidden)
        .map(|row| row.id.as_str())
        .collect();
    let thumbs: HashMap<&str, (&Option<String>, &Option<String>)> = input
        .stored
        .iter()
        .map(|row| {
            (
                row.id.as_str(),
                (&row.thumbnail_path, &row.thumbnail_source),
            )
        })
        .collect();
    let names: Vec<(String, String)> = candidates
        .iter()
        .zip(reads)
        .map(|((_, path, _), read)| {
            let version = match read {
                Ok(Some(facts)) => facts.version.clone(),
                _ => String::new(),
            };
            (folder_name(path), version)
        })
        .collect();
    let states = running_states(&names, input.running);
    let mut projects: Vec<UnityProject> = candidates
        .iter()
        .zip(reads)
        .zip(states)
        .map(|(((id, path, source), read), running)| {
            let name = folder_name(path);
            let (state, facts) = match read {
                Ok(Some(facts)) => ("ok", Some(facts)),
                Ok(None) => ("missing", None),
                Err(()) => ("timeout", None),
            };
            let version = facts.map(|facts| facts.version.clone()).unwrap_or_default();
            UnityProject {
                id: id.clone(),
                running,
                editor_available: matching_editor(input.editors, &version).is_some(),
                name,
                path: path.clone(),
                state,
                kind: facts.map(|facts| facts.kind).unwrap_or("unknown"),
                packages: facts
                    .map(|facts| facts.packages.clone())
                    .unwrap_or_default(),
                source,
                hidden: hidden.contains(id.as_str()),
                avatars: input.links.get(id).cloned().unwrap_or_default(),
                modified: facts.and_then(|facts| facts.modified),
                thumbnail_path: thumbs
                    .get(id.as_str())
                    .and_then(|(path, _)| (*path).clone()),
                thumbnail_version: None,
                thumbnail_source: thumbs
                    .get(id.as_str())
                    .and_then(|(_, source)| (*source).clone()),
                installed_count: None,
                bridge_installed: facts
                    .is_some_and(|facts| facts.bridge != BridgeInstallation::Missing),
                bridge_needs_repair: facts
                    .is_some_and(|facts| facts.bridge == BridgeInstallation::ForeignReference),
                version,
            }
        })
        .collect();
    // 新しく触ったものから。読めなかったものは後ろ。
    projects.sort_by(|a, b| {
        b.modified
            .cmp(&a.modified)
            .then_with(|| a.name.cmp(&b.name))
    });
    projects
}

/// 商品を渡せそうなプロジェクト（「Unityで開く」で Unity が起動していないときの候補）。
/// 商品の対応アバターに結び付けたもの、ワールドの商品ならワールドのプロジェクト（結び付けは要らない）。
/// 隠したものは出さない。並びは一覧のまま。
pub fn projects_for_product(
    projects: Vec<UnityProject>,
    avatar_ids: &HashSet<String>,
    world_product: bool,
) -> Vec<UnityProject> {
    projects
        .into_iter()
        .filter(|project| {
            !project.hidden
                && (project
                    .avatars
                    .iter()
                    .any(|avatar| avatar_ids.contains(&avatar.id))
                    || (world_product && project.kind == "world"))
        })
        .collect()
}

/// 開く前の確認。開いていれば起動しない。版の合う Unity が無ければ開かない。
pub fn editor_for_open<'a>(
    project: &UnityProject,
    editors: &'a [UnityEditor],
) -> Result<Option<&'a UnityEditor>, String> {
    match project.state {
        "missing" => return Err("プロジェクトのフォルダが見つかりません".into()),
        "timeout" => {
            return Err(
                "プロジェクトのフォルダを読めませんでした。ドライブや共有の接続を確かめてください"
                    .into(),
            );
        }
        _ => {}
    }
    if project.running == "open" {
        return Ok(None);
    }
    if project.running == "maybe" {
        return Err(
            "同名の Unity のフォルダーを確認できません。二重起動を防ぐため、起動を中止しました。Unity を確認して一覧を読み直してください。".into(),
        );
    }
    if project.version.is_empty() {
        return Err(
            "プロジェクトの Unity の版が読めません。ALCOM か Unity Hub で開いてください".into(),
        );
    }
    matching_editor(editors, &project.version)
        .map(Some)
        .ok_or_else(|| {
            format!(
                "このプロジェクトは Unity {} で作られています。同じ版の Unity が見つからないので、ALCOM か Unity Hub で開いてください",
                project.version
            )
        })
}

/// 手で足すフォルダを確かめる。
pub fn validate_new_project(path: &str, os: Os) -> Result<String, String> {
    let path = clean_path(path, os);
    if path.is_empty() || !Path::new(&path).is_absolute() {
        return Err("プロジェクトのフォルダを選んでください".into());
    }
    if Path::new(&path)
        .components()
        .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err("プロジェクトのフォルダを選んでください".into());
    }
    let owned = PathBuf::from(&path);
    match crate::library_files::wait_for(READ_TIMEOUT, move || is_project_dir(&owned)) {
        Some(true) => Ok(path),
        Some(false) => Err(
            "Unity のプロジェクトではありません。Assets と ProjectSettings のあるフォルダを選んでください"
                .into(),
        ),
        None => Err("フォルダを読めませんでした。ドライブや共有の接続を確かめてください".into()),
    }
}

/// 起動中の Unity の（窓の見出し `Project - Scene - Platform`、版）。Windows 以外では `None`。
pub fn running_projects(windows: &[UnityInstance]) -> Option<Vec<(String, String)>> {
    if Os::current() != Os::Windows {
        return None;
    }
    Some(
        windows
            .iter()
            .map(|instance| (instance.heading.clone(), instance.version.clone()))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn editor(version: &str) -> UnityEditor {
        UnityEditor {
            version: version.into(),
            path: format!("C:\\Unity\\{version}\\Editor\\Unity.exe"),
            source: "hub".into(),
        }
    }

    fn make_project(root: &Path, name: &str, version: &str, manifest: Option<&str>) -> PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(dir.join("Assets")).unwrap();
        std::fs::create_dir_all(dir.join("ProjectSettings")).unwrap();
        std::fs::write(
            dir.join(VERSION_FILE),
            format!("m_EditorVersion: {version}\nm_EditorVersionWithRevision: {version} (abc)\n"),
        )
        .unwrap();
        if let Some(manifest) = manifest {
            std::fs::create_dir_all(dir.join("Packages")).unwrap();
            std::fs::write(dir.join(VPM_MANIFEST), manifest).unwrap();
        }
        dir
    }

    #[test]
    fn user_projects_are_strings_only() {
        let json = "\u{feff}{\"userProjects\":[\"D:\\\\ALCOM\\\\Kip2\",3,\"\",\"  \",null,\"C:\\\\a\"],\"other\":1}";
        assert_eq!(parse_user_projects(json), vec!["D:\\ALCOM\\Kip2", "C:\\a"]);
        assert!(parse_user_projects("{").is_empty());
        assert!(parse_user_projects("{\"userProjects\":\"x\"}").is_empty());
        assert!(parse_user_projects("[]").is_empty());
    }

    #[test]
    fn project_version_needs_a_unity_version() {
        assert_eq!(
            parse_project_version("m_EditorVersion: 2022.3.22f1\nm_EditorVersionWithRevision: x"),
            Some("2022.3.22f1".into())
        );
        assert_eq!(parse_project_version("m_EditorVersion: latest"), None);
        assert_eq!(parse_project_version(""), None);
    }

    #[test]
    fn manifest_decides_the_kind() {
        let (kind, packages) = parse_vpm_manifest(
            r#"{"dependencies":{"com.vrchat.avatars":{"version":"3.10.6"}},
                "locked":{"com.vrchat.base":{"version":"3.10.6"},"com.vrchat.avatars":{"version":"3.10.6"},"jp.lilxyzw.liltoon":{"version":"2.4.1"}}}"#,
        );
        assert_eq!(kind, "avatar");
        assert_eq!(
            packages.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            [
                "com.vrchat.avatars",
                "com.vrchat.base",
                "jp.lilxyzw.liltoon"
            ]
        );
        assert_eq!(packages[2].version, "2.4.1");
        let (kind, packages) =
            parse_vpm_manifest(r#"{"dependencies":{"com.vrchat.worlds":{"version":"3.7.0"}}}"#);
        assert_eq!((kind, packages.len()), ("world", 1));
        assert_eq!(parse_vpm_manifest("{}").0, "unknown");
        assert_eq!(parse_vpm_manifest("not json").0, "unknown");
    }

    #[test]
    fn ids_follow_the_normalized_path() {
        let a = project_id("D:\\ALCOM\\Kip2", Os::Windows);
        assert_eq!(a.len(), 16);
        assert!(valid_project_id(&a));
        assert_eq!(a, project_id("d:/alcom/kip2/", Os::Windows));
        assert_eq!(a, project_id(" \"D:\\ALCOM\\Kip2\" ", Os::Windows));
        assert_ne!(a, project_id("D:\\ALCOM\\Kip3", Os::Windows));
        assert_ne!(
            project_id("/home/a/Kip", Os::Linux),
            project_id("/home/a/kip", Os::Linux)
        );
        assert!(!valid_project_id("../../etc"));
        assert_eq!(clean_path("C:\\", Os::Windows), "C:\\");
        assert_eq!(clean_path("/", Os::Linux), "/");
    }

    #[test]
    fn only_project_shaped_folders_are_read() {
        let root = tempfile::tempdir().unwrap();
        let project = make_project(
            root.path(),
            "Plum",
            "2022.3.22f1",
            Some(r#"{"locked":{"com.vrchat.avatars":{"version":"3.10.6"}}}"#),
        );
        let facts = read_project(&project).unwrap();
        assert_eq!(facts.version, "2022.3.22f1");
        assert_eq!(facts.kind, "avatar");
        assert!(facts.modified.is_some());
        std::fs::create_dir_all(root.path().join("NotProject").join("Assets")).unwrap();
        assert!(read_project(&root.path().join("NotProject")).is_none());
        assert!(read_project(&root.path().join("Gone")).is_none());
        let bare = make_project(root.path(), "Bare", "2022.3.22f1", None);
        assert_eq!(read_project(&bare).unwrap().kind, "unknown");
    }

    #[test]
    fn list_merges_sources_and_marks_state() {
        let root = tempfile::tempdir().unwrap();
        let plum = make_project(root.path(), "Plum", "2022.3.22f1", None);
        let old = make_project(root.path(), "Old", "2019.4.31f1", None);
        let plum_text = plum.display().to_string();
        let gone = root.path().join("Gone").display().to_string();
        let manual = make_project(root.path(), "Hand", "2022.3.22f1", None)
            .display()
            .to_string();
        let alcom = vec![
            plum_text.clone(),
            old.display().to_string(),
            gone.clone(),
            plum_text.to_uppercase(),
        ];
        let os = Os::current();
        let stored = vec![
            StoredProject {
                id: project_id(&manual, os),
                path: manual.clone(),
                manual: true,
                hidden: false,
                thumbnail_path: None,
                thumbnail_source: None,
            },
            StoredProject {
                id: project_id(&gone, os),
                path: gone.clone(),
                manual: false,
                hidden: true,
                thumbnail_path: None,
                thumbnail_source: None,
            },
        ];
        let mut links = HashMap::new();
        links.insert(
            project_id(&plum_text, os),
            vec![ProjectAvatar {
                id: "plum".into(),
                name: "プラム".into(),
            }],
        );
        let editors = vec![editor("2022.3.22f1")];
        let running = vec![("Plum".to_string(), "2022.3.22f1".to_string())];
        let input = ListInput {
            alcom: Some(&alcom),
            stored: &stored,
            links: &links,
            editors: &editors,
            running: Some(&running),
            os,
        };
        let found = candidates(&input);
        // Windows では大文字の重複がまとまる。
        let expected = if os == Os::Windows { 4 } else { 5 };
        assert_eq!(found.len(), expected);
        let paths: Vec<String> = found.iter().map(|(_, path, _)| path.clone()).collect();
        let reads = read_projects(&paths, READ_TIMEOUT, LIST_TIMEOUT);
        let list = build_list(&input, &found, &reads);
        let by_name = |name: &str| list.iter().find(|p| p.name == name).unwrap();
        let plum = by_name("Plum");
        assert_eq!(plum.source, "alcom");
        assert_eq!(plum.running, "open");
        assert!(plum.editor_available);
        assert_eq!(plum.avatars[0].id, "plum");
        let old = by_name("Old");
        assert!(!old.editor_available);
        assert_eq!(old.running, "closed");
        assert_eq!(by_name("Hand").source, "manual");
        let gone = by_name("Gone");
        assert_eq!(gone.state, "missing");
        assert!(gone.hidden);
        assert_eq!(gone.source, "alcom");
    }

    #[test]
    fn same_name_and_version_is_not_decided() {
        let root = tempfile::tempdir().unwrap();
        let a = make_project(&root.path().join("a"), "Plum", "2022.3.22f1", None);
        let b = make_project(&root.path().join("b"), "Plum", "2022.3.22f1", None);
        let alcom = vec![a.display().to_string(), b.display().to_string()];
        let running = vec![("Plum".to_string(), "2022.3.22f1".to_string())];
        let input = ListInput {
            alcom: Some(&alcom),
            stored: &[],
            links: &HashMap::new(),
            editors: &[],
            running: Some(&running),
            os: Os::current(),
        };
        let found = candidates(&input);
        let paths: Vec<String> = found.iter().map(|(_, path, _)| path.clone()).collect();
        let list = build_list(
            &input,
            &found,
            &read_projects(&paths, READ_TIMEOUT, LIST_TIMEOUT),
        );
        assert!(list.iter().all(|project| project.running == "maybe"));
        let unknown = ListInput {
            running: None,
            ..input
        };
        let list = build_list(
            &unknown,
            &found,
            &read_projects(&paths, READ_TIMEOUT, LIST_TIMEOUT),
        );
        assert!(list.iter().all(|project| project.running == "unknown"));
    }

    #[test]
    fn opening_needs_the_exact_version() {
        let mut project = UnityProject {
            id: "0".repeat(16),
            name: "Plum".into(),
            path: "C:\\Plum".into(),
            state: "ok",
            version: "2022.3.22f1".into(),
            kind: "avatar",
            packages: vec![],
            source: "alcom",
            hidden: false,
            running: "closed",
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
        let editors = vec![editor("2022.3.6f1"), editor("2022.3.22f1")];
        assert_eq!(
            editor_for_open(&project, &editors)
                .unwrap()
                .unwrap()
                .version,
            "2022.3.22f1"
        );
        let other = vec![editor("2022.3.6f1")];
        let error = editor_for_open(&project, &other).unwrap_err();
        assert!(error.contains("2022.3.22f1"));
        project.running = "open";
        assert!(editor_for_open(&project, &other).unwrap().is_none());
        project.running = "maybe";
        assert!(editor_for_open(&project, &other).is_err());
        assert!(editor_for_open(&project, &editors).is_err());
        project.state = "missing";
        assert!(editor_for_open(&project, &editors).is_err());
    }

    fn sample_project(
        id: &str,
        kind: &'static str,
        avatars: &[&str],
        hidden: bool,
    ) -> UnityProject {
        UnityProject {
            id: id.into(),
            name: id.into(),
            path: format!("C:\\{id}"),
            state: "ok",
            version: "2022.3.22f1".into(),
            kind,
            packages: vec![],
            source: "alcom",
            hidden,
            running: "closed",
            editor_available: true,
            avatars: avatars
                .iter()
                .map(|avatar| ProjectAvatar {
                    id: (*avatar).into(),
                    name: (*avatar).into(),
                })
                .collect(),
            modified: None,
            thumbnail_path: None,
            thumbnail_version: None,
            thumbnail_source: None,
            installed_count: None,
            bridge_installed: false,
            bridge_needs_repair: false,
        }
    }

    #[test]
    fn opening_distinguishes_same_named_folders_and_never_guesses() {
        use ProjectMatch::*;
        let mut a = sample_project("Plum - Main", "avatar", &[], false);
        a.running = "open";
        let mut b = a.clone();
        b.id = "another".to_owned();
        b.path = r"C:\Other\Plum - Main".into();
        let editors = [editor(&a.version)];
        let mut projects = [a.clone(), b.clone()];
        let window = |pid: u32| UnityInstance {
            window: (pid + 1).to_string(),
            pid,
            version: a.version.clone(),
            heading: "Plum - Main - Scene - Windows".into(),
            project: "Plum".into(),
            scene: "Scene".into(),
            editor_path: String::new(),
        };
        let probe = |pid, path: &str| match pid {
            7 if path == b.path => Ready,
            7 => Different,
            8 => Unknown,
            _ => panic!("unexpected process"),
        };
        confirm_running(&mut projects, &[window(7)], probe);
        assert_eq!(projects[0].running, "closed");
        assert!(editor_for_open(&projects[0], &editors).unwrap().is_some());
        assert_eq!(projects[1].running, "open");
        assert!(editor_for_open(&projects[1], &editors).unwrap().is_none());
        for windows in [[window(7), window(8)], [window(8), window(7)]] {
            confirm_running(&mut projects, &windows, probe);
            assert_eq!(projects[0].running, "maybe");
            assert!(editor_for_open(&projects[0], &editors).is_err());
            assert_eq!(projects[1].running, "open");
        }
        let mut different_version = window(9);
        different_version.version = "2022.3.21f1".into();
        let mut different_title = window(10);
        different_title.heading = "Plum - Main2 - Scene".into();
        confirm_running(&mut projects, &[different_version, different_title], probe);
        assert!(projects.iter().all(|p| p.running == "closed"));
    }

    #[test]
    fn scoped_window_must_still_match_the_actual_folder_on_each_check() {
        use ProjectDestination::*;
        let mut project = sample_project("Plum - Main", "avatar", &[], false);
        project.running = "open";
        let mut window = UnityInstance {
            window: "42".into(),
            pid: 27,
            version: project.version.clone(),
            heading: "Plum - Main - Scene - Windows".into(),
            project: "Plum".into(),
            scene: "Scene".into(),
            editor_path: String::new(),
        };
        let id = project.id.clone();
        for (check, expected) in [
            (ProjectMatch::Ready, Ready(0)),
            (ProjectMatch::Different, Different),
            (ProjectMatch::Unknown, Unknown),
            (ProjectMatch::Ready, Ready(0)),
        ] {
            assert_eq!(
                project_destination(&[project.clone()], &[window.clone()], &id, |pid, path| {
                    assert_eq!(pid, 27);
                    assert_eq!(path, project.path);
                    check
                }),
                expected
            );
        }
        let no_probe = |_: u32, _: &str| panic!("no unique candidate");
        let mut other = window.clone();
        other.window = "77".into();
        other.pid = 38;
        assert_eq!(
            project_destination(
                &[project.clone()],
                &[window.clone(), other.clone()],
                &id,
                no_probe
            ),
            Ambiguous
        );
        other.heading = "Other - Scene".into();
        other.pid = window.pid;
        assert_eq!(
            project_destination(&[project.clone()], &[window.clone(), other], &id, no_probe),
            Ambiguous
        );
        let hidden = sample_project("Plum", "avatar", &[], true);
        assert_eq!(
            project_destination(&[project.clone(), hidden], &[window.clone()], &id, no_probe),
            Ambiguous
        );
        window.version = "2022.3.23f1".into();
        assert_eq!(
            project_destination(&[project.clone()], &[window], &id, no_probe),
            Unknown
        );
        project.running = "closed";
        assert_eq!(
            project_destination(&[project.clone()], &[], &id, no_probe),
            Closed
        );
        project.hidden = true;
        assert_eq!(project_destination(&[project], &[], &id, no_probe), Changed);
        assert_eq!(project_destination(&[], &[], &id, no_probe), Changed);
    }

    #[test]
    fn destination_heading_requires_one_exact_version_even_with_hidden_projects() {
        let mut projects = vec![sample_project("Avatar - Main", "avatar", &[], false)];
        let heading = "Avatar - Main - MyScene - Windows";
        let matched = project_for_heading(&projects, heading, "2022.3.22f1").unwrap();
        assert_eq!(matched.name, "Avatar - Main");
        assert!(project_for_heading(&projects, heading, "2022.3.23f1").is_none());
        projects.push(sample_project("Avatar", "avatar", &[], true));
        assert!(project_for_heading(&projects, heading, "2022.3.22f1").is_none());
        projects[1].state = "missing";
        assert!(project_for_heading(&projects, heading, "2022.3.22f1").is_some());
    }

    #[test]
    fn world_products_get_world_projects_without_links() {
        let base = sample_project;
        let list = || {
            vec![
                base("Plum", "avatar", &["plum"], false),
                base("Room", "world", &[], false),
                base("OldRoom", "world", &[], true),
                base("Lime", "avatar", &["lime"], false),
                base("Mixed", "unknown", &[], false),
            ]
        };
        let names =
            |found: Vec<UnityProject>| found.into_iter().map(|p| p.name).collect::<Vec<_>>();
        let plum: HashSet<String> = ["plum".to_string()].into();
        assert_eq!(names(projects_for_product(list(), &plum, false)), ["Plum"]);
        assert_eq!(
            names(projects_for_product(list(), &HashSet::new(), true)),
            ["Room"]
        );
        assert_eq!(
            names(projects_for_product(list(), &plum, true)),
            ["Plum", "Room"]
        );
        assert!(projects_for_product(list(), &HashSet::new(), false).is_empty());
    }

    #[test]
    fn project_names_with_dashes_match_the_whole_window_heading() {
        let projects = |names: &[&str]| -> Vec<(String, String)> {
            names
                .iter()
                .map(|name| (name.to_string(), "2022.3.22f1".to_string()))
                .collect()
        };
        let window = |heading: &str| vec![(heading.to_string(), "2022.3.22f1".to_string())];
        // 「Avatar - Main」を開いている。名前を「 - 」で区切ると「Avatar」になってしまう。
        let open = window("Avatar - Main - SampleScene - Windows, Mac, Linux");
        assert_eq!(
            running_states(&projects(&["Avatar - Main", "Other"]), Some(&open)),
            ["open", "closed"]
        );
        // 「Avatar」と「Avatar - Main」の両方があると、どちらの窓か決められない。
        assert_eq!(
            running_states(&projects(&["Avatar", "Avatar - Main"]), Some(&open)),
            ["maybe", "maybe"]
        );
        // 名前の途中で切れているものは当てない。版が違うものも当てない。
        assert_eq!(
            running_states(
                &projects(&["Avatar - Ma", "Avatar"]),
                Some(&window("Avatar - Main - S - P"))
            ),
            ["closed", "open"]
        );
        let other_version = vec![("Avatar - S - P".to_string(), "2019.4.31f1".to_string())];
        assert_eq!(
            running_states(&projects(&["Avatar"]), Some(&other_version)),
            ["closed"]
        );
        assert_eq!(running_states(&projects(&["Avatar"]), None), ["unknown"]);
    }

    #[test]
    fn new_projects_must_be_project_folders() {
        let root = tempfile::tempdir().unwrap();
        let project = make_project(root.path(), "Plum", "2022.3.22f1", None);
        let os = Os::current();
        assert!(validate_new_project(&project.display().to_string(), os).is_ok());
        assert!(validate_new_project(&root.path().display().to_string(), os).is_err());
        assert!(validate_new_project("relative\\path", os).is_err());
        assert!(validate_new_project("", os).is_err());
        let sneaky = format!(
            "{}{}..{}Plum",
            project.display(),
            std::path::MAIN_SEPARATOR,
            std::path::MAIN_SEPARATOR
        );
        assert!(validate_new_project(&sneaky, os).is_err());
    }

    #[test]
    fn reading_does_not_write_into_the_project() {
        let root = tempfile::tempdir().unwrap();
        let project = make_project(
            root.path(),
            "Plum",
            "2022.3.22f1",
            Some(r#"{"locked":{"com.vrchat.avatars":{"version":"3.10.6"}}}"#),
        );
        // 項目の並びと、ファイルの大きさ・中身・更新日時。フォルダの更新日時は Windows が遅れて
        // 書き換えることがあるので比べない（新しい項目ができれば並びで分かる）。
        let snapshot = |dir: &Path| {
            let mut entries: Vec<(PathBuf, Option<(Vec<u8>, std::time::SystemTime)>)> =
                walkdir::WalkDir::new(dir)
                    .into_iter()
                    .flatten()
                    .map(|entry| {
                        let file = entry.file_type().is_file().then(|| {
                            (
                                std::fs::read(entry.path()).unwrap(),
                                entry.metadata().unwrap().modified().unwrap(),
                            )
                        });
                        (entry.path().to_path_buf(), file)
                    })
                    .collect();
            entries.sort();
            entries
        };
        let before = snapshot(&project);
        let _ = read_project(&project);
        let _ = read_projects(&[project.display().to_string()], READ_TIMEOUT, LIST_TIMEOUT);
        assert_eq!(before, snapshot(&project));
    }

    #[test]
    fn bridge_package_is_detected_from_vpm_folder_or_upm_manifest() {
        let root = tempfile::tempdir().unwrap();
        let plain = make_project(
            root.path(),
            "Plain",
            "2022.3.22f1",
            Some(r#"{"locked":{"com.vrchat.avatars":{"version":"3.10.6"}}}"#),
        );
        assert_eq!(
            read_project(&plain).unwrap().bridge,
            BridgeInstallation::Missing
        );

        let via_vpm = make_project(
            root.path(),
            "ViaVpm",
            "2022.3.22f1",
            Some(
                r#"{"locked":{"com.vrchat.avatars":{"version":"3.10.6"},"app.vrclibman.unity":{"version":"0.9.3"}}}"#,
            ),
        );
        assert_eq!(
            read_project(&via_vpm).unwrap().bridge,
            BridgeInstallation::Present
        );

        let via_folder = make_project(root.path(), "ViaFolder", "2022.3.22f1", None);
        std::fs::create_dir_all(via_folder.join("Packages/app.vrclibman.unity")).unwrap();
        std::fs::write(
            via_folder.join("Packages/app.vrclibman.unity/package.json"),
            r#"{"name":"app.vrclibman.unity","version":"0.9.3"}"#,
        )
        .unwrap();
        assert_eq!(
            read_project(&via_folder).unwrap().bridge,
            BridgeInstallation::Present
        );

        let via_upm = make_project(root.path(), "ViaUpm", "2022.3.22f1", None);
        std::fs::create_dir_all(via_upm.join("Packages")).unwrap();
        std::fs::write(
            via_upm.join("Packages/manifest.json"),
            r#"{"dependencies":{"app.vrclibman.unity":"file:C:/example"}}"#,
        )
        .unwrap();
        assert_eq!(
            read_project(&via_upm).unwrap().bridge,
            BridgeInstallation::Present
        );
        let mac = "file:/Users/kei/Library/Application Support/app.vrclibman.desktop/unity-package/app.vrclibman.unity";
        let win = "file:C:/Users/kei/AppData/Local/app.vrclibman.desktop/unity-package-dev/app.vrclibman.unity";
        assert!(foreign_bridge_reference(mac, Os::Windows));
        assert!(!foreign_bridge_reference(mac, Os::Macos));
        assert!(foreign_bridge_reference(win, Os::Macos));
        assert!(!foreign_bridge_reference(win, Os::Windows));
        let migrated_mac = mac.replace("app.vrclibman.desktop", "app.libmanor.desktop");
        let migrated_win = win.replace("app.vrclibman.desktop", "app.libmanor.desktop");
        assert!(foreign_bridge_reference(&migrated_mac, Os::Windows));
        assert!(foreign_bridge_reference(&migrated_win, Os::Macos));
        assert!(!foreign_bridge_reference(&migrated_mac, Os::Macos));
        assert!(!foreign_bridge_reference(&migrated_win, Os::Windows));
        assert!(!foreign_bridge_reference(
            &migrated_win.replace("app.libmanor.desktop", "app.libmanor.desktop-copy"),
            Os::Macos
        ));
        assert!(!foreign_bridge_reference(
            &mac.replace("/kei/", "/../"),
            Os::Windows
        ));
        let reference = if cfg!(target_os = "macos") { win } else { mac };
        std::fs::write(
            via_upm.join(UPM_MANIFEST),
            format!(r#"{{"dependencies":{{"app.vrclibman.unity":"{reference}"}}}}"#),
        )
        .unwrap();
        assert_eq!(
            read_project(&via_upm).unwrap().bridge,
            BridgeInstallation::ForeignReference
        );
        std::fs::write(
            via_upm.join(VPM_MANIFEST),
            r#"{"locked":{},"dependencies":{"app.vrclibman.unity":{"version":"1.1.0"}}}"#,
        )
        .unwrap();
        assert_eq!(
            read_project(&via_upm).unwrap().bridge,
            BridgeInstallation::Present
        );
    }
}
