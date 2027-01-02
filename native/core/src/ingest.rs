//! The write target is a separate Uno library. A preview never commits product data.
use crate::{
    Sql, booth_category,
    catalog::{self, Item},
    classifier, compat,
    file_state::{Detail, State},
    genre, import_data, library_files,
    model::{self, Category, IncomingProduct},
    projection, resolve, set_setting, setting,
};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

pub const REVISION: &str = "uno.import.revision";
const CHANGED: &str = "確認後に内容が変わりました。もう一度確認してください。";
const INVALID: &str = "取り込み用ライブラリを確認できません。";

pub fn destination(path: &Path) -> bool {
    path.parent().is_some_and(|parent| {
        parent.file_name().is_some_and(|n| n == "uno-imports") && !parent.is_symlink()
    })
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub applied: bool,
    revision: u64,
    added: usize,
    updated: usize,
    unchanged: usize,
    skipped: usize,
    warnings: Vec<String>,
    examples: Vec<String>,
    matches: Vec<Candidate>,
}

#[derive(Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    id: String,
    title: String,
    file: String,
    relative: String,
    bytes: i64,
}

fn start(db: &Connection, expected: Option<u64>) -> Result<Report, String> {
    let revision = setting(db, REVISION)?
        .ok_or(INVALID)?
        .parse::<u64>()
        .map_err(|_| INVALID)?;
    if expected.is_some_and(|value| value != revision) {
        return Err(CHANGED.into());
    }
    Ok(Report {
        revision,
        applied: expected.is_some(),
        ..Report::default()
    })
}

fn finish(tx: rusqlite::Transaction, report: Report) -> Result<Report, String> {
    if report.applied {
        let revision = report.revision.checked_add(1).ok_or(INVALID)?;
        set_setting(&tx, REVISION, &revision.to_string())?;
        tx.commit().sql()?;
    }
    Ok(report)
}

fn save(db: &Connection, item: &Item) -> Result<(), String> {
    let content = serde_json::to_string(item).map_err(|_| "商品を保存できません。")?;
    db.execute(
        "INSERT INTO products(booth_id,item) VALUES(?1,?2)
        ON CONFLICT(booth_id) DO UPDATE SET item=excluded.item",
        params![item.id, content],
    )
    .sql()?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Seed {
    avatars: Vec<SeedAvatar>,
    base_bodies: Vec<Body>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Body {
    id: String,
    display_name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SeedAvatar {
    id: String,
    display_name: String,
    base_body: Option<String>,
    #[serde(default)]
    aliases: Vec<String>,
    booth_id: Option<String>,
}

fn classify(product: &IncomingProduct) -> (Category, String) {
    let title = &product.title;
    let text = &product.description_snippet;
    if text == model::UNAVAILABLE_DESCRIPTION {
        return (Category::Other, "other".into());
    }
    let id = product.booth_category.as_ref().and_then(|c| c.id);
    let name = product
        .booth_category
        .as_ref()
        .map_or("", |c| c.name.as_str());
    let tags = product.booth_tags.as_deref().unwrap_or_default();
    if let Some(settled) = booth_category::settle(id, name, tags) {
        if booth_category::is_coarse_tool(id, name)
            && let Some(result) = classifier::coarse_tool_override(title, text, tags)
        {
            return result;
        }
        if let Some(result) =
            classifier::specific_category_override(settled.category, title, text, tags)
        {
            return result;
        }
        let genre = settled
            .genre
            .or_else(|| genre::prefer_listing(settled.category, title, text))
            .or_else(|| genre::classify_text(settled.category, title, text));
        return (
            settled.category,
            genre::validate(settled.category, genre.as_deref()),
        );
    }
    classifier::classify_listing(title, &product.shop, text)
}

fn merge(item: &mut Item, p: &IncomingProduct, avatars: &[model::Avatar]) {
    item.title.clone_from(&p.title);
    item.is_adult = p.is_adult.unwrap_or(item.is_adult);
    item.is_free = p.is_free.unwrap_or(item.is_free);
    item.unpublished = p.unpublished.unwrap_or(item.unpublished);
    if !p.shop.is_empty() {
        item.shop.clone_from(&p.shop);
    }
    // An unrated partial export cannot introduce text. Keep a previously
    // approved excerpt unless this import explicitly restricts the product.
    if item.is_adult && item.description_snippet != model::UNAVAILABLE_DESCRIPTION {
        item.description_snippet.clear();
    }
    if p.description_snippet == model::UNAVAILABLE_DESCRIPTION
        || (p.is_adult == Some(false) && !p.description_snippet.is_empty())
    {
        item.description_snippet = p.description_snippet.chars().take(500).collect();
    }
    // Match db::merge_library_facts: a named download also establishes
    // ownership; a later partial export never downgrades an owned edition.
    if !p.variations.is_empty() || p.downloads.iter().any(|f| !f.variation.is_empty()) {
        let mut editions: HashMap<_, _> = item
            .variations
            .drain(..)
            .map(|v| (v.name, v.owned))
            .collect();
        for v in &p.variations {
            *editions.entry(v.name.clone()).or_default() |= v.owned;
        }
        for file in &p.downloads {
            if !file.variation.is_empty() {
                editions.insert(file.variation.clone(), true);
            }
        }
        item.variations.extend(
            editions
                .into_iter()
                .map(|(name, owned)| catalog::Variation { name, owned }),
        );
        catalog::sort_variations(&mut item.variations);
    }
    // A JSON export can cover just one of several distributions. Never prune other editions.
    for file in &p.downloads {
        let bytes = file.size_bytes.and_then(|v| i64::try_from(v).ok());
        if let Some(old) = item
            .file_details
            .iter_mut()
            .find(|v| v.name == file.filename)
        {
            if old.status == "未取得" && bytes.is_some() {
                old.bytes = bytes;
            }
            if old.variation != file.variation {
                old.variation.clear();
            }
            continue;
        }
        item.files.push(file.filename.clone());
        item.file_details.push(Detail {
            name: file.filename.clone(),
            bytes,
            status: "未取得".into(),
            variation: file.variation.clone(),
            ..Detail::default()
        });
    }
    item.state.missing = item.file_details.iter().any(|f| f.status == "未取得");
    item.state.complete(item.saved, item.state.missing);
    if p.description_snippet == model::UNAVAILABLE_DESCRIPTION {
        return;
    }
    let mut names = compat::names_for_extraction(&p.title, &p.description_snippet, &[], avatars);
    if names.is_empty() {
        names = compat::avatar_names_in_files(&item.files, avatars);
    }
    for name in names {
        if let Some(avatar) = resolve::resolve_name(&name, avatars)
            && !item.avatars.contains(&avatar.display_name)
        {
            item.avatars.push(avatar.display_name.clone());
        }
    }
}

pub fn import(db: &mut Connection, text: &str, revision: Option<u64>) -> Result<Report, String> {
    if text.len() > 64 * 1024 * 1024 {
        return Err("JSON は 64 MB 以下に分けてください。".into());
    }
    let parsed = import_data::parse_export(text.trim_start_matches('\u{feff}'))?;
    if parsed.products.is_empty() {
        return Err(parsed
            .warnings
            .into_iter()
            .next()
            .unwrap_or_else(|| "商品が1件もありません。".into()));
    }
    let seed: Seed = serde_json::from_str(include_str!("../../../src-tauri/knowledge/seed.json"))
        .map_err(|_| "アバター辞書を読み込めません。")?;
    let dictionary: Vec<_> = seed
        .avatars
        .iter()
        .map(|a| model::Avatar {
            id: a.id.clone(),
            display_name: a.display_name.clone(),
            aliases: a.aliases.clone(),
            base_body: a.base_body.clone(),
            is_builtin: true,
            owned: false,
            notes: String::new(),
            hero_image_path: None,
        })
        .collect();
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    let mut report = start(&tx, revision)?;
    report.skipped = parsed.skipped as usize;
    report.warnings = parsed.warnings;
    let mut meta = projection::load(&tx)?;
    let excluded = tx
        .prepare("SELECT booth_id FROM product_exclusions")
        .sql()?
        .query_map([], |row| row.get::<_, String>(0))
        .sql()?
        .collect::<rusqlite::Result<HashSet<_>>>()
        .sql()?;
    let mut products: HashMap<_, _> = catalog::list(&tx, false)?
        .into_iter()
        .map(|i| (i.id.clone(), i))
        .collect();
    let mut used = HashSet::new();
    for p in parsed.products {
        let id = &p.booth_id;
        if excluded.contains(id) {
            report.skipped += 1;
            continue;
        }
        if let Some(a) = seed
            .avatars
            .iter()
            .find(|a| a.booth_id.as_ref() == Some(id))
        {
            if let Some(existing) = meta.avatars.iter_mut().find(|row| row.id == a.id) {
                if existing.owned {
                    report.unchanged += 1;
                } else {
                    existing.owned = true;
                    report.updated += 1;
                }
            } else {
                meta.avatars.push(avatar(a, &seed, true));
                report.added += 1;
            }
            if report.examples.len() < 8 {
                report
                    .examples
                    .push(format!("アバター　{}", a.display_name));
            }
            continue;
        }
        let existing = products.remove(id);
        let before = existing
            .as_ref()
            .map(serde_json::to_value)
            .transpose()
            .map_err(|_| INVALID)?;
        let mut item = if let Some(item) = existing {
            item
        } else {
            let (category, key) = classify(&p);
            let world = category == Category::World;
            if world {
                meta.world_ids.insert(id.clone());
            }
            Item {
                id: id.clone(),
                description_snippet: String::new(),
                variations: Vec::new(),
                is_adult: false,
                is_free: false,
                unpublished: false,
                title: String::new(),
                shop: String::new(),
                genre: catalog::genre_label(world, &key).into(),
                avatars: vec![],
                files: vec![],
                file_details: vec![],
                saved: false,
                state: State::default(),
                thumbnail: None,
            }
        };
        merge(&mut item, &p, &dictionary);
        used.extend(item.avatars.iter().cloned());
        if p.is_adult == Some(true) {
            meta.thumbnail_ids.remove(id);
        }
        if let Some(before) = before {
            if before == serde_json::to_value(&item).map_err(|_| INVALID)? {
                report.unchanged += 1;
                continue;
            }
            report.updated += 1;
        } else {
            report.added += 1;
        }
        if report.examples.len() < 8 {
            report
                .examples
                .push(format!("{}　{}", item.genre, item.title));
        }
        if report.applied {
            save(&tx, &item)?;
        }
    }
    for a in &seed.avatars {
        if used.contains(&a.display_name) && !meta.avatars.iter().any(|row| row.id == a.id) {
            meta.avatars.push(avatar(a, &seed, false));
        }
    }
    if report.applied {
        projection::save(&tx, &meta)?;
    }
    finish(tx, report)
}

fn avatar(a: &SeedAvatar, seed: &Seed, owned: bool) -> projection::Avatar {
    let body = seed
        .base_bodies
        .iter()
        .find(|b| Some(&b.id) == a.base_body.as_ref())
        .map(|b| b.display_name.clone())
        .unwrap_or_default();
    projection::Avatar {
        id: a.id.clone(),
        name: a.display_name.clone(),
        body,
        owned,
        thumbnail: None,
    }
}

fn redirect(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

// Inspect local metadata only. Never follow links, open files or move the originals.
fn scan(root: &Path) -> Result<HashMap<String, Vec<(String, i64)>>, String> {
    const ERROR: &str = "フォルダーを読み取れません。ローカルのフォルダーを選び直してください。";
    #[cfg(windows)]
    if !matches!(root.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)))
    {
        return Err(ERROR.into());
    }
    if !root.is_absolute()
        || root.parent().is_none()
        || root
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Err(ERROR.into());
    }
    for dir in root.ancestors() {
        let meta = fs::symlink_metadata(dir).map_err(|_| ERROR)?;
        if !meta.is_dir() || redirect(&meta) {
            return Err(ERROR.into());
        }
    }
    let mut todo = vec![root.to_path_buf()];
    let mut files = HashMap::<String, Vec<(String, i64)>>::new();
    let mut count = 0;
    while let Some(dir) = todo.pop() {
        for entry in fs::read_dir(dir).map_err(|_| ERROR)? {
            count += 1;
            if count > 100_000 {
                return Err("10万件を超えました。対象フォルダーを絞ってください。".into());
            }
            let entry = entry.map_err(|_| ERROR)?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).map_err(|_| ERROR)?;
            if redirect(&meta) {
                continue;
            }
            if meta.is_dir() {
                todo.push(path);
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !meta.is_file()
                || !library_files::is_packaged_asset(name)
                || library_files::safe_filename(name).as_deref() != Some(name)
            {
                continue;
            }
            let Some(rel) = path.strip_prefix(root).ok().and_then(|p| p.to_str()) else {
                continue;
            };
            files
                .entry(name.into())
                .or_default()
                .push((rel.into(), meta.len() as i64));
        }
    }
    Ok(files)
}

pub fn link(
    db: &mut Connection,
    folder: &Path,
    revision: Option<u64>,
    selected: Option<&[Candidate]>,
) -> Result<Report, String> {
    if revision.is_some() && selected.is_none_or(|v| v.is_empty()) {
        return Err("ファイルを選択してください。".into());
    }
    let files = scan(folder)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    let mut report = start(&tx, revision)?;
    let mut items = catalog::list(&tx, false)?;
    let mut unique = HashMap::<&str, usize>::new();
    for item in &items {
        for name in &item.files {
            *unique.entry(name).or_default() += 1;
        }
    }
    let chosen: HashSet<_> = selected.unwrap_or_default().iter().collect();
    let mut seen = HashSet::new();
    for item in &items {
        for file in &item.file_details {
            let Some(found) = files.get(&file.name) else {
                continue;
            };
            if file.status != "未取得" {
                report.unchanged += 1;
                continue;
            }
            let mut valid = found
                .iter()
                .filter(|(_, bytes)| *bytes > 0 && file.bytes.is_none_or(|n| n == *bytes));
            if unique.get(file.name.as_str()) != Some(&1) || valid.clone().count() != 1 {
                report.skipped += 1;
                if report.warnings.len() < 8 {
                    report.warnings.push(format!(
                        "同名候補が複数、またはサイズが異なります　{}",
                        file.name
                    ));
                }
                continue;
            }
            if let Some((relative, bytes)) = valid.next() {
                let candidate = Candidate {
                    id: item.id.clone(),
                    title: item.title.clone(),
                    file: file.name.clone(),
                    relative: relative.clone(),
                    bytes: *bytes,
                };
                if !report.applied || chosen.contains(&candidate) {
                    seen.insert((item.id.clone(), file.name.clone()));
                    report.matches.push(candidate);
                }
            }
        }
    }
    report.updated = report.matches.len();
    if report.applied {
        if selected.map_or(0, <[Candidate]>::len) != seen.len() {
            return Err(CHANGED.into());
        }
        let mut paths: HashMap<String, HashMap<String, PathBuf>> =
            serde_json::from_str(&setting(&tx, "uno.import.paths")?.unwrap_or_else(|| "{}".into()))
                .map_err(|_| INVALID)?;
        for c in &report.matches {
            paths
                .entry(c.id.clone())
                .or_default()
                .insert(c.file.clone(), folder.join(&c.relative));
        }
        set_setting(
            &tx,
            "uno.import.paths",
            &serde_json::to_string(&paths).map_err(|_| INVALID)?,
        )?;
        for item in &mut items {
            let mut changed = false;
            for file in &mut item.file_details {
                if seen.contains(&(item.id.clone(), file.name.clone())) {
                    file.status = "保存済み".into();
                    file.superseded = false;
                    changed = true;
                }
            }
            if changed {
                item.saved = true;
                item.state.missing = item.file_details.iter().any(|f| f.status == "未取得");
                item.state.complete(true, item.state.missing);
                save(&tx, item)?;
            }
        }
    }
    finish(tx, report)
}
