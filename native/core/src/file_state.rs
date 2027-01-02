//! 2.x's filePresence and assetStatus over the snapshot's *recorded* local
//! links. No filesystem probes, path imports, remote guesses or network calls.
use crate::projection::has_table;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub name: String,
    pub bytes: Option<i64>,
    pub status: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub superseded: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_new: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub variation: String,
    // Search labels only. No edition in a merged row owns its recorded path.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_variations: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_editions: Vec<SharedEdition>,
}

// Per-edition display facts only. Opening a file still requires a fresh host
// lookup of the product, exact filename and variation, and the host's stamp.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedEdition {
    variation: String,
    status: String,
    bytes: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    is_new: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    superseded: bool,
}

pub fn valid_name(name: &str) -> bool {
    !matches!(name.trim(), "" | "." | "..")
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(char::is_control)
}

pub fn sample_details(id: &str, names: &[String], saved: bool, missing: bool) -> Vec<Detail> {
    let number = id
        .split_once('-')
        .and_then(|(_, n)| n.parse::<u8>().ok())
        .map(i64::from)
        .unwrap_or(1);
    names
        .iter()
        .enumerate()
        .map(|(index, name)| {
            let local = saved && (!missing || index == 0);
            let mib = if name.ends_with(".zip") {
                7 + number
            } else {
                36 + 5 * number
            };
            Detail {
                name: name.clone(),
                bytes: Some(mib * 1_048_576),
                status: if local { "保存済み" } else { "未取得" }.into(),
                ..Detail::default()
            }
        })
        .collect()
}

// Files in the original review catalog are distinct by name. Several variations
// can share one name, so a conflicting size cannot be attributed to that row.
#[derive(Default)]
struct FileInfo {
    bytes: Option<i64>,
    conflict: bool,
    local: bool,
    missing: bool,
    has_current: bool,
    is_new: bool,
    editions: Vec<SharedEdition>,
    ambiguous: bool,
}

impl FileInfo {
    fn record(&mut self, bytes: Option<i64>, local: bool) {
        self.local |= local;
        self.missing |= !local;
        if let Some(bytes) = bytes.filter(|b| *b >= 0) {
            self.conflict |= self.bytes.is_some_and(|n| n != bytes);
            self.bytes = Some(bytes);
        }
    }

    fn shared_editions(&self, name: &str) -> Vec<SharedEdition> {
        if self.ambiguous
            || self.editions.len() < 2
            || crate::library_files::safe_filename(name).as_deref() != Some(name)
        {
            return Vec::new();
        }
        let mut keys = HashSet::new();
        for edition in &self.editions {
            let label = &edition.variation;
            if label.is_empty()
                || label.chars().any(|c| {
                    matches!(c,
                '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' |
                '\u{2060}'..='\u{2069}' | '\u{feff}')
                })
                || !keys.insert(crate::normalize::nfkc(label).to_lowercase())
            {
                return Vec::new();
            }
        }
        let mut editions = self.editions.clone();
        editions.sort_by(|a, b| a.variation.cmp(&b.variation));
        editions
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub struct State {
    pub manual: bool,
    pub updated: bool,
    pub missing: bool,
    pub status: String,
    // Labels for the file browser only. A directory is not a downloaded file.
    #[serde(rename = "folderNames", skip_serializing_if = "BTreeSet::is_empty")]
    pub folder_names: BTreeSet<String>,
}

impl State {
    pub fn complete(&mut self, saved: bool, non_local: bool) {
        self.status = match (saved, non_local) {
            _ if self.updated => "更新あり",
            (true, true) => "一部あり",
            (true, false) => "保存済み",
            (false, true) => "未取得",
            (false, false) => "情報なし",
        }
        .into();
    }
    pub fn sample(id: &str, saved: bool) -> Self {
        let mut state = Self {
            manual: matches!(id, "sample-04" | "sample-09" | "world-04"),
            updated: matches!(id, "sample-02" | "sample-08" | "world-03"),
            missing: !saved || matches!(id, "sample-03" | "sample-07"),
            ..Self::default()
        };
        state.complete(saved, state.missing);
        state
    }
}

pub(super) fn column(db: &Connection, table: &str, name: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        [table, name],
        |row| row.get(0),
    )
}

#[derive(Default)]
struct Watch {
    new: HashSet<String>,
    current: HashSet<String>,
}

fn watches(db: &Connection) -> rusqlite::Result<HashMap<String, Watch>> {
    if !has_table(db, "asset_watch")? {
        return Ok(HashMap::new());
    }
    let current = if column(db, "asset_watch", "current_files")? {
        "current_files"
    } else {
        "NULL"
    };
    db.prepare(&format!(
        "SELECT booth_id,new_files,{current} FROM asset_watch
                WHERE new_files <> '[]' OR {current} IS NOT NULL",
    ))?
    .query_map([], |row| {
        let new: String = row.get(1)?;
        let current: Option<String> = row.get(2)?;
        Ok((
            row.get(0)?,
            Watch {
                new: serde_json::from_str(&new).unwrap_or_default(),
                current: current
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default(),
            },
        ))
    })?
    .collect()
}

// A superseded missing row counts for filePresence but not the '未取得' filter.
#[derive(Default)]
pub struct Facts {
    pub state: State,
    pub non_local: bool,
    pub saved: bool,
    files: BTreeMap<String, FileInfo>,
}

impl Facts {
    pub fn details(&self) -> Vec<Detail> {
        self.files
            .iter()
            .map(|(name, info)| Detail {
                name: name.clone(),
                bytes: if info.conflict { None } else { info.bytes },
                status: match (info.local, info.missing) {
                    (true, true) => "一部あり",
                    (true, false) => "保存済み",
                    _ => "未取得",
                }
                .into(),
                superseded: info.missing && !info.local && !info.has_current,
                is_new: info.is_new,
                variation: match info.editions.as_slice() {
                    [one] => one.variation.clone(),
                    _ => String::new(),
                },
                shared_variations: if info.editions.len() > 1 {
                    let mut labels: Vec<_> =
                        info.editions.iter().map(|e| e.variation.clone()).collect();
                    labels.sort();
                    labels
                } else {
                    Vec::new()
                },
                shared_editions: info.shared_editions(name),
            })
            .collect()
    }
}

pub fn read(db: &Connection) -> rusqlite::Result<HashMap<String, Facts>> {
    let mut facts = HashMap::<String, Facts>::new();
    if column(db, "products", "category_locked")? && column(db, "products", "genre_locked")? {
        let mut stmt = db.prepare(
            "SELECT booth_id FROM products WHERE category_locked<>0 AND genre_locked<>0",
        )?;
        for id in stmt.query_map([], |r| r.get::<_, String>(0))? {
            facts.entry(id?).or_default().state.manual = true;
        }
    }
    let watches = watches(db)?;
    // Only persisted facts. Never read or follow a local path from a backup.
    let typed_links = column(db, "local_files", "is_dir")?
        && column(db, "local_files", "linked_product_id")?
        && column(db, "local_files", "filename")?;
    let linked_file = if typed_links {
        let local_size = if column(db, "local_files", "size")? {
            "size"
        } else {
            "NULL"
        };
        let sql = format!(
            "SELECT linked_product_id, filename, {local_size}, is_dir FROM local_files
             WHERE linked_product_id IS NOT NULL AND is_dir IN (0,1)"
        );
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let fact = facts.entry(row.get(0)?).or_default();
            let name: String = row.get(1)?;
            if row.get::<_, bool>(3)? {
                if valid_name(&name) {
                    fact.state.folder_names.insert(name);
                }
                continue;
            }
            fact.saved = true;
            if valid_name(&name) {
                fact.files
                    .entry(name)
                    .or_default()
                    .record(row.get(2)?, true);
            }
        }
        "EXISTS(SELECT 1 FROM local_files l
            WHERE l.linked_product_id=f.booth_id AND l.filename=f.filename AND l.is_dir=0)"
    } else {
        // Old copies without typed local links can still show product downloads.
        "0"
    };
    let product_size = if column(db, "product_files", "size_bytes")? {
        "f.size_bytes"
    } else {
        "NULL"
    };
    let download = if column(db, "product_files", "downloadable_id")? {
        "f.downloadable_id"
    } else {
        "NULL"
    };
    let has_variation = column(db, "product_files", "variation")?;
    // Keep legacy schemas and links without an edition on the review path.
    // Compare paths only inside SQLite. A same-name local_files link counts
    // for the existing aggregate but cannot make a missing variation local.
    let can_split = has_variation
        && typed_links
        && column(db, "local_files", "path")?
        && column(db, "product_files", "downloaded")?;
    let edition_local = if can_split {
        "CASE
            WHEN COALESCE(f.local_path,'')='' THEN CASE WHEN f.downloaded=0 THEN 0 END
            WHEN typeof(f.local_path)='text' AND trim(f.local_path)<>'' THEN 1
         END"
    } else {
        "NULL"
    };
    let variation = if has_variation {
        "CASE WHEN typeof(f.variation)='text' AND length(f.variation) BETWEEN 1 AND 80
              THEN f.variation ELSE '' END"
    } else {
        "''"
    };
    let owners = if !watches.is_empty() && has_table(db, "booth_account_files")? && has_variation {
        "(SELECT json_group_array(a.downloadable_id) FROM booth_account_files a
          WHERE a.booth_id=f.booth_id AND a.variation=f.variation AND a.filename=f.filename)"
    } else {
        "'[]'"
    };
    let sql = format!(
        "SELECT f.booth_id, f.filename,
          COALESCE(f.local_path,'')<>'' OR {linked_file},
          {download}, {owners}, {product_size}, {variation}, {edition_local}
         FROM product_files f"
    );
    let mut stmt = db.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        let local: bool = row.get(2)?;
        let fact = facts.entry(id.clone()).or_default();
        let name: String = row.get(1)?;
        fact.saved |= local;
        fact.non_local |= !local;
        let (is_new, outdated) = if let Some(watch) = watches.get(&id) {
            let download: Option<String> = row.get(3)?;
            let owners: Vec<String> =
                serde_json::from_str(&row.get::<_, String>(4)?).unwrap_or_default();
            let matches = |keys: &HashSet<String>| {
                keys.contains(name.trim())
                    || owners
                        .iter()
                        .chain(download.iter())
                        .map(|v| v.trim())
                        .any(|v| !v.is_empty() && keys.contains(v))
            };
            (
                matches(&watch.new),
                !watch.current.is_empty() && !matches(&watch.current),
            )
        } else {
            (false, false)
        };
        let superseded = !local && outdated;
        if valid_name(&name) {
            let file = fact.files.entry(name).or_default();
            let bytes: Option<i64> = row.get(5)?;
            file.record(bytes, local);
            file.has_current |= !superseded;
            file.is_new |= is_new;
            let raw: String = row.get(6)?;
            let variation = crate::library_files::clean_variation(&raw).unwrap_or_default();
            let saved: Option<bool> = row.get(7)?;
            file.ambiguous |= saved.is_none() || raw != variation;
            file.editions.push(SharedEdition {
                variation,
                status: if saved == Some(true) {
                    "保存済み"
                } else {
                    "未取得"
                }
                .into(),
                bytes: bytes.filter(|b| *b >= 0),
                is_new,
                superseded: saved == Some(false) && outdated,
            });
        }
        if !superseded {
            fact.state.updated |= is_new;
            fact.state.missing |= !local;
        }
    }
    if can_split {
        // Only check repeated filenames. An extra loose link, or two editions
        // pointing to one local file, needs the full live edition picker.
        let mut ambiguous = db.prepare(
            "SELECT EXISTS(
                SELECT 1 FROM local_files l
                WHERE l.linked_product_id=?1 AND l.filename=?2 AND l.is_dir=0
                  AND NOT EXISTS(SELECT 1 FROM product_files f
                    WHERE f.booth_id=?1 AND f.filename=?2 AND f.local_path=l.path AND l.path<>'')
             ) OR EXISTS(
                SELECT 1 FROM product_files f
                WHERE f.booth_id=?1 AND f.filename=?2 AND f.local_path<>''
                GROUP BY lower(replace(f.local_path,char(92),'/')) HAVING count(*)>1
             )",
        )?;
        for (id, fact) in &mut facts {
            for (name, file) in &mut fact.files {
                if file.editions.len() > 1 && !file.ambiguous && file.local {
                    file.ambiguous = ambiguous.query_row([id, name], |row| row.get(0))?;
                }
            }
        }
    }
    Ok(facts)
}
