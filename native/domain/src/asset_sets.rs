//! Each set is an independent versioned document in the library's existing key/value store.
//! References deliberately survive a product being excluded, reimported or removed.
use super::{Sql, set_setting, setting};
use rusqlite::{Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

const PREFIX: &str = "asset-set.v1:";
const MISSING: &str = "セットが見つかりません";
const STALE: &str = "比較した後に内容が変わりました。差分を開き直してください";

// The persisted document must be readable without loading the Unity/Tauri matcher.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tool {
    pub kind: String,
    pub name: String,
    pub relation: String,
    pub booth_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub booth_id: String,
    pub files: Vec<String>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub parent_deleted: bool,
    #[serde(skip_deserializing, skip_serializing_if = "is_zero")]
    pub pending: usize,
    pub entries: Vec<Entry>,
    // Merge base advances only for the entries the user actually reconciled.
    base: Vec<Entry>,
}

impl Folder {
    // Bind a removal to the exact folder the user reviewed, including the
    // private merge base. The derived pending count is not stored or deleted.
    pub fn removal_revision(&self, set: &AssetSet) -> Result<String, String> {
        use sha2::{Digest, Sha256};
        let bytes = serde_json::to_vec(&(
            &set.id,
            &set.name,
            &self.id,
            &self.name,
            &self.parent_id,
            self.parent_deleted,
            &self.entries,
            &self.base,
        ))
        .map_err(|_| "フォルダの内容を確認できません。")?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetSet {
    pub id: String,
    pub name: String,
    pub avatar_ids: Vec<String>,
    pub pinned: bool,
    pub cover_path: Option<String>,
    #[serde(default)]
    pub created: i64,
    pub updated: i64,
    pub entries: Vec<Entry>,
    folders: Vec<Folder>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<Tool>,
}
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Create {
        name: String,
        avatar_ids: Vec<String>,
    },
    Rename {
        set_id: String,
        name: String,
        avatar_ids: Vec<String>,
    },
    Duplicate {
        set_id: String,
    },
    Delete {
        set_id: String,
    },
    Pin {
        set_id: String,
    },
    Touch {
        set_id: String,
    },
    Cover {
        set_id: String,
        path: Option<String>,
    },
    Put {
        set_id: String,
        folder_id: Option<String>,
        entry: Entry,
        restore_at: Option<usize>,
        #[serde(default)]
        only_if_missing: bool,
    },
    Remove {
        set_id: String,
        folder_id: Option<String>,
        booth_id: String,
    },
    Fork {
        set_id: String,
        parent_id: String,
    },
    RenameFolder {
        set_id: String,
        folder_id: String,
        name: String,
    },
    Detach {
        set_id: String,
        folder_id: String,
    },
    RemoveFolder {
        set_id: String,
        folder_id: String,
    },
    Sync {
        set_id: String,
        folder_id: String,
        direction: Direction,
        booth_ids: Vec<String>,
        #[serde(default)]
        confirm_risks: HashSet<String>,
        revision: [i64; 2],
    },
}
#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Direction {
    Pull,
    Push,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    booth_id: String,
    parent: Option<Entry>,
    child: Option<Entry>,
    base: Option<Entry>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    parent_name: String,
    revision: [i64; 2],
    changes: Vec<Change>,
}

fn id() -> Result<String, String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| "セットの識別子を作成できません")?;
    Ok(format!("{:032x}", u128::from_le_bytes(bytes)))
}
fn key(id: &str) -> String {
    format!("{PREFIX}{id}")
}
fn decode(data: &str) -> Result<AssetSet, String> {
    let mut set: AssetSet =
        serde_json::from_str(data).map_err(|_| "セットの保存データを読み込めません")?;
    if set.created == 0 {
        set.created = set.updated;
    }
    Ok(set)
}
pub fn load(db: &Connection, id: &str) -> Result<AssetSet, String> {
    decode(&setting(db, &key(id))?.ok_or(MISSING)?)
}
pub fn list(db: &Connection) -> Result<Vec<AssetSet>, String> {
    let mut stmt = db
        .prepare("SELECT value FROM settings WHERE key GLOB 'asset-set.v1:*'")
        .sql()?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(0)).sql()?;
    let mut result = rows
        .map(|r| decode(&r.sql()?))
        .collect::<Result<Vec<_>, String>>()?;
    update_pending(db, &mut result)?;
    result.sort_by_key(|s| std::cmp::Reverse(s.updated));
    Ok(result)
}
impl AssetSet {
    pub fn portable(&self) -> bool {
        self.entries
            .iter()
            .chain(
                self.folders
                    .iter()
                    .flat_map(|folder| folder.entries.iter().chain(&folder.base)),
            )
            .all(|entry| {
                entry
                    .files
                    .iter()
                    .all(|name| !name.contains(['/', '\\', ':', '\0']) && name != "..")
            })
    }

    fn empty() -> Result<Self, String> {
        Ok(Self {
            id: id()?,
            name: String::new(),
            avatar_ids: vec![],
            cover_path: None,
            pinned: false,
            created: 0,
            updated: 0,
            entries: vec![],
            folders: vec![],
            tools: vec![],
        })
    }

    pub fn save(&mut self, db: &Connection) -> Result<(), String> {
        self.updated = chrono::Utc::now().timestamp_millis().max(self.updated + 1);
        if self.created == 0 {
            self.created = self.updated;
        }
        // pending is a view of the current parent, never part of the saved snapshot.
        for folder in &mut self.folders {
            folder.pending = 0;
        }
        let value = serde_json::to_string(self).map_err(|_| "セットを保存できません")?;
        set_setting(db, &key(&self.id), &value)
    }
    fn folder(&mut self, id: &str) -> Result<&mut Folder, String> {
        self.folders
            .iter_mut()
            .find(|f| f.id == id)
            .ok_or_else(|| "フォルダが見つかりません".into())
    }
    pub fn entries(&mut self, id: Option<String>) -> Result<&mut Vec<Entry>, String> {
        match id {
            Some(id) => Ok(&mut self.folder(&id)?.entries),
            None => Ok(&mut self.entries),
        }
    }

    fn requires_full_editor(&self) -> bool {
        fn unsupported_entries(entries: &[Entry]) -> bool {
            let mut seen = HashSet::new();
            entries
                .iter()
                .any(|e| validate_files(&e.files).is_err() || !seen.insert(&e.booth_id))
        }
        let mut folder_ids = HashSet::new();
        let mut parent_ids = HashSet::new();
        // Keep records with unknown tool semantics intact.
        let mut kinds = HashSet::new();
        self.tools.iter().any(|tool| {
            tool.kind != "faceEmo"
                || tool.name != "FaceEmo"
                || !matches!(tool.relation.as_str(), "both" | "target" | "output")
                || !kinds.insert(&tool.kind)
        }) || self.folders.iter().any(|f| {
            f.parent_id.as_ref().is_some_and(|id| {
                id.is_empty() || id == &self.id || f.parent_deleted || !parent_ids.insert(id)
            }) || (f.parent_id.is_none() && !f.base.is_empty())
                || unsupported_entries(&f.base)
                || f.id.is_empty()
                || !folder_ids.insert(&f.id)
                || unsupported_entries(&f.entries)
        }) || unsupported_entries(&self.entries)
    }

    // Deleting a parent would also rewrite its dependent sets.
    pub fn protected_ids(sets: &[Self]) -> HashSet<String> {
        let mut ids = HashSet::new();
        for set in sets {
            if set.requires_full_editor() {
                ids.insert(set.id.clone());
                ids.extend(
                    set.folders
                        .iter()
                        .filter_map(|folder| folder.parent_id.clone()),
                );
            }
        }
        ids
    }

    pub fn ensure_editable(&self, db: &Connection) -> Result<(), String> {
        if self.requires_full_editor()
            || dependents(db, &self.id)?
                .iter()
                .any(Self::requires_full_editor)
        {
            return Err("未対応の構造があるセットとその派生元は、この版では閲覧のみです。".into());
        }
        Ok(())
    }

    // Expose only current entries. Do not send historical merge bases to the UI.
    pub fn sections(&self) -> impl Iterator<Item = &Folder> {
        self.folders.iter()
    }

    pub fn edit_standalone_folder(
        &mut self,
        folder_id: Option<String>,
        label: String,
        remove: bool,
        confirmed: bool,
        expected_revision: Option<&str>,
    ) -> Result<(), String> {
        if remove {
            let key = folder_id.ok_or("削除するフォルダを選んでください。")?;
            let index = self
                .folders
                .iter()
                .position(|f| f.id == key)
                .ok_or("フォルダが見つかりません")?;
            let folder = &self.folders[index];
            // Legacy clients can still remove an empty folder. A reviewed
            // removal always needs a match, even if it has since become empty.
            if confirmed || expected_revision.is_some() || !folder.entries.is_empty() {
                let revision = expected_revision
                    .filter(|_| confirmed)
                    .ok_or("フォルダを削除する前に中身を確認してください。")?;
                if revision != folder.removal_revision(self)? {
                    return Err(
                        "確認後に内容が変わりました。フォルダを確認し直してください。".into(),
                    );
                }
            }
            self.folders.remove(index);
            return Ok(());
        }
        if label.trim().is_empty() {
            return Err("フォルダ名を入力してください。".into());
        }
        let label = name(label)?;
        if let Some(key) = folder_id {
            self.folder(&key)?.name = label;
        } else {
            self.folders.push(Folder {
                id: id()?,
                name: label,
                parent_id: None,
                parent_deleted: false,
                pending: 0,
                entries: vec![],
                base: vec![],
            });
        }
        Ok(())
    }

    // Search only visible folder names and current parents. The private merge
    // bases can contain stale files and deleted products.
    pub fn folder_labels(&self) -> impl Iterator<Item = (&str, Option<&str>)> {
        self.folders
            .iter()
            .map(|f| (f.name.as_str(), f.parent_id.as_deref()))
    }

    /// セット直下と各派生フォルダの現在の中身（`base` は含めない）を初出順に集約する。
    /// 同一 `booth_id` の重複を除き、指定ファイル名も順序を保って重複排除しつつ維持する。
    pub fn aggregated_entries(&self) -> Vec<Entry> {
        let mut order: Vec<Entry> = Vec::new();
        let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        let iter = self
            .entries
            .iter()
            .chain(self.folders.iter().flat_map(|folder| folder.entries.iter()));
        for entry in iter {
            let booth_id = entry.booth_id.trim();
            if booth_id.is_empty() {
                continue;
            }
            let target_files = if let Some(&pos) = index.get(booth_id) {
                &mut order[pos].files
            } else {
                index.insert(booth_id.to_string(), order.len());
                order.push(Entry {
                    booth_id: booth_id.to_string(),
                    files: Vec::new(),
                });
                &mut order.last_mut().unwrap().files
            };
            for file in &entry.files {
                let trimmed = file.trim();
                if !trimmed.is_empty() && !target_files.iter().any(|seen| seen == trimmed) {
                    target_files.push(trimmed.to_string());
                }
            }
        }
        order
    }
}
fn name(s: String) -> Result<String, String> {
    let n = s.trim();
    if n.chars().count() > 120 {
        return Err("名前は120文字以内で入力してください".into());
    }
    Ok(if n.is_empty() {
        "無題のセット"
    } else {
        n
    }
    .into())
}
fn unique(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|s| !s.trim().is_empty() && seen.insert(s.clone()))
        .collect()
}
fn find(entries: &[Entry], id: &str) -> Option<Entry> {
    entries.iter().find(|e| e.booth_id == id).cloned()
}
fn replace(entries: &mut Vec<Entry>, id: &str, entry: Option<Entry>) {
    if let Some(e) = entry {
        if let Some(old) = entries.iter_mut().find(|v| v.booth_id == id) {
            *old = e
        } else {
            entries.push(e)
        }
    } else {
        entries.retain(|e| e.booth_id != id)
    }
}
fn parent(db: &Connection, f: &Folder) -> Result<AssetSet, String> {
    load(
        db,
        f.parent_id
            .as_deref()
            .ok_or("元のセットとの連携は解除されています")?,
    )
}
pub fn diff(db: &Connection, set_id: &str, folder_id: &str) -> Result<Diff, String> {
    let mut child = load(db, set_id)?;
    let updated = child.updated;
    let f = child.folder(folder_id)?;
    let p = parent(db, f)?;
    let changes = comparisons(&p.entries, f)
        .map(|(id, [parent, child, base])| Change {
            booth_id: id.clone(),
            parent: parent.cloned(),
            child: child.cloned(),
            base: base.cloned(),
        })
        .collect();
    Ok(Diff {
        parent_name: p.name,
        revision: [updated, p.updated],
        changes,
    })
}

fn risk(before: Option<&Entry>, after: Option<&Entry>, base: Option<&Entry>) -> bool {
    after.is_none() || before != base
}

// The desktop only needs the two current choices and the confirmation flags.
pub fn desktop_diff(
    db: &Connection,
    set_id: &str,
    folder_id: &str,
) -> Result<serde_json::Value, String> {
    let d = diff(db, set_id, folder_id)?;
    let rows: Vec<_> = d
        .changes
        .iter()
        .map(|change| {
            let (p, c, b) = (
                change.parent.as_ref(),
                change.child.as_ref(),
                change.base.as_ref(),
            );
            serde_json::json!({
                "boothId": change.booth_id, "parent": p, "child": c,
                "pullRisk": risk(c, p, b), "pushRisk": risk(p, c, b),
                "conflict": p != b && c != b
            })
        })
        .collect();
    Ok(serde_json::json!({"parentName": d.parent_name, "revision": d.revision, "changes": rows}))
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

fn comparisons<'a>(
    parent: &'a [Entry],
    f: &'a Folder,
) -> impl Iterator<Item = (&'a String, [Option<&'a Entry>; 3])> {
    let mut by_id = BTreeMap::new();
    for (side, entries) in [parent, &f.entries, &f.base].into_iter().enumerate() {
        for entry in entries {
            by_id.entry(&entry.booth_id).or_insert([None; 3])[side] = Some(entry);
        }
    }
    by_id
        .into_iter()
        .filter(|(_, [parent, child, _])| parent != child)
}

// Count incoming changes only. A local override alone is not a parent update.
fn update_pending(db: &Connection, sets: &mut [AssetSet]) -> Result<(), String> {
    let mut roots = std::collections::HashMap::new();
    for s in sets.iter_mut() {
        for f in &mut s.folders {
            let Some(id) = &f.parent_id else { continue };
            if !roots.contains_key(id) {
                roots.insert(id.clone(), load(db, id)?.entries);
            }
            f.pending = comparisons(&roots[id], f)
                .filter(|(_, [parent, _, base])| parent != base)
                .count();
        }
    }
    Ok(())
}

// Include dependent cards in the response without touching their timestamps or rewriting them.
fn dependents(db: &Connection, id: &str) -> Result<Vec<AssetSet>, String> {
    let mut stmt = db
        .prepare(
            "SELECT value FROM settings WHERE key GLOB 'asset-set.v1:*' AND instr(value, ?1) > 0",
        )
        .sql()?;
    let mut result = Vec::new();
    for row in stmt.query_map([id], |r| r.get::<_, String>(0)).sql()? {
        let s = decode(&row.sql()?)?;
        if s.folders.iter().any(|f| f.parent_id.as_deref() == Some(id)) {
            result.push(s);
        }
    }
    Ok(result)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Mutation {
    pub id: String,
    changed: Vec<AssetSet>,
    deleted: Option<String>,
}

pub fn validate_files(files: &[String]) -> Result<(), String> {
    if files
        .iter()
        .any(|v| v.contains(['/', '\\', '\0']) || v.len() > 1024)
    {
        return Err("ファイル名を確認してください".into());
    }
    Ok(())
}

/// Only the desktop's reviewed, re-resolved selection reaches this entry point.
/// Never save a placeholder set or modify the set the user is currently editing.
pub fn create_from_avatar(
    db: &mut Connection,
    title: String,
    avatar_id: Option<String>,
    entries: Vec<Entry>,
    tools: Vec<Tool>,
) -> Result<Mutation, String> {
    create_with_targets(db, title, avatar_id.into_iter().collect(), entries, tools)
}

pub fn create_with_targets(
    db: &mut Connection,
    title: String,
    avatar_ids: Vec<String>,
    entries: Vec<Entry>,
    tools: Vec<Tool>,
) -> Result<Mutation, String> {
    if entries.is_empty() {
        return Err("商品を1点以上選んでください".into());
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    for avatar in &avatar_ids {
        if !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM avatars WHERE id=?1)",
                [avatar],
                |r| r.get::<_, bool>(0),
            )
            .sql()?
        {
            return Err("対象アバターが見つかりません。選び直してください".into());
        }
    }
    {
        let mut valid = tx
            .prepare(
                "SELECT EXISTS(SELECT 1 FROM products p WHERE p.booth_id=?1 AND
             NOT EXISTS(SELECT 1 FROM product_exclusions e WHERE e.booth_id=p.booth_id))",
            )
            .sql()?;
        let mut seen = HashSet::new();
        for entry in &entries {
            if !seen.insert(&entry.booth_id) {
                return Err("同じ商品が重複しています".into());
            }
            validate_files(&entry.files)?;
        }
        for product in seen
            .into_iter()
            .chain(tools.iter().filter_map(|t| t.booth_id.as_ref()))
        {
            if !valid.query_row([product], |r| r.get::<_, bool>(0)).sql()? {
                return Err("商品の登録が変わりました。Unity からもう一度お試しください".into());
            }
        }
    }
    let mut set = AssetSet {
        name: name(title)?,
        avatar_ids: unique(avatar_ids),
        entries,
        tools,
        ..AssetSet::empty()?
    };
    set.save(&tx)?;
    tx.commit().sql()?;
    Ok(Mutation {
        id: set.id.clone(),
        changed: vec![set],
        deleted: None,
    })
}

pub fn apply(db: &mut Connection, action: Action) -> Result<Mutation, String> {
    apply_for_editor(db, action, false)
}

pub fn apply_for_editor(
    db: &mut Connection,
    action: Action,
    native_editor: bool,
) -> Result<Mutation, String> {
    use Action::*;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .sql()?;
    let mut changes = vec![];
    let mut s = match &action {
        Create { .. } => AssetSet::empty()?,
        Rename { set_id, .. }
        | Duplicate { set_id }
        | Delete { set_id }
        | Pin { set_id }
        | Touch { set_id }
        | Cover { set_id, .. }
        | Put { set_id, .. }
        | Remove { set_id, .. }
        | Fork { set_id, .. }
        | RenameFolder { set_id, .. }
        | Detach { set_id, .. }
        | RemoveFolder { set_id, .. }
        | Sync { set_id, .. } => load(&tx, set_id)?,
    };
    if native_editor {
        s.ensure_editable(&tx)?;
    }
    let mut refresh = match &action {
        Put {
            folder_id: None, ..
        }
        | Remove {
            folder_id: None, ..
        } => Some(s.id.clone()),
        _ => None,
    };
    let mut deleted = None;
    match action {
        Create {
            name: n,
            avatar_ids,
        }
        | Rename {
            name: n,
            avatar_ids,
            ..
        } => {
            s.name = name(n)?;
            s.avatar_ids = unique(avatar_ids);
        }
        Duplicate { .. } => {
            s.id = id()?;
            s.created = 0;
            s.name = format!("{} のコピー", s.name.chars().take(115).collect::<String>());
            s.pinned = false;
            for f in &mut s.folders {
                f.id = id()?
            }
        }
        Delete { .. } => {
            for mut other in dependents(&tx, &s.id)? {
                let mut changed = false;
                for f in &mut other.folders {
                    if f.parent_id.as_ref() == Some(&s.id) {
                        f.parent_id = None;
                        f.parent_deleted = true;
                        f.base.clear();
                        changed = true
                    }
                }
                if changed {
                    other.save(&tx)?;
                    changes.push(other)
                }
            }
            tx.execute("DELETE FROM settings WHERE key=?1", [key(&s.id)])
                .sql()?;
            deleted = Some(s.id.clone());
        }
        Pin { .. } => s.pinned = !s.pinned,
        Touch { .. } => {}
        Cover { path, .. } => s.cover_path = path,
        Put {
            folder_id,
            mut entry,
            restore_at,
            only_if_missing,
            ..
        } => {
            let booth_id = entry.booth_id.clone();
            // Undo can restore a retained reference even after the product left the library.
            if restore_at.is_none()
                && !tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM products WHERE booth_id=?1)",
                        [&booth_id],
                        |r| r.get::<_, bool>(0),
                    )
                    .sql()?
            {
                return Err("追加する商品が見つかりません".into());
            }
            validate_files(&entry.files)?;
            entry.files = unique(entry.files);
            let entries = s.entries(folder_id)?;
            if only_if_missing || restore_at.is_some() {
                if entries.iter().any(|e| e.booth_id == booth_id) {
                    return Err("この商品は追加済みです".into());
                }
                entries.insert(
                    restore_at.unwrap_or(entries.len()).min(entries.len()),
                    entry,
                );
            } else {
                replace(entries, &booth_id, Some(entry));
            }
        }
        Remove {
            folder_id,
            booth_id,
            ..
        } => replace(s.entries(folder_id)?, &booth_id, None),
        Fork { parent_id, .. } => {
            if s.id == parent_id {
                return Err("自身からは取り込めません".into());
            }
            if s.folders
                .iter()
                .any(|f| f.parent_id.as_ref() == Some(&parent_id))
            {
                return Err("このセットはすでに取り込み済みです".into());
            }
            let p = load(&tx, &parent_id)?;
            if native_editor {
                p.ensure_editable(&tx)?;
                if p.entries.is_empty() {
                    return Err("派生元の直下に商品を追加してください。".into());
                }
            }
            s.folders.push(Folder {
                id: id()?,
                parent_id: Some(parent_id),
                pending: 0,
                parent_deleted: false,
                name: p.name,
                entries: p.entries.clone(),
                base: p.entries,
            });
        }
        RenameFolder {
            folder_id,
            name: value,
            ..
        } => {
            if value.trim().is_empty() {
                return Err("フォルダ名を入力してください".into());
            }
            s.folder(&folder_id)?.name = name(value)?;
        }
        Detach { folder_id, .. } => {
            let f = s.folder(&folder_id)?;
            f.parent_id = None;
            f.base.clear()
        }
        RemoveFolder { folder_id, .. } => s.folders.retain(|f| f.id != folder_id),
        Sync {
            folder_id,
            direction,
            booth_ids,
            confirm_risks,
            revision,
            ..
        } => {
            let updated = s.updated;
            let f = s.folder(&folder_id)?;
            let mut p = parent(&tx, f)?;
            if native_editor {
                p.ensure_editable(&tx)?;
            }
            if [updated, p.updated] != revision {
                return Err(STALE.into());
            }
            if booth_ids.is_empty() {
                return Err("反映する商品を選んでください".into());
            }
            for booth_id in unique(booth_ids) {
                let left = find(&p.entries, &booth_id);
                let right = find(&f.entries, &booth_id);
                if left == right {
                    return Err(STALE.into());
                }
                let (before, after) = match direction {
                    Direction::Pull => (&right, &left),
                    Direction::Push => (&left, &right),
                };
                if risk(
                    before.as_ref(),
                    after.as_ref(),
                    find(&f.base, &booth_id).as_ref(),
                ) && !confirm_risks.contains(&booth_id)
                {
                    return Err("削除または上書きする商品を個別に確認してください".into());
                }
                let chosen = match direction {
                    Direction::Pull => {
                        replace(&mut f.entries, &booth_id, left.clone());
                        left
                    }
                    Direction::Push => {
                        replace(&mut p.entries, &booth_id, right.clone());
                        right
                    }
                };
                replace(&mut f.base, &booth_id, chosen);
            }
            if matches!(direction, Direction::Push) {
                refresh = Some(p.id.clone());
                p.save(&tx)?;
                changes.push(p)
            }
        }
    }
    let id = s.id.clone();
    if deleted.is_none() {
        s.save(&tx)?;
        changes.push(s)
    }
    if let Some(root) = refresh {
        changes.extend(dependents(&tx, &root)?.into_iter().filter(|s| s.id != id));
    }
    update_pending(&tx, &mut changes)?;
    tx.commit().sql()?;
    Ok(Mutation {
        id,
        changed: changes,
        deleted,
    })
}
