//! Read-only alternative to the live Unity collector. The WebView only gets a
//! project-scoped choice key and a relative label, never a file-reading API.
mod animation;
mod assets;
mod collect;
mod graph;
#[cfg(test)]
mod tests;
mod text;

use crate::avatar_portrait::{self, Portrait};
use crate::avatar_set_match::{Observation, ToolObservation};
use crate::progress::ProgressGuard;
use crate::unity_projects::UnityProject;
use assets::Assets;
use graph::{Graph, MAX_SOURCE, is_scene};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Mutex;
use tauri::AppHandle;

// These jobs run on the blocking pool. Switching cards or projects while
// the last scan finishes should not make the newly selected one fail.
static SCAN: Mutex<()> = Mutex::new(());
const SCAN_FAILED: &str = "アバターの確認を開始できません。アプリを再起動してください";
const STALE: &str = "保存内容が変わったか、アバターを確認できません。一覧を読み直してください";

#[derive(Serialize)]
pub(crate) struct Catalog {
    avatars: Vec<Avatar>,
    warnings: Vec<String>,
}
#[cfg(feature = "uno-host")]
impl Catalog {
    pub(crate) fn portrait_id(&self, key: &str) -> Result<String, String> {
        self.avatars
            .iter()
            .find(|a| a.key == key)
            .and_then(|a| a.portrait.as_ref())
            .map(|p| p.portrait_id.clone())
            .ok_or_else(|| STALE.to_string())
    }
}
#[derive(Serialize)]
struct Avatar {
    key: String,
    name: String,
    source: String,
    kind: &'static str,
    active: bool,
    #[serde(flatten)]
    portrait: Option<Portrait>,
}
pub(crate) struct Evidence {
    pub name: String,
    pub source: String,
    pub refs: Vec<Observation>,
    pub tools: Vec<ToolObservation>,
    pub warnings: Vec<String>,
}

fn scan(project: &UnityProject, guard: &ProgressGuard) -> Result<Assets, String> {
    if project.state != "ok" {
        return Err("プロジェクトの場所を確認してください".into());
    }
    guard.update(0, 1, "保存済みのファイルを確認しています（0 / 1）");
    Assets::scan(Path::new(&project.path), |n, total| {
        guard.update(
            n,
            total,
            format!("プロジェクトのファイルを確認しています（{n} / {total}）"),
        );
    })
}

pub(crate) fn list(app: &AppHandle, project: UnityProject) -> Result<Catalog, String> {
    let _lock = SCAN.lock().map_err(|_| SCAN_FAILED)?;
    let guard = ProgressGuard::new(app.clone(), "saved-avatar-list");
    let assets = scan(&project, &guard)?;
    let mut catalog = discover(&assets, &project.id, |i, total| {
        guard.update(
            i,
            total,
            format!("シーン・Prefab からアバターを探しています（{i} / {total}）"),
        );
    });
    if avatar_portrait::populate(
        app,
        &project.id,
        catalog
            .avatars
            .iter_mut()
            .filter_map(|a| a.portrait.as_mut()),
    )
    .is_err()
    {
        catalog.warnings.push(
            "一部のアバター画像を読み込めませんでした。商品の確認は引き続き行えます。".into(),
        );
    }
    guard.done_with(
        catalog.avatars.len() as u32,
        format!(
            "保存済みのアバターが {} 件見つかりました",
            catalog.avatars.len()
        ),
    );
    Ok(catalog)
}
pub(crate) fn evidence(
    app: &AppHandle,
    project: &UnityProject,
    key: &str,
) -> Result<Evidence, String> {
    let _lock = SCAN.lock().map_err(|_| SCAN_FAILED)?;
    let guard = ProgressGuard::new(app.clone(), "saved-avatar-collect");
    let assets = scan(project, &guard)?;
    guard.update(0, 1, "選んだアバターの構成を確認しています（0 / 1）");
    let data = read_selected(&assets, &project.id, key, |n, total| {
        guard.update(
            n,
            total,
            format!("着せ替えと商品の参照を確認しています（{n} / {total}）"),
        );
    })?;
    guard.done_with(1, "アバターの構成を確認しました");
    Ok(data)
}
pub(crate) fn inspect(
    app: &AppHandle,
    project: UnityProject,
    key: &str,
) -> Result<crate::avatar_set::Draft, String> {
    let evidence = evidence(app, &project, key)?;
    crate::avatar_set::inspect_saved(app, (project.id, project.name), evidence)
}
pub(crate) fn prepare(app: &AppHandle, project: UnityProject, key: &str) -> Result<String, String> {
    let evidence = evidence(app, &project, key)?;
    crate::avatar_set::receive_saved(app, (project.id, project.name), evidence, key)
}

// The first digest lets us find the enumerated source without opening every
// scene again. The second covers the expanded tree and exact instance.
fn prefix(project: &str, source: &str) -> String {
    format!(
        "{:x}",
        Sha256::new()
            .chain_update(project)
            .chain_update([0])
            .chain_update(source)
            .finalize()
    )
}

fn choices(g: &Graph, project: &str, source: &str) -> Vec<(usize, Avatar)> {
    let mut roots = vec![];
    let mut seen = std::collections::HashSet::new();
    let start = prefix(project, source);
    for component in &g.records {
        let Some(go) = component.owner else {
            continue;
        };
        let node = &g.records[go];
        if component.removed
            || node.class != 1
            || !(component.descriptor || (component.humanoid && node.parent.is_none()))
            || !seen.insert(go)
        {
            continue;
        }
        let mut active = true;
        let mut p = Some(go);
        for _ in 0..256 {
            let Some(id) = p else {
                break;
            };
            let row = &g.records[id];
            if row.removed {
                break;
            }
            active &= !row.off;
            p = row.parent;
        }
        if p.is_some() {
            continue;
        }
        let mut name: String = node
            .name
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(100)
            .collect();
        if name.is_empty() {
            name = "アバター".into();
        }
        let key = format!(
            "{start}{:x}",
            g.digest
                .clone()
                .chain_update((go as u64).to_le_bytes())
                .finalize()
        );
        roots.push((
            go,
            Avatar {
                key,
                name,
                source: source.into(),
                kind: if is_scene(source) { "scene" } else { "prefab" },
                active,
                portrait: Portrait::new(project, source, node.local_id),
            },
        ));
        if roots.len() >= 1024 {
            break;
        }
    }
    // Siblings with the same name remain separate choices.
    let mut ids = std::collections::HashSet::new();
    let mut collisions = std::collections::HashSet::new();
    for (_, a) in &roots {
        if let Some(p) = &a.portrait
            && !ids.insert(p.portrait_id.clone())
        {
            collisions.insert(p.portrait_id.clone());
        }
    }
    let mut names = std::collections::HashMap::new();
    for (_, avatar) in &mut roots {
        if avatar
            .portrait
            .as_ref()
            .is_some_and(|p| collisions.contains(&p.portrait_id))
        {
            avatar.portrait = None;
        }
        let n = names.entry(avatar.name.clone()).or_insert(0);
        *n += 1;
        if *n > 1 {
            avatar.name = format!("{} ({n})", avatar.name.chars().take(90).collect::<String>());
        }
    }
    roots
}
fn discover(assets: &Assets, project: &str, mut progress: impl FnMut(u32, u32)) -> Catalog {
    let mut sources = assets.sources();
    sources.sort_by_key(|s| !is_scene(s));
    let mut result = Catalog {
        avatars: vec![],
        warnings: assets.warnings(),
    };
    let mut skipped = 0;
    let mut budget = 1024usize * 1024 * 1024;
    let deadline = std::time::Instant::now() + crate::unity_index::PROJECT_TIMEOUT;
    let total = sources.len() as u32;
    for (i, path) in sources.iter().enumerate() {
        if i % 16 == 0 || i + 1 == sources.len() {
            progress(i as u32 + 1, total);
        }
        if budget == 0 || result.avatars.len() >= 4096 || std::time::Instant::now() >= deadline {
            result
                .warnings
                .push("読み取り上限に達したため、一覧の一部だけを表示しています。".into());
            break;
        }
        let Ok(body) = assets.read(path, MAX_SOURCE.min(budget)) else {
            skipped += 1;
            continue;
        };
        budget -= body.len();
        if !is_scene(path)
            && !body.contains("baseAnimationLayers:")
            && !body.contains("m_Avatar:")
            && !body.contains("m_SourcePrefab:")
        {
            if !body.contains("--- !u!") {
                skipped += 1;
            }
            continue;
        }
        match Graph::load(assets, path, &body) {
            Ok(g) => {
                if g.incomplete {
                    skipped += 1;
                }
                result
                    .avatars
                    .extend(choices(&g, project, path).into_iter().map(|(_, a)| a));
            }
            Err(_) => skipped += 1,
        }
    }
    if skipped > 0 {
        result.warnings.push(format!("{skipped} 件のシーン・Prefab を完全には読み取れませんでした。バイナリ形式や参照先のないファイルは一部省略します。"));
    }
    result
}
fn read_selected(
    assets: &Assets,
    project: &str,
    key: &str,
    progress: impl FnMut(u32, u32),
) -> Result<Evidence, String> {
    if key.len() != 128 || !key.bytes().all(|v| v.is_ascii_hexdigit()) {
        return Err(STALE.into());
    }
    let path = assets
        .sources()
        .into_iter()
        .find(|s| key.starts_with(&prefix(project, s)))
        .ok_or(STALE)?;
    let body = assets.read(&path, MAX_SOURCE)?;
    let graph = Graph::load(assets, &path, &body)?;
    let (root, avatar) = choices(&graph, project, &path)
        .into_iter()
        .find(|(_, a)| a.key == key)
        .ok_or(STALE)?;
    collect::collect(assets, &graph, root, avatar, progress)
}
