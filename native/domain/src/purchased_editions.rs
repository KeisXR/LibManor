//! Purchased editions are independent of product compatibility and body ownership.
use crate::{library, model::Avatar};
use rusqlite::{Connection, params};
use std::collections::{HashMap, HashSet};

pub const TABLES: &str = "CREATE TABLE IF NOT EXISTS purchased_editions (product_id TEXT PRIMARY KEY REFERENCES products(booth_id) ON DELETE CASCADE, choice_json TEXT NOT NULL);";
pub use crate::edition_choice::Choice;
/// Values used together in a desktop snapshot. Reuse the avatars underlying
/// name resolution before the caller applies its display-only ownership mask.
pub struct EditionSnapshot {
    pub avatars: Vec<Avatar>,
    pub scopes: HashMap<String, Choice>,
    pub manual: HashMap<String, Choice>,
}

pub struct Catalog {
    avatars: Vec<Avatar>,
    /// Name keys of `avatars`, computed once: every product's variation names are looked up.
    names_index: crate::resolve::NameIndex,
    links: HashMap<String, Vec<String>>,
    unresolved: HashSet<String>,
    titles: HashMap<String, String>,
    tool_editors: HashSet<String>,
    unified_files: HashSet<String>,
    names: HashMap<String, Vec<String>>,
    pub manual: HashMap<String, Choice>,
}
fn error(e: impl std::fmt::Display) -> String {
    format!("購入した対応版を読み込めません：{e}")
}

pub fn trailing_variation(text: &str) -> Option<(&str, &str)> {
    let s = text.trim();
    if !s.ends_with(')') {
        return None;
    }
    let mut depth = 0usize;
    for (idx, ch) in s.char_indices().rev() {
        match ch {
            ')' | '）' => depth += 1,
            '(' | '（' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    if ch == '(' && idx > 0 && s.as_bytes()[idx - 1] == b' ' {
                        let base = s[..idx - 1].trim();
                        let inner = s[idx + 1..s.len() - 1].trim();
                        if !base.is_empty() && !inner.is_empty() {
                            return Some((base, inner));
                        }
                    }
                    return None;
                }
            }
            _ => {}
        }
    }
    None
}

pub fn variation_of(name: &str, title: &str) -> Option<String> {
    fn extract<'a>(name: &'a str, title: &str) -> Option<&'a str> {
        let title = title.trim();
        if title.is_empty() {
            return None;
        }
        let rest = name.trim().strip_prefix(title)?.trim();
        let inner = rest.strip_prefix('(')?.strip_suffix(')')?.trim();
        (!inner.is_empty()).then_some(inner)
    }
    if let Some(found) = extract(name, title).map(str::to_owned).or_else(|| {
        extract(
            &crate::normalize::nfkc(name),
            &crate::normalize::nfkc(title),
        )
        .map(str::to_owned)
    }) {
        return Some(found);
    }
    let (name_base, name_var) = trailing_variation(name)?;
    let (title_base, _) = trailing_variation(title)?;
    (name_base == title_base
        || crate::normalize::nfkc(name_base) == crate::normalize::nfkc(title_base))
    .then(|| name_var.to_owned())
}

fn is_full_set_label(name: &str) -> bool {
    let normalized = crate::normalize::nfkc(name)
        .to_lowercase()
        .replace([' ', '　', '-', '_'], "");
    if [
        "フルセット",
        "全対応版セット",
        "全アバターセット",
        "全対応セット",
        "fullset",
        "fullpack",
        "completeset",
        "allavatars",
    ]
    .iter()
    .any(|kw| normalized.contains(kw))
    {
        return true;
    }
    let alnum: String = normalized.chars().filter(|c| c.is_alphanumeric()).collect();
    alnum == "full"
}
impl Catalog {
    pub fn load(c: &Connection) -> Result<Self, String> {
        let avatars = library::load_avatars(c).map_err(error)?;
        let mut result = Self {
            names_index: crate::resolve::NameIndex::new(&avatars),
            avatars,
            links: HashMap::new(),
            unresolved: HashSet::new(),
            titles: HashMap::new(),
            tool_editors: HashSet::new(),
            unified_files: HashSet::new(),
            names: HashMap::new(),
            manual: HashMap::new(),
        };
        let mut stmt = c
            .prepare("SELECT product_id, avatar_id FROM product_avatars ORDER BY avatar_id")
            .map_err(error)?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(error)?
        {
            let (id, avatar) = row.map_err(error)?;
            result.links.entry(id).or_default().push(avatar);
        }
        let mut stmt = c
            .prepare("SELECT booth_id, title, unresolved_names_json != '[]', COALESCE(category = 'other' AND genre = 'tool_editor', 0) FROM products")
            .map_err(error)?;
        for row in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            })
            .map_err(error)?
        {
            let (id, title, has_unresolved, is_tool_editor) = row.map_err(error)?;
            if has_unresolved {
                result.unresolved.insert(id.clone());
            }
            if is_tool_editor {
                result.tool_editors.insert(id.clone());
            }
            result.titles.insert(id, title);
        }
        let mut stmt = c
            .prepare("SELECT booth_id, name FROM product_variations WHERE owned=1")
            .map_err(error)?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(error)?
        {
            let (id, name) = row.map_err(error)?;
            result.names.entry(id).or_default().push(name);
        }
        let mut stmt = c.prepare("SELECT i.booth_id, i.name, p.title FROM purchase_items i JOIN purchase_orders o ON o.order_id=i.order_id JOIN products p ON p.booth_id=i.booth_id WHERE COALESCE(o.gift_override,o.gift_detected)=0").map_err(error)?;
        for row in stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(error)?
        {
            let (id, name, title) = row.map_err(error)?;
            if let Some(name) = variation_of(&name, &title) {
                result.names.entry(id).or_default().push(name);
            }
        }
        for (id, title) in &result.titles {
            if let Some((_, var)) = trailing_variation(title) {
                let list = result.names.entry(id.clone()).or_default();
                if !list.iter().any(|existing| existing == var) {
                    list.push(var.to_owned());
                }
            }
        }
        let mut files_by_product: HashMap<String, Vec<String>> = HashMap::new();
        let mut stmt = c
            .prepare("SELECT booth_id, filename FROM product_files WHERE filename != ''")
            .map_err(error)?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(error)?
        {
            let (id, filename) = row.map_err(error)?;
            files_by_product.entry(id).or_default().push(filename);
        }
        for (id, files) in files_by_product {
            if !result.tool_editors.contains(&id)
                && result.links.get(&id).is_some_and(|l| l.len() > 1)
            {
                let linked = result.linked_avatars(&id);
                if crate::compat::avatar_names_in_files(&files, &linked).is_empty() {
                    result.unified_files.insert(id);
                }
            }
        }
        let mut stmt = c
            .prepare("SELECT product_id, choice_json FROM purchased_editions")
            .map_err(error)?;
        for row in stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(error)?
        {
            let (id, json) = row.map_err(error)?;
            result
                .manual
                .insert(id, serde_json::from_str(&json).map_err(error)?);
        }
        Ok(result)
    }
    fn manual_scope(&self, id: &str) -> Option<Choice> {
        self.manual.get(id).map(|choice| {
            if choice.mode == "all" {
                Choice {
                    mode: "all".into(),
                    avatar_ids: self.links.get(id).cloned().unwrap_or_default(),
                }
            } else {
                choice.clone()
            }
        })
    }

    pub fn scope(&self, id: &str) -> Choice {
        self.manual_scope(id).unwrap_or_else(|| {
            let names = self.names.get(id).map(Vec::as_slice).unwrap_or_default();
            let inferred = self.infer(id, names.iter().map(String::as_str));
            if inferred.mode != "unknown" {
                return inferred;
            }
            self.fallback_scope(id)
        })
    }

    pub fn order_scope(&self, id: &str, hint: Option<&str>, title_only: bool) -> Choice {
        if let Some(choice) = self.manual_scope(id) {
            return choice;
        }
        if let Some(hint) = hint {
            let inferred = self.infer(id, [hint]);
            if inferred.mode != "unknown" {
                return inferred;
            }
            // A color or size names no avatar; product-level facts still decide.
            if !title_only {
                return self.fallback_scope(id);
            }
        }
        if title_only {
            let fallback = self.fallback_scope(id);
            if fallback.mode != "unknown" {
                let matches_single = self.names.get(id).is_none_or(|names| {
                    names.iter().all(|name| {
                        let other = self.infer(id, [name.as_str()]);
                        other.mode == "unknown" || other.avatar_ids == fallback.avatar_ids
                    })
                });
                if matches_single {
                    return fallback;
                }
            }
        }
        Choice::unknown()
    }

    fn fallback_scope(&self, id: &str) -> Choice {
        if let Some(single) = self.single_compatible_edition(id) {
            return single;
        }
        if let Some(title) = self.titles.get(id)
            && trailing_variation(title).is_none()
        {
            let linked = self.linked_avatars(id);
            if let Some(avatar) = crate::resolve::match_title(title, &linked) {
                return Choice {
                    mode: "specific".into(),
                    avatar_ids: vec![avatar.id.clone()],
                };
            }
        }
        if self.unified_files.contains(id) {
            return Choice {
                mode: "all".into(),
                avatar_ids: self.links.get(id).cloned().unwrap_or_default(),
            };
        }
        Choice::unknown()
    }

    fn single_compatible_edition(&self, id: &str) -> Option<Choice> {
        let [avatar_id] = self.links.get(id)?.as_slice() else {
            return None;
        };
        if self.unresolved.contains(id) {
            return None;
        }
        Some(Choice {
            mode: "specific".into(),
            avatar_ids: vec![avatar_id.clone()],
        })
    }

    fn linked_avatars(&self, id: &str) -> Vec<Avatar> {
        let Some(ids) = self.links.get(id) else {
            return Vec::new();
        };
        self.avatars
            .iter()
            .filter(|a| ids.iter().any(|lid| lid == &a.id))
            .cloned()
            .collect()
    }

    /// `resolve::resolve_name` against every avatar, or only against `linked` (the product's
    /// compatible avatars, taken from `self.avatars` in the same order).
    fn resolve_label(&self, label: &str, linked: Option<&[Avatar]>) -> Option<&Avatar> {
        match linked {
            Some(linked) => self.names_index.resolve(&self.avatars, label, |avatar| {
                linked.iter().any(|other| other.id == avatar.id)
            }),
            None => self.names_index.resolve(&self.avatars, label, |_| true),
        }
    }

    fn resolve_piece(&self, piece: &str, linked: &[Avatar]) -> Option<String> {
        let piece = piece.trim();
        if piece.is_empty() {
            return None;
        }
        let stripped = piece.strip_suffix('版').map(str::trim_end);
        for candidate in [Some(piece), stripped].into_iter().flatten() {
            if !linked.is_empty()
                && let Some(avatar) = self.resolve_label(candidate, Some(linked))
            {
                return Some(avatar.id.clone());
            }
            if let Some(avatar) = self.resolve_label(candidate, None) {
                return Some(avatar.id.clone());
            }
        }
        None
    }

    fn resolve_variation_avatars(&self, id: &str, name: &str) -> Vec<String> {
        let linked = self.linked_avatars(id);
        if let Some(single) = self.resolve_piece(name, &linked) {
            return vec![single];
        }
        let pool = if linked.is_empty() {
            None
        } else {
            Some(linked.as_slice())
        };
        let mut found = Vec::new();
        for part in name.split([
            '/', '／', '&', '＆', '・', '･', ',', '、', '+', '＋', '(', ')', '（', '）', '[', ']',
            '【', '】', '✿', '💭', '-',
        ]) {
            let part = part.trim().trim_end_matches('版').trim_end();
            if let Some(avatar) = self.resolve_label(part, pool) {
                found.push(avatar.id.clone());
            }
        }
        if !found.is_empty() {
            return found;
        }
        // Free-text search only among the product's own compatible avatars.
        if !linked.is_empty() {
            for dname in crate::resolve::known_names_in(name, &linked) {
                if let Some(avatar) = linked.iter().find(|a| a.display_name == dname) {
                    found.push(avatar.id.clone());
                }
            }
        }
        found
    }

    fn infer<'a>(&self, id: &str, names: impl IntoIterator<Item = &'a str>) -> Choice {
        let mut ids = Vec::new();

        for name in names {
            let resolved = self.resolve_variation_avatars(id, name);
            if !resolved.is_empty() {
                ids.extend(resolved);
                continue;
            }
            if is_full_set_label(name) {
                return Choice {
                    mode: "all".into(),
                    avatar_ids: self.links.get(id).cloned().unwrap_or_default(),
                };
            }
        }
        ids.sort();
        ids.dedup();
        // Unresolved options (e.g. colors) are not evidence of an avatar edition.
        if ids.is_empty() {
            Choice::unknown()
        } else {
            Choice {
                mode: "specific".into(),
                avatar_ids: ids,
            }
        }
    }
    pub fn into_snapshot(self) -> EditionSnapshot {
        EditionSnapshot {
            scopes: self.scopes(),
            manual: self.manual,
            avatars: self.avatars,
        }
    }

    pub fn scopes(&self) -> HashMap<String, Choice> {
        let mut scopes = HashMap::new();
        for id in self
            .links
            .keys()
            .chain(self.names.keys())
            .chain(self.manual.keys())
        {
            // A linked product may have both an order and an override.
            if !scopes.contains_key(id) {
                scopes.insert(id.clone(), self.scope(id));
            }
        }
        scopes
    }
}
pub fn save(c: &Connection, id: &str, choice: &Choice) -> Result<(), String> {
    let mut choice = choice.clone();
    choice.avatar_ids.sort();
    choice.avatar_ids.dedup();
    if !["auto", "all", "specific", "unknown"].contains(&choice.mode.as_str()) {
        return Err("購入した対応版の指定が不正です".into());
    }
    if choice.mode != "specific" && !choice.avatar_ids.is_empty() {
        return Err("アバターは個別の対応版で指定してください".into());
    }
    if choice.mode == "specific" && choice.avatar_ids.is_empty() {
        return Err("購入した対応版を選んでください".into());
    }
    for avatar in &choice.avatar_ids {
        if !c
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM avatars WHERE id=?1)",
                [avatar],
                |r| r.get::<_, bool>(0),
            )
            .map_err(error)?
        {
            return Err("対応版のアバターが見つかりません".into());
        }
    }
    if choice.mode == "auto" {
        c.execute("DELETE FROM purchased_editions WHERE product_id=?1", [id])
            .map_err(error)?;
    } else {
        c.execute("INSERT INTO purchased_editions VALUES (?1,?2) ON CONFLICT(product_id) DO UPDATE SET choice_json=excluded.choice_json", params![id, serde_json::to_string(&choice).map_err(error)?]).map_err(error)?;
    }
    Ok(())
}

/// Move persisted references together with the avatar's compatibility links and deletion.
pub fn merge_avatar(
    tx: &rusqlite::Transaction<'_>,
    from_id: &str,
    into_id: &str,
) -> Result<(), String> {
    let rows = {
        let mut statement = tx
            .prepare("SELECT product_id, choice_json FROM purchased_editions")
            .map_err(error)?;
        let rows = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(error)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(error)?
    };
    // A purchase reference can exist without a current compatibility link to the source.
    for (product_id, json) in rows {
        let mut choice: Choice = serde_json::from_str(&json).map_err(error)?;
        if choice.mode != "specific" || !choice.avatar_ids.iter().any(|id| id == from_id) {
            continue;
        }
        for id in &mut choice.avatar_ids {
            if id == from_id {
                *id = into_id.to_string();
            }
        }
        // save validates the destination and removes duplicate editions after the replacement.
        save(tx, &product_id, &choice)?;
    }
    Ok(())
}
