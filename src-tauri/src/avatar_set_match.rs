//! Unity で選んだ個体に残っている参照を、所持商品の GUID 索引と照らし合わせる。
//! どのプロジェクトに導入済みか、名前が似ているかは商品の根拠にしない。

use crate::unity_index::{Guid, is_builtin_guid, parse_guid};
use crate::{db, library_files, unity_index_jobs as jobs};
use rusqlite::{Connection, params_from_iter};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime};
use tauri::Manager;

mod copies;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Observation {
    pub guid: String,
    pub part: u32,
    pub kind: String,
    pub state: String,
    // 旧拡張や、ディスク上に実体のない参照では 0。
    #[serde(default)]
    pub asset_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ToolObservation {
    pub kind: String,
    pub target: bool,
    pub output: bool,
    pub guid: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Matches {
    pub avatar_id: Option<String>,
    pub items: Vec<Candidate>,
    pub tools: Vec<Tool>,
    pub warnings: Vec<String>,
    pub unmatched: usize,
    pub unmatched_by_kind: BTreeMap<&'static str, usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    pub booth_id: String,
    pub title: String,
    pub files: Vec<String>,
    pub file_hint: Option<&'static str>,
    pub selected: bool,
    pub body: bool,
    pub reason: String,
    pub evidence: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Tool {
    pub kind: String,
    pub name: String,
    pub relation: String,
    pub booth_id: Option<String>,
}

fn guid(text: &str) -> Option<Guid> {
    parse_guid(text.as_bytes()).filter(|key| !is_builtin_guid(key))
}

pub(crate) fn resolve(
    app: &tauri::AppHandle,
    refs: &[Observation],
    tools: &[ToolObservation],
) -> Result<Matches, String> {
    let index = jobs::read(app, |conn| read_index(conn, refs, tools))?;
    let library = {
        let state = app.state::<crate::AppState>();
        let conn = state.db.lock().map_err(|_| "ライブラリを開けません")?;
        read_library(&conn, &index)?
    };
    // 大きなライブラリのパス集計やリモートへのアクセスは必ず DB ロック外。
    match_observations(index, library, refs, tools)
}

struct Hit {
    guid: Guid,
    booth_id: String,
    path: PathBuf,
    stamp: (i64, i64),
    complete: bool,
    script: bool,
    asset_bytes: u64,
}

#[derive(Default)]
struct Index {
    hits: Vec<Hit>,
    common: HashSet<Guid>,
    empty: bool,
    incomplete: bool,
}

const INDEX_ERROR: &str =
    "Unity の商品インデックスを読めません。プロジェクトを再スキャンしてください";
const TOO_MANY: &str = "同じ素材を含む商品が多すぎます。対象のアバターを確認してください";

// package_guids の先頭キーで検索。package_refs は他の商品の参照なので使わない。
// 索引が並行して更新されても、すべてのチャンクが同じ時点の所有関係を見る。
fn read_index(
    conn: &Connection,
    refs: &[Observation],
    tools: &[ToolObservation],
) -> Result<Index, String> {
    let keys: BTreeSet<_> = refs
        .iter()
        .filter_map(|r| guid(&r.guid))
        .chain(tools.iter().filter_map(|r| guid(&r.guid)))
        .collect();
    let tx = conn.unchecked_transaction().map_err(|_| INDEX_ERROR)?;
    let mut result = tx.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM packages WHERE failed=0 AND loose=0 AND file_count>0),
                EXISTS (SELECT 1 FROM packages WHERE failed OR NOT complete)",
        [], |row| Ok(Index { empty: row.get(0)?, incomplete: row.get(1)?, ..Default::default() })
    ).map_err(|_| INDEX_ERROR)?;
    for chunk in keys.into_iter().collect::<Vec<_>>().chunks(400) {
        let params = vec!["?"; chunk.len()].join(",");
        let mut query = tx
            .prepare_cached(&format!(
            "SELECT g.guid, p.booth_id, p.source_path, p.size, p.modified, p.complete AND NOT p.failed, g.ext,
                    EXISTS (SELECT 1 FROM guid_owners v WHERE v.guid = g.guid), g.asset_size
             FROM package_guids g JOIN packages p ON p.id = g.package_id
             WHERE g.guid IN ({params}) AND g.asset_size IS NOT NULL
               AND p.booth_id IS NOT NULL AND p.loose=0 AND p.file_count>0"
            ))
            .map_err(|_| INDEX_ERROR)?;
        let mut rows = query
            .query(params_from_iter(chunk.iter().map(|g| g.as_slice())))
            .map_err(|_| INDEX_ERROR)?;
        while let Some(row) = rows.next().map_err(|_| INDEX_ERROR)? {
            let g: Guid = row.get(0).map_err(|_| INDEX_ERROR)?;
            let ext: String = row.get(6).map_err(|_| INDEX_ERROR)?;
            // SDK や共通シェーダーを同梱するだけの商品を選択しない。
            if row.get::<_, bool>(7).map_err(|_| INDEX_ERROR)?
                || matches!(
                    ext.as_str(),
                    "shader" | "cginc" | "hlsl" | "compute" | "asmdef"
                )
            {
                result.common.insert(g);
                continue;
            }
            if result.hits.len() >= 65_536 {
                return Err(TOO_MANY.into());
            }
            result.hits.push(Hit {
                guid: g,
                booth_id: row.get(1).map_err(|_| INDEX_ERROR)?,
                path: PathBuf::from(row.get::<_, String>(2).map_err(|_| INDEX_ERROR)?),
                stamp: (
                    row.get(3).map_err(|_| INDEX_ERROR)?,
                    row.get(4).map_err(|_| INDEX_ERROR)?,
                ),
                complete: row.get(5).map_err(|_| INDEX_ERROR)?,
                script: matches!(ext.as_str(), "cs" | "dll"),
                asset_bytes: row
                    .get::<_, i64>(8)
                    .map_err(|_| INDEX_ERROR)?
                    .try_into()
                    .unwrap_or_default(),
            });
        }
    }
    Ok(result)
}

#[derive(Default)]
struct Product {
    title: String,
    body: bool,
    avatar_id: Option<String>,
    duplicate_names: HashSet<String>,
    download_names: HashSet<String>,
    sources: HashMap<String, copies::Source>,
}

struct Library {
    candidates: jobs::Candidates,
    products: HashMap<String, Product>,
    roots: [String; 2],
}

fn name_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_lowercase()
    } else {
        name.to_owned()
    }
}

fn read_library(conn: &Connection, index: &Index) -> Result<Library, String> {
    let settings = db::settings(conn)?;
    let candidates = jobs::candidates(conn)?;
    let mut products = HashMap::new();
    let ids: HashSet<_> = index.hits.iter().map(|hit| hit.booth_id.as_str()).collect();
    let read = |_: rusqlite::Error| "商品の情報を読めません";
    let mut details = conn
        .prepare(
            "SELECT p.title, p.category,
            (SELECT CASE WHEN COUNT(*)=1 THEN MIN(a.id) END
             FROM product_avatars l JOIN avatars a ON a.id=l.avatar_id
             WHERE l.product_id=p.booth_id AND a.owned=1)
         FROM products p WHERE p.booth_id=?1
           AND NOT EXISTS (SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id)",
        )
        .map_err(read)?;
    let mut variations = conn
        .prepare(
            "SELECT filename, downloadable_id IS NOT NULL FROM product_files WHERE booth_id=?1",
        )
        .map_err(read)?;
    for id in ids {
        let mut rows = details.query([id]).map_err(read)?;
        let Some(row) = rows.next().map_err(read)? else {
            continue;
        };
        let mut product = Product {
            title: row.get(0).map_err(read)?,
            body: row.get::<_, Option<String>>(1).map_err(read)?.as_deref() == Some("avatar"),
            avatar_id: row.get(2).map_err(read)?,
            ..Default::default()
        };
        let mut names = HashSet::new();
        let mut files = variations.query([id]).map_err(read)?;
        while let Some(row) = files.next().map_err(read)? {
            let filename = name_key(&row.get::<_, String>(0).map_err(read)?);
            if row.get::<_, bool>(1).map_err(read)? {
                product.download_names.insert(filename.clone());
            }
            if !names.insert(filename.clone()) {
                product.duplicate_names.insert(filename);
            }
        }
        products.insert(id.to_owned(), product);
    }
    Ok(Library {
        candidates,
        products,
        roots: [settings.library_folder, settings.remote_library_folder],
    })
}

// 一致した登録済みファイルだけを確認する。切断中の共有は 1 ファイルごとに待たず、
// ルートごとに時間を制限する。再生成可能な索引のパスだけではファイルに触れない。
fn stamps(root: String, paths: HashSet<PathBuf>) -> HashMap<PathBuf, (i64, i64)> {
    if paths.is_empty() || !Path::new(&root).is_absolute() {
        return HashMap::new();
    }
    let timeout = library_files::PROBE_TIMEOUT;
    library_files::wait_for(timeout, move || {
        let deadline = Instant::now() + timeout;
        let mut found = HashMap::new();
        let Ok(base) = std::fs::canonicalize(&root) else {
            return found;
        };
        for path in paths {
            if Instant::now() >= deadline {
                break;
            }
            if path
                .components()
                .any(|c| c == std::path::Component::ParentDir)
            {
                continue;
            }
            let Ok(full) = std::fs::canonicalize(&path) else {
                continue;
            };
            if !full.starts_with(&base) || full == base {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&full) else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            if let Some(time) = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            {
                found.insert(path, (meta.len() as i64, time.as_secs() as i64));
            }
        }
        found
    })
    .unwrap_or_default()
}

#[derive(Default)]
struct Owners {
    // 配布ファイルの名前だけを残す。書庫の内側のファイル名では再入手できない。
    files: BTreeMap<String, BTreeSet<String>>,
    sizes: BTreeMap<u64, BTreeSet<String>>,
    uncertain: bool,
    script: bool,
}

impl Owners {
    fn unique(&self) -> Option<&str> {
        if self.uncertain || self.files.len() != 1 {
            return None;
        }
        self.files.keys().next().map(String::as_str)
    }
}

fn fresh_owners(index: &Index, library: &mut Library) -> HashMap<Guid, Owners> {
    // 先に DB から許可されるローカルとリモートの全候補を集める。ここでは
    // 存在を決めず、参照先に一致したものだけをまとめてファイルシステムと照合。
    let registered = jobs::pick_sources(&library.candidates, |_| jobs::Presence::Unknown).keep;
    let mut paths = HashMap::new();
    let mut names = HashSet::new();
    for source in registered {
        let Some(product) = library.products.get_mut(&source.booth_id) else {
            continue;
        };
        let Some(name) = source.path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let key = name_key(name);
        if jobs::inside(&source.path.to_string_lossy(), &library.roots[0])
            && !names.insert((source.booth_id.clone(), key.clone()))
        {
            product.duplicate_names.insert(key);
        }
        paths.insert(source.path, source.booth_id);
    }
    let mut groups = [HashSet::new(), HashSet::new()];
    for hit in &index.hits {
        if paths.get(&hit.path) != Some(&hit.booth_id) {
            continue;
        }
        let local = jobs::inside(&hit.path.to_string_lossy(), &library.roots[0]);
        groups[usize::from(!local)].insert(hit.path.clone());
    }
    let mut current = HashMap::new();
    for (root, group) in library.roots.iter().zip(groups) {
        current.extend(stamps(root.trim().to_owned(), group));
    }
    let mut lookup = HashMap::<Guid, Owners>::new();
    for hit in &index.hits {
        let Some(product) = library.products.get_mut(&hit.booth_id) else {
            continue;
        };
        if index.common.contains(&hit.guid) {
            continue;
        }
        let owners = lookup.entry(hit.guid).or_default();
        if !hit.complete
            || paths.get(&hit.path) != Some(&hit.booth_id)
            || current.get(&hit.path) != Some(&hit.stamp)
        {
            // 別の版だけが完全でも、同じ GUID の古い行を無視して一意とはしない。
            owners.uncertain = true;
            continue;
        }
        let Some(name) = hit.path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let source = product.sources.entry(name.to_owned()).or_insert_with(|| {
            let local = jobs::inside(&hit.path.to_string_lossy(), &library.roots[0]);
            copies::Source {
                path: hit.path.clone(),
                root: PathBuf::from(library.roots[usize::from(!local)].trim()),
                stamp: hit.stamp,
            }
        });
        if source.path != hit.path {
            product.duplicate_names.insert(name_key(name));
        }
        owners
            .sizes
            .entry(hit.asset_bytes)
            .or_default()
            .insert(name.to_owned());
        owners.script |= hit.script;
        owners
            .files
            .entry(hit.booth_id.clone())
            .or_default()
            .insert(name.to_owned());
    }
    lookup
}

fn resolve_tools(observations: &[ToolObservation], lookup: &HashMap<Guid, Owners>) -> Vec<Tool> {
    // 「別の子にも同じ出力がある」と「この子に設定がある」を足して
    // 「設定と出力あり」にしない。必ず 1 つの設定に由来する組み合わせを使う。
    let face: Vec<_> = observations
        .iter()
        .filter(|t| t.kind == "faceEmo" && (t.target || t.output))
        .collect();
    let Some(best) = face.iter().max_by_key(|t| (t.target, t.output)) else {
        return vec![];
    };
    let relation = if best.target && best.output {
        "both"
    } else if best.target {
        "target"
    } else {
        "output"
    };
    let ids: BTreeSet<_> = face
        .iter()
        .map(|t| {
            let owners = lookup.get(&guid(&t.guid)?)?;
            if owners.script { owners.unique() } else { None }
        })
        .collect();
    let booth_id = if ids.len() == 1 {
        ids.into_iter().next().flatten().map(str::to_owned)
    } else {
        None
    };
    vec![Tool {
        kind: "faceEmo".into(),
        name: "FaceEmo".into(),
        relation: relation.into(),
        booth_id,
    }]
}

fn visible(obs: &Observation) -> bool {
    matches!(obs.state.as_str(), "active" | "toggle")
}

fn label(kind: &str) -> &'static str {
    match kind {
        "root" => "本体の Prefab",
        "prefab" => "Prefab",
        "mesh" => "メッシュ",
        "material" => "マテリアル",
        "texture" => "テクスチャ",
        "controller" => "コントローラー",
        "clip" => "アニメーション",
        _ => "参照",
    }
}

#[derive(Default)]
struct Evidence {
    // 同じ商品に複数の糸口があれば、全てを含む配布ファイルだけを候補に残す。
    files: Option<BTreeSet<String>>,
    by_size: Option<BTreeSet<String>>,
    detail: BTreeSet<String>,
    reason: (u8, String),
    body: bool,
    target_rank: u8,
    selected: bool,
}

impl Evidence {
    fn add(&mut self, obs: &Observation, owner: &Owners, product: &Product) {
        let kind = obs.kind.as_str();
        let item = label(kind);
        let shared = owner.files.len() > 1;
        let body = kind == "root" || product.body;
        self.body |= body;
        let state = match obs.state.as_str() {
            "active" => "有効",
            "toggle" => "着せ替えでオン",
            "hidden" => "非表示",
            _ => "切り替え条件が不明",
        };
        self.detail.insert(format!("{item}・{state}"));
        let (rank, reason) = if owner.uncertain {
            (
                2,
                "同じ素材のインデックスに古いか未確認の項目があります".into(),
            )
        } else if shared {
            (3, format!("同じ{item}を複数の商品に同梱"))
        } else if !visible(obs) {
            (1, format!("{state}のため未選択"))
        } else {
            if product.body && obs.state == "active" {
                self.target_rank = self.target_rank.max(match kind {
                    "root" => 3,
                    "mesh" => 2,
                    "prefab" => 1,
                    _ => 0,
                });
            }
            self.selected = true;
            let priority = match kind {
                "root" => 9,
                "prefab" => 8,
                "mesh" => 7,
                "texture" => 6,
                _ => 5,
            };
            if obs.state == "toggle" {
                (priority, format!("着せ替えでオン・{item}が一致"))
            } else {
                (priority, format!("{item}が一致"))
            }
        };
        if (rank, &reason) > (self.reason.0, &self.reason.1) {
            self.reason = (rank, reason);
        }
    }

    fn narrow_files(&mut self, owner: &Owners, id: &str, bytes: u64) {
        if owner.uncertain {
            self.files = Some(BTreeSet::new());
        } else {
            let names = &owner.files[id];
            match &mut self.files {
                Some(files) => files.retain(|name| names.contains(name)),
                None => self.files = Some(names.clone()),
            }
            // 商品が確定した GUID だけで版を絞る。改変された可能性のある
            // サイズや、互いに矛盾する手掛かりから版を決めない。
            if bytes > 0 && owner.sizes.len() > 1 && !owner.sizes.contains_key(&0) {
                let matching = owner.sizes.get(&bytes);
                let remaining = self.by_size.get_or_insert_with(|| names.clone());
                remaining.retain(|name| matching.is_some_and(|set| set.contains(name)));
            }
        }
    }

    fn refine(&mut self) -> bool {
        let (Some(files), Some(by_size)) = (&mut self.files, &self.by_size) else {
            return false;
        };
        if files.len() <= 1 {
            return false;
        }
        let before = files.len();
        files.retain(|name| by_size.contains(name));
        files.len() < before
    }
}

fn match_observations(
    index: Index,
    mut library: Library,
    refs: &[Observation],
    tools: &[ToolObservation],
) -> Result<Matches, String> {
    let lookup = fresh_owners(&index, &mut library);
    let tools = resolve_tools(tools, &lookup);
    // 同じ GUID が複数の用途で現れても 1 回。モデルや素材を優先し、
    // アニメーションの本数を未検出の商品数のように見せない。
    let kinds = [
        "prefab",
        "mesh",
        "material",
        "texture",
        "controller",
        "clip",
    ];
    let mut unmatched = HashMap::<Guid, usize>::new();
    let mut direct = HashMap::<u32, HashSet<&str>>::new();
    let mut matched = Vec::new();
    let mut combinations = 0;
    for obs in refs {
        let Some(key) = guid(&obs.guid) else { continue };
        if obs.kind == "tool" || index.common.contains(&key) {
            continue;
        }
        let Some(owners) = lookup.get(&key).filter(|o| !o.files.is_empty()) else {
            let kind = kinds.iter().position(|&k| k == obs.kind).unwrap_or(0);
            unmatched
                .entry(key)
                .and_modify(|k| *k = (*k).min(kind))
                .or_insert(kind);
            continue;
        };
        if owners.script {
            continue;
        }
        combinations += owners.files.len();
        if combinations > 131_072 {
            return Err(TOO_MANY.into());
        }
        if visible(obs)
            && matches!(obs.kind.as_str(), "prefab" | "mesh" | "root")
            && let Some(id) = owners.unique()
        {
            direct.entry(obs.part).or_default().insert(id);
        }
        matched.push((obs, owners, key));
    }
    let mut evidence = BTreeMap::<&str, Evidence>::new();
    let mut applied = HashSet::new();
    for (obs, owners, key) in matched {
        // 共有素材の同梱先が同じ部品の Prefab・メッシュでも特定できれば、
        // 共有だけで一致する他商品を重ねて提案しない。
        let anchor = direct.get(&obs.part).and_then(|ids| {
            let mut supported = owners.files.keys().filter(|id| ids.contains(id.as_str()));
            let first = supported.next()?;
            supported.next().is_none().then_some(first)
        });
        for id in owners.files.keys() {
            if anchor.is_some_and(|a| a != id)
                || tools.iter().any(|t| t.booth_id.as_ref() == Some(id))
            {
                continue;
            }
            let item = evidence.entry(id).or_default();
            item.add(obs, owners, &library.products[id]);
            // 同じ GUID を何度使っても版の絞り込みは 1 回。非表示のまま
            // 保管した別の服を根拠に、同梱の髪の使用ファイルを決めない。
            if visible(obs) && owners.files.len() == 1 && applied.insert(key) {
                item.narrow_files(owners, id, obs.asset_bytes);
            }
        }
    }
    let target_rank = evidence.values().map(|e| e.target_rank).max().unwrap_or(0);
    let targets: BTreeSet<_> = evidence
        .iter()
        .filter(|(_, e)| e.target_rank == target_rank && target_rank > 0)
        .map(|(id, _)| library.products[*id].avatar_id.clone())
        .collect();
    let avatar_id = if targets.len() == 1 {
        targets.into_iter().next().flatten()
    } else {
        None
    };
    let mut inferred = HashSet::new();
    for (&id, e) in &mut evidence {
        if e.refine() {
            inferred.insert(id);
        }
    }
    let copies = copies::verified(&evidence, &library.products);
    let mut items = Vec::new();
    for (id, e) in evidence {
        let product = &library.products[id];
        let names = e.files.unwrap_or_default();
        let name = if names.len() == 1 {
            names.first()
        } else {
            copies.get(id)
        };
        let name = name.filter(|n| !product.duplicate_names.contains(&name_key(n)));
        let file_hint = match name {
            None if names.len() > 1 => Some("複数の配布ファイルが一致したため指定なし"),
            None if e.selected => Some("使用したバージョンを特定できないため指定なし"),
            Some(_) if inferred.contains(id) => Some("素材の識別子とサイズからバージョンを推定"),
            Some(_) if copies.contains_key(id) => Some("同じ内容のコピーをまとめました"),
            _ => None,
        };
        items.push(Candidate {
            booth_id: id.to_owned(),
            title: product.title.clone(),
            files: name.cloned().into_iter().collect(),
            file_hint,
            selected: !e.body && e.selected,
            body: e.body,
            reason: e.reason.1,
            evidence: e.detail.into_iter().collect(),
        });
    }
    items.sort_by(|a, b| {
        b.selected
            .cmp(&a.selected)
            .then_with(|| a.title.cmp(&b.title))
    });
    let mut warnings = vec![];
    if index.empty {
        warnings
            .push("商品のインデックスがありません。プロジェクトを再スキャンしてください。".into());
    } else if index.incomplete || lookup.values().any(|o| o.uncertain) {
        warnings.push(
            "古いファイルや読み取れなかった項目があります。確認できた範囲で照合しました。".into(),
        );
    }
    if avatar_id.is_none() {
        warnings.push("本体を特定できませんでした。対象アバターか汎用を選んでください。".into());
    }
    let mut unmatched_by_kind = BTreeMap::new();
    for &kind in unmatched.values() {
        *unmatched_by_kind.entry(kinds[kind]).or_insert(0) += 1;
    }
    Ok(Matches {
        avatar_id,
        items,
        tools,
        warnings,
        unmatched: unmatched.len(),
        unmatched_by_kind,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unity_index_store;
    use rusqlite::params;

    // Use the real index schema and file stamps. The library and index are independent.
    struct Fixture {
        library: Connection,
        index: Connection,
        dir: tempfile::TempDir,
    }

    fn key(n: u32) -> Guid {
        let mut key = [0x12; 16];
        key[..4].copy_from_slice(&n.to_be_bytes());
        key
    }
    fn obs(n: u32, kind: &str, state: &str) -> Observation {
        Observation {
            guid: crate::unity_index::guid_text(&key(n)),
            part: n,
            asset_bytes: 0,
            kind: kind.into(),
            state: state.into(),
        }
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let library = db::open_memory().unwrap();
            db::set_setting(&library, "library_folder", dir.path().to_str().unwrap()).unwrap();
            Self {
                library,
                index: unity_index_store::open_memory(),
                dir,
            }
        }

        fn file(&self, id: &str, name: &str, guids: &[(u32, &str)]) -> i64 {
            let path = self.dir.path().join(name);
            std::fs::write(&path, b"data").unwrap();
            let modified = path
                .metadata()
                .unwrap()
                .modified()
                .unwrap()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_secs() as i64;
            let path = path.to_str().unwrap();
            self.library
                .execute(
                    "INSERT OR IGNORE INTO products (booth_id, title, imported_at, updated_at)
                 VALUES (?1, ?1, 't', 't')",
                    [id],
                )
                .unwrap();
            self.library
                .execute(
                    "INSERT INTO product_files (booth_id, filename, local_path) VALUES (?1,?2,?3)",
                    params![id, name, path],
                )
                .unwrap();
            self.index.execute(
                "INSERT INTO packages (source_path, entry, size, modified, booth_id, file_count, complete)
                 VALUES (?1, 'inner.unitypackage', 4, ?2, ?3, ?4, 1)",
                params![path, modified, id, guids.len() as i64]
            ).unwrap();
            let package = self.index.last_insert_rowid();
            for &(n, ext) in guids {
                self.index.execute(
                    "INSERT INTO package_guids(guid, package_id, asset_size, ext) VALUES (?1, ?2, 10, ?3)",
                    params![key(n).as_slice(),package,ext]
                ).unwrap();
            }
            package
        }

        fn body(&self, id: &str, avatar: &str) {
            self.library
                .execute(
                    "UPDATE products SET category='avatar' WHERE booth_id=?1",
                    [id],
                )
                .unwrap();
            self.library
                .execute(
                    "INSERT INTO avatars(id,display_name,owned) VALUES(?1,?1,1)",
                    [avatar],
                )
                .unwrap();
            self.library
                .execute(
                    "INSERT INTO product_avatars(product_id,avatar_id,source) VALUES(?1,?2,'test')",
                    [id, avatar],
                )
                .unwrap();
        }

        fn check(&self, refs: &[Observation], tools: &[ToolObservation]) -> Matches {
            let index = read_index(&self.index, refs, tools).unwrap();
            let library = read_library(&self.library, &index).unwrap();
            match_observations(index, library, refs, tools).unwrap()
        }
    }

    fn item<'a>(m: &'a Matches, id: &str) -> &'a Candidate {
        m.items.iter().find(|c| c.booth_id == id).unwrap()
    }

    #[test]
    fn only_selected_avatar_refs_and_visible_or_switchable_assets_are_recommended() {
        let f = Fixture::new();
        f.file("1", "base.zip", &[(1, "prefab"), (2, "fbx")]);
        f.body("1", "sample");
        f.file("2", "shirt.zip", &[(3, "fbx")]);
        f.file("3", "bag.zip", &[(4, "prefab")]);
        f.file("4", "coat.zip", &[(5, "prefab")]);
        f.file("5", "hair.zip", &[(6, "fbx")]);
        f.file("6", "eyes.zip", &[(7, "png")]);
        f.file("7", "winter.zip", &[(8, "fbx")]);
        let m = f.check(
            &[
                obs(1, "root", "active"),
                obs(2, "mesh", "active"),
                obs(3, "mesh", "active"),
                obs(4, "prefab", "toggle"),
                obs(5, "prefab", "hidden"),
                obs(6, "mesh", "uncertain"),
                obs(7, "texture", "hidden"),
                obs(7, "texture", "active"),
                obs(9, "material", "active"),
                obs(9, "material", "hidden"),
            ],
            &[],
        );
        assert_eq!(m.items.len(), 6);
        assert_eq!(m.unmatched, 1);
        assert_eq!(m.avatar_id.as_deref(), Some("sample"));
        assert!(item(&m, "1").body && !item(&m, "1").selected);
        assert!(item(&m, "2").selected && item(&m, "3").selected && item(&m, "6").selected);
        assert!(!item(&m, "4").selected && !item(&m, "5").selected);
        assert_eq!(item(&m, "6").evidence.len(), 2);
        assert_eq!(item(&m, "3").files, ["bag.zip"]);
        assert!(item(&m, "3").reason.contains("着せ替え"));
        assert_eq!(
            f.check(&[obs(2, "mesh", "active")], &[])
                .avatar_id
                .as_deref(),
            Some("sample")
        );
        let serialized = serde_json::to_string(&m).unwrap();
        assert!(!serialized.contains("inner.unitypackage"));
        assert!(!serialized.contains(&crate::unity_index::guid_text(&key(1))));
        assert!(!serialized.contains(f.dir.path().file_name().unwrap().to_str().unwrap()));
    }

    #[test]
    fn shared_guid_uses_direct_clue_only_for_the_same_part_and_variants_do_not_duplicate() {
        let f = Fixture::new();
        f.file("1", "blue.zip", &[(1, "fbx"), (2, "mat"), (3, "prefab")]);
        f.file("1", "orange.zip", &[(1, "fbx"), (2, "mat")]);
        f.file("2", "other.7z", &[(2, "mat")]);
        let mesh = obs(1, "mesh", "active");
        let material = obs(2, "material", "active");
        let m = f.check(std::slice::from_ref(&material), &[]);
        assert_eq!(m.items.len(), 2);
        assert!(m.items.iter().all(|c| !c.selected && c.files.is_empty()));
        let m = f.check(&[mesh.clone(), material.clone()], &[]);
        assert!(item(&m, "1").selected && item(&m, "1").files.is_empty());
        assert!(!item(&m, "2").selected);
        let hidden = obs(3, "prefab", "hidden");
        let m = f.check(&[hidden, mesh.clone()], &[]);
        assert!(m.items[0].selected && m.items[0].files.is_empty());
        let m = f.check(
            &[
                mesh,
                Observation {
                    part: 1,
                    ..material
                },
                obs(3, "prefab", "active"),
            ],
            &[],
        );
        assert_eq!(m.items.len(), 1);
        assert_eq!(m.items[0].files, ["blue.zip"]);
        f.library.execute("INSERT INTO product_files(booth_id,variation,filename) VALUES ('1','other','blue.zip')", []).unwrap();
        assert!(
            f.check(&[obs(3, "prefab", "active")], &[]).items[0]
                .files
                .is_empty()
        );
    }

    #[test]
    fn unmatched_counts_assets_once_and_prioritizes_model_evidence() {
        let f = Fixture::new();
        let mut refs = vec![
            obs(1, "clip", "active"),
            obs(1, "mesh", "active"),
            obs(2, "root", "active"),
            obs(3, "controller", "active"),
            obs(4, "clip", "active"),
            obs(4, "clip", "toggle"),
            obs(5, "tool", "active"),
        ];
        let a = f.check(&refs, &[]);
        refs.reverse();
        assert_eq!(a.unmatched, 4);
        assert_eq!(
            a.unmatched_by_kind,
            BTreeMap::from([("mesh", 1), ("prefab", 1), ("controller", 1), ("clip", 1)])
        );
        assert_eq!(a.unmatched_by_kind, f.check(&refs, &[]).unmatched_by_kind);
    }

    #[test]
    fn size_only_refines_versions_of_a_confirmed_product() {
        let f = Fixture::new();
        let files = [(1, "prefab"), (2, "anim")];
        f.file("1", "old.zip", &files);
        let new = f.file("1", "new.zip", &files);
        f.index
            .execute(
                "UPDATE package_guids SET asset_size=15 WHERE package_id=?1",
                [new],
            )
            .unwrap();
        let mut part = obs(1, "prefab", "toggle");
        let mut clip = obs(2, "clip", "active");
        assert!(f.check(&[part.clone()], &[]).items[0].files.is_empty());
        part.asset_bytes = 15;
        let m = f.check(&[part.clone()], &[]);
        assert_eq!(m.items[0].files, ["new.zip"]);
        assert!(m.items[0].file_hint.unwrap().contains("推定"));
        clip.asset_bytes = 10;
        let conflict = f.check(&[part.clone(), clip.clone()], &[]);
        assert!(conflict.items[0].selected && conflict.items[0].files.is_empty());
        clip.state = "hidden".into();
        assert_eq!(
            f.check(&[clip, part.clone()], &[]).items[0].files,
            ["new.zip"]
        );
        part.asset_bytes = 99;
        assert!(f.check(&[part.clone()], &[]).items[0].files.is_empty());
        part.asset_bytes = 15;
        f.file("2", "third.zip", &files);
        let shared = f.check(&[part], &[]);
        assert!(
            shared
                .items
                .iter()
                .all(|row| row.files.is_empty() && !row.selected)
        );
    }

    #[test]
    fn only_verified_download_copies_choose_the_unnumbered_file() {
        let f = Fixture::new();
        let file = [(1, "prefab")];
        let refs = [obs(1, "prefab", "active")];
        f.file("1", "item.zip", &file);
        f.file("1", "item (2).zip", &file);
        f.file("1", "item (3).zip", &file);
        let m = f.check(&refs, &[]);
        assert_eq!(m.items[0].files, ["item.zip"]);
        assert!(m.items[0].file_hint.unwrap().contains("コピー"));
        f.library
            .execute(
                "UPDATE product_files SET downloadable_id='100' WHERE filename='item (2).zip'",
                [],
            )
            .unwrap();
        assert!(f.check(&refs, &[]).items[0].files.is_empty());
        f.library
            .execute("UPDATE product_files SET downloadable_id=NULL", [])
            .unwrap();
        let changed = f.dir.path().join("item (3).zip");
        std::fs::write(&changed, b"diff").unwrap();
        let modified = changed
            .metadata()
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        f.index
            .execute(
                "UPDATE packages SET modified=?1 WHERE source_path=?2",
                params![modified, changed.to_str().unwrap()],
            )
            .unwrap();
        let m = f.check(&refs, &[]);
        assert!(m.items[0].selected && m.items[0].files.is_empty());
    }

    #[test]
    fn target_requires_an_owned_body_and_a_unique_best_match() {
        let f = Fixture::new();
        f.file("1", "a.zip", &[(1, "prefab"), (2, "fbx")]);
        f.file("2", "b.zip", &[(3, "fbx")]);
        f.body("1", "first");
        f.body("2", "second");
        let mut refs = vec![obs(2, "mesh", "active"), obs(3, "mesh", "active")];
        let m = f.check(&refs, &[]);
        assert!(m.avatar_id.is_none());
        assert!(m.items.iter().all(|i| i.body && !i.selected));
        refs.push(obs(1, "root", "active"));
        assert_eq!(f.check(&refs, &[]).avatar_id.as_deref(), Some("first"));
        f.library
            .execute("UPDATE avatars SET owned=0 WHERE id='first'", [])
            .unwrap();
        assert!(f.check(&refs, &[]).avatar_id.is_none());
    }

    #[test]
    fn remote_file_must_be_registered_and_under_a_current_library_root() {
        let f = Fixture::new();
        f.file("1234", "remote.zip", &[(1, "prefab")]);
        let local = tempfile::tempdir().unwrap();
        let refs = [obs(1, "prefab", "active")];
        db::set_setting(&f.library, "library_folder", local.path().to_str().unwrap()).unwrap();
        assert!(f.check(&refs, &[]).items.is_empty());
        f.library
            .execute(
                "UPDATE product_files SET local_path=NULL WHERE booth_id='1234'",
                [],
            )
            .unwrap();
        db::set_setting(
            &f.library,
            "remote_library_folder",
            f.dir.path().to_str().unwrap(),
        )
        .unwrap();
        let m = f.check(&refs, &[]);
        assert_eq!(m.items[0].files, ["remote.zip"]);
        assert!(m.items[0].selected);
        f.library
            .execute(
                "UPDATE product_files SET filename='different.zip' WHERE booth_id='1234'",
                [],
            )
            .unwrap();
        assert!(f.check(&refs, &[]).items.is_empty());
    }

    #[test]
    fn ignores_dependencies_scripts_folders_and_vpm_assets() {
        let f = Fixture::new();
        let p = f.file(
            "1",
            "example.zip",
            &[(1, "cs"), (2, "shader"), (3, "fbx"), (4, "prefab")],
        );
        f.index
            .execute(
                "INSERT INTO package_refs(package_id,guid) VALUES(?1,?2)",
                params![p, key(5).as_slice()],
            )
            .unwrap();
        f.index
            .execute(
                "INSERT INTO guid_owners(guid,package_name,version) VALUES(?1,'sdk','1.0.0')",
                [key(3).as_slice()],
            )
            .unwrap();
        f.index
            .execute(
                "UPDATE package_guids SET asset_size=NULL WHERE guid=?1",
                [key(4).as_slice()],
            )
            .unwrap();
        let m = f.check(
            &(1..=5)
                .map(|n| obs(n, "mesh", "active"))
                .collect::<Vec<_>>(),
            &[],
        );
        assert!(m.items.is_empty());
        assert_eq!(m.unmatched, 2);
    }

    #[test]
    fn unconfirmed_sources_do_not_create_false_uniqueness() {
        let f = Fixture::new();
        f.file("1", "good.zip", &[(1, "fbx"), (2, "prefab")]);
        f.file("2", "old.zip", &[(1, "fbx"), (3, "fbx")]);
        std::fs::write(f.dir.path().join("old.zip"), b"changed").unwrap();
        f.file("3", "missing.zip", &[(4, "fbx")]);
        std::fs::remove_file(f.dir.path().join("missing.zip")).unwrap();
        f.file("4", "hidden.zip", &[(5, "fbx")]);
        f.library
            .execute(
                "INSERT INTO product_exclusions(booth_id,excluded_at) VALUES('4','now')",
                [],
            )
            .unwrap();
        f.file("5", "partial.zip", &[(6, "fbx")]);
        f.index
            .execute("UPDATE packages SET complete=0 WHERE booth_id='5'", [])
            .unwrap();
        f.file("6", "failed.zip", &[(7, "fbx")]);
        f.index
            .execute("UPDATE packages SET failed=1 WHERE booth_id='6'", [])
            .unwrap();
        f.file("7", "unlinked.zip", &[(8, "fbx")]);
        f.library
            .execute("DELETE FROM product_files WHERE booth_id='7'", [])
            .unwrap();
        let mut refs: Vec<_> = (3..=8).map(|n| obs(n, "mesh", "active")).collect();
        refs.push(obs(1, "mesh", "active"));
        let m = f.check(&refs, &[]);
        assert_eq!(m.items.len(), 1);
        assert!(!m.items[0].selected && m.items[0].files.is_empty());
        assert_eq!(m.unmatched, 6);
        assert!(!m.warnings.is_empty());
        assert!(f.check(&[obs(2, "prefab", "active")], &[]).items[0].selected);
    }

    #[test]
    fn tool_link_requires_the_actual_script_and_relations_never_merge_across_instances() {
        let f = Fixture::new();
        let mut tool = ToolObservation {
            kind: "faceEmo".into(),
            output: true,
            target: true,
            guid: crate::unity_index::guid_text(&key(1)),
        };
        let check = |tools: &[ToolObservation]| f.check(&[obs(1, "tool", "active")], tools);
        let empty = check(std::slice::from_ref(&tool));
        assert!(empty.items.is_empty() && !empty.warnings.is_empty());
        assert_eq!(empty.tools[0].relation, "both");
        assert_eq!(empty.tools[0].booth_id, None);
        f.file("9", "tool.zip", &[(1, "cs"), (2, "anim")]);
        let linked = check(std::slice::from_ref(&tool));
        assert!(linked.items.is_empty());
        assert_eq!(linked.tools[0].booth_id.as_deref(), Some("9"));
        let clip = f.check(&[obs(2, "clip", "active")], std::slice::from_ref(&tool));
        assert!(clip.items.is_empty());
        tool.target = false;
        assert_eq!(
            check(std::slice::from_ref(&tool)).tools[0].relation,
            "output"
        );
        let target = ToolObservation {
            target: true,
            output: false,
            ..tool.clone()
        };
        assert_eq!(check(&[target.clone(), tool]).tools[0].relation, "target");
        f.file("10", "copy.zip", &[(1, "cs")]);
        assert_eq!(check(&[target]).tools[0].booth_id, None);
    }

    #[test]
    fn many_unique_guids_cross_query_chunks_without_repeating_candidates() {
        let f = Fixture::new();
        f.file(
            "1",
            "many.unitypackage",
            &[(1, "fbx"), (401, "fbx"), (16384, "fbx")],
        );
        let refs = (1..=16_384)
            .map(|n| obs(n, "mesh", "active"))
            .collect::<Vec<_>>();
        let m = f.check(&refs, &[]);
        assert_eq!(m.unmatched, 16_381);
        assert_eq!(m.items.len(), 1);
        assert_eq!(m.items[0].files, ["many.unitypackage"]);
        assert_eq!(m.items[0].evidence.len(), 1);
    }
}

/// Exercise the desktop matcher with existing read-only connections, without app setup.
#[cfg(test)]
pub(crate) fn resolve_readonly(
    index: &rusqlite::Connection,
    db: &rusqlite::Connection,
    refs: &[Observation],
    tools: &[ToolObservation],
) -> Result<Matches, String> {
    let index = read_index(index, refs, tools)?;
    let library = read_library(db, &index)?;
    match_observations(index, library, refs, tools)
}
