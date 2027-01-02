//! Shared dictionary initialization and catalog matching. The caller supplies
//! the bundled data and owns the startup transaction.
use crate::library::{load_avatars, parse_list};
use crate::schema::Sql;
use crate::storage::{set_setting, setting};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};

pub fn base_body_exists(connection: &Connection, id: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM base_bodies WHERE id = ?1)",
            params![id],
            |row| row.get::<_, bool>(0),
        )
        .sql()
}

pub fn avatar_exists(connection: &Connection, id: &str) -> Result<bool, String> {
    let count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM avatars WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .sql()?;
    Ok(count > 0)
}

pub fn to_json(values: &[String]) -> Result<String, String> {
    serde_json::to_string(values).map_err(|err| err.to_string())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedFile {
    /// Highest base-body revision. Raise it when a seed adds a base-body group.
    #[serde(default = "first_seed_revision")]
    pub revision: u32,
    pub base_bodies: Vec<SeedBody>,
    pub avatars: Vec<SeedAvatar>,
}

fn first_seed_revision() -> u32 {
    1
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedBody {
    pub id: String,
    pub display_name: String,
    pub note: String,
    /// Seed revision that added this group; existing libraries receive it once.
    #[serde(default = "first_seed_revision")]
    pub revision: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeedAvatar {
    pub id: String,
    pub display_name: String,
    pub base_body: Option<String>,
    pub aliases: Vec<String>,
    /// Booth item of the avatar, matching the bundled もちふぃった～ catalog.
    #[serde(default)]
    pub booth_id: Option<String>,
    /// Seed revision that added this avatar. An avatar added to an older group
    /// reaches existing libraries once, like a new group.
    #[serde(default = "first_seed_revision")]
    pub revision: u32,
}

/// Apply each revision once. Opening with an older build must never lower
/// the watermark or a later upgrade could restore a deleted group.
pub fn initialize_seed(connection: &Connection, seed: &SeedFile) -> Result<u32, String> {
    let mut seeded = 0;
    if setting(connection, "initialized")?.as_deref() != Some("1") {
        merge_seed(connection, seed, 0)?;
        set_setting(connection, "initialized", "1")?;
    } else {
        // Existing libraries get base-body groups added by a newer seed once.
        // Older groups are not merged again, so rows the user deleted stay gone.
        let stored = setting(connection, "seed_revision")?
            .and_then(|value| value.parse::<u32>().ok())
            .unwrap_or(1);
        if stored >= seed.revision {
            return Ok(0);
        }
        seeded = merge_seed(connection, seed, stored)?.inserted;
    }
    set_setting(connection, "seed_revision", &seed.revision.to_string())?;
    Ok(seeded)
}

pub struct SeedMerge {
    /// New avatar rows.
    pub inserted: u32,
    /// Existing avatars that received the base body of a group added now.
    pub filled: u32,
}

/// Adds seed rows that are missing. Only base bodies with a revision above
/// `after` are considered, together with the avatars that belong to them,
/// plus avatars whose own revision is above `after` (`after = 0` merges
/// everything). Such an avatar joins its older group only when that group is
/// still in the library.
///
/// An avatar already in the library, found by id, by its catalog Booth id or
/// by one unambiguous name, is not inserted again. It gets the seed base body
/// only when its base body is empty and the group was inserted by this call,
/// so a base body the user cleared on an existing group stays cleared.
pub fn merge_seed(
    connection: &Connection,
    seed: &SeedFile,
    after: u32,
) -> Result<SeedMerge, String> {
    let mut inserted_bodies: HashSet<String> = HashSet::new();
    let mut considered: HashSet<String> = HashSet::new();
    for body in &seed.base_bodies {
        if body.revision <= after {
            continue;
        }
        considered.insert(body.id.clone());
        let rows = connection
            .execute(
                "INSERT OR IGNORE INTO base_bodies (id, display_name, note) VALUES (?1, ?2, ?3)",
                params![body.id, body.display_name, body.note],
            )
            .sql()?;
        if rows > 0 {
            inserted_bodies.insert(body.id.clone());
        }
    }
    let mut merged = SeedMerge {
        inserted: 0,
        filled: 0,
    };
    for avatar in &seed.avatars {
        let seed_body = avatar.base_body.as_deref().filter(|body| !body.is_empty());
        let new_avatar = after > 0 && avatar.revision > after;
        let in_scope = match seed_body {
            Some(body) => considered.contains(body) || new_avatar,
            None => after == 0 || new_avatar,
        };
        if !in_scope {
            continue;
        }
        // A new avatar in an older group joins it only if the user kept that group.
        let joins_kept_group = match seed_body {
            Some(body) if !considered.contains(body) => base_body_exists(connection, body)?,
            _ => false,
        };
        let body = seed_body.filter(|body| considered.contains(*body) || joins_kept_group);
        let existing = match existing_seed_avatar(connection, avatar)? {
            SeedMatch::Found(id) => Some(id),
            SeedMatch::Ambiguous => continue,
            SeedMatch::Missing => None,
        };
        if let Some(id) = existing {
            if let Some(body) =
                body.filter(|body| inserted_bodies.contains(*body) || joins_kept_group)
            {
                let rows = connection
                    .execute(
                        "UPDATE avatars SET base_body = ?1
                         WHERE id = ?2 AND (base_body IS NULL OR base_body = '')",
                        params![body, id],
                    )
                    .sql()?;
                merged.filled += rows as u32;
            }
            continue;
        }
        let rows = connection
            .execute(
                "INSERT OR IGNORE INTO avatars (id, display_name, base_body, aliases_json, is_builtin, notes)
                 VALUES (?1, ?2, ?3, ?4, 1, '')",
                params![avatar.id, avatar.display_name, body, to_json(&avatar.aliases)?],
            )
            .sql()?;
        merged.inserted += rows as u32;
        if let Some(booth_id) = avatar.booth_id.as_deref().filter(|id| !id.is_empty())
            && rows > 0
            && avatar_id_for_booth(connection, booth_id)?.is_none()
        {
            bind_booth(connection, &avatar.id, booth_id)?;
        }
    }
    Ok(merged)
}

enum SeedMatch {
    Found(String),
    Missing,
    Ambiguous,
}

fn existing_seed_avatar(connection: &Connection, avatar: &SeedAvatar) -> Result<SeedMatch, String> {
    if avatar_exists(connection, &avatar.id)? {
        return Ok(SeedMatch::Found(avatar.id.clone()));
    }
    if let Some(booth_id) = avatar.booth_id.as_deref().filter(|id| !id.is_empty())
        && let Some(id) = avatar_id_for_booth(connection, booth_id)?
    {
        return Ok(SeedMatch::Found(id));
    }
    let keys: HashSet<String> = std::iter::once(&avatar.display_name)
        .chain(avatar.aliases.iter())
        .map(|name| crate::normalize::normalize_label(name))
        .filter(|key| !key.is_empty())
        .collect();
    let booth = avatar.booth_id.as_deref().filter(|id| !id.is_empty());
    let mut hits: Vec<String> = Vec::new();
    for other in load_avatars(connection).sql()? {
        // Same name but already tied to another Booth item: a different avatar.
        if booth.is_some() && bound_to_any_booth(connection, &other.id)? {
            continue;
        }
        let hit = std::iter::once(&other.display_name)
            .chain(other.aliases.iter())
            .any(|name| keys.contains(&crate::normalize::normalize_label(name)));
        if hit && !hits.contains(&other.id) {
            hits.push(other.id);
        }
    }
    Ok(match hits.len() {
        0 => SeedMatch::Missing,
        1 => {
            let id = hits.remove(0);
            if let Some(booth_id) = booth {
                bind_booth(connection, &id, booth_id)?;
            }
            SeedMatch::Found(id)
        }
        _ => SeedMatch::Ambiguous,
    })
}

fn bound_to_any_booth(connection: &Connection, avatar_id: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM avatar_sources WHERE avatar_id = ?1)",
            params![avatar_id],
            |row| row.get(0),
        )
        .sql()
}

/// Bundled data may add entries but cannot replace metadata from a later download.
pub fn merge_catalog(
    connection: &Connection,
    parsed: &crate::catalog::ParsedCatalog,
) -> Result<u32, String> {
    let added = merge_catalog_entries(connection, &parsed.entries)?;
    if setting(connection, "catalog_fetched")?.is_none() {
        record_catalog(
            connection,
            &parsed.fetched_on,
            &parsed.upstream_updated,
            parsed.entries.len(),
        )?;
    }
    Ok(added)
}

pub fn refresh_catalog(
    connection: &Connection,
    parsed: &crate::catalog::ParsedCatalog,
    fetched: &str,
) -> Result<(u32, String), String> {
    let added = merge_catalog_entries(connection, &parsed.entries)?;
    let upstream = if parsed.upstream_updated.is_empty() {
        setting(connection, "catalog_upstream")?.unwrap_or_default()
    } else {
        parsed.upstream_updated.clone()
    };
    record_catalog(connection, fetched, &upstream, parsed.entries.len())?;
    Ok((added, upstream))
}

fn record_catalog(
    connection: &Connection,
    fetched: &str,
    upstream: &str,
    count: usize,
) -> Result<(), String> {
    set_setting(connection, "catalog_fetched", fetched)?;
    set_setting(connection, "catalog_upstream", upstream)?;
    set_setting(connection, "catalog_count", &count.to_string())
}

fn merge_catalog_entries(
    connection: &Connection,
    entries: &[crate::catalog::CatalogEntry],
) -> Result<u32, String> {
    let avatars = load_avatars(connection).sql()?;
    let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
    for avatar in &avatars {
        for name in std::iter::once(&avatar.display_name).chain(avatar.aliases.iter()) {
            by_name
                .entry(crate::normalize::normalize_label(name))
                .or_default()
                .push(avatar.id.clone());
        }
    }
    let mut added = 0u32;
    for entry in entries {
        if let Some(existing) = avatar_id_for_booth(connection, &entry.booth_id)? {
            remember_catalog_alias(connection, &existing, entry)?;
            continue;
        }
        let key = crate::normalize::normalize_label(&entry.display_name);
        let hits = by_name.get(&key).cloned().unwrap_or_default();
        let mut unique: Vec<String> = hits;
        unique.sort();
        unique.dedup();
        if unique.len() == 1 && booth_count(connection, &unique[0])? == 0 {
            bind_booth(connection, &unique[0], &entry.booth_id)?;
            remember_catalog_alias(connection, &unique[0], entry)?;
            if avatar_notes(connection, &unique[0])?.trim().is_empty() {
                connection
                    .execute(
                        "UPDATE avatars SET notes = ?1 WHERE id = ?2",
                        params![crate::catalog::catalog_note(entry), unique[0]],
                    )
                    .sql()?;
            }
            continue;
        }
        let id = format!("mf-{}", entry.booth_id);
        let inserted = connection
            .execute(
                "INSERT OR IGNORE INTO avatars (id, display_name, base_body, aliases_json, is_builtin, notes)
                 VALUES (?1, ?2, NULL, ?3, 1, ?4)",
                params![
                    id,
                    entry.display_name,
                    to_json(&entry.aliases)?,
                    crate::catalog::catalog_note(entry)
                ],
            )
            .sql()?;
        bind_booth(connection, &id, &entry.booth_id)?;
        by_name.entry(key).or_default().push(id.clone());
        for alias in &entry.aliases {
            by_name
                .entry(crate::normalize::normalize_label(alias))
                .or_default()
                .push(id.clone());
        }
        if inserted > 0 {
            added += 1;
        }
    }
    Ok(added)
}

fn remember_catalog_alias(
    connection: &Connection,
    avatar_id: &str,
    entry: &crate::catalog::CatalogEntry,
) -> Result<(), String> {
    let mut aliases = avatar_aliases(connection, avatar_id)?;
    for alias in std::iter::once(&entry.display_name).chain(entry.aliases.iter()) {
        if alias.is_empty() || aliases.iter().any(|existing| existing == alias) {
            continue;
        }
        let display = avatar_display(connection, avatar_id)?;
        if alias == &display {
            continue;
        }
        aliases.push(alias.clone());
    }
    aliases.truncate(32);
    connection
        .execute(
            "UPDATE avatars SET aliases_json = ?1 WHERE id = ?2",
            params![to_json(&aliases)?, avatar_id],
        )
        .sql()?;
    Ok(())
}

fn bind_booth(connection: &Connection, avatar_id: &str, booth_id: &str) -> Result<(), String> {
    connection
        .execute(
            "INSERT OR IGNORE INTO avatar_sources (booth_id, avatar_id) VALUES (?1, ?2)",
            params![booth_id, avatar_id],
        )
        .sql()?;
    Ok(())
}

pub fn avatar_id_for_booth(
    connection: &Connection,
    booth_id: &str,
) -> Result<Option<String>, String> {
    connection
        .query_row(
            "SELECT avatar_id FROM avatar_sources WHERE booth_id = ?1",
            params![booth_id],
            |row| row.get(0),
        )
        .optional()
        .sql()
}

fn booth_count(connection: &Connection, avatar_id: &str) -> Result<i64, String> {
    connection
        .query_row(
            "SELECT COUNT(*) FROM avatar_sources WHERE avatar_id = ?1",
            params![avatar_id],
            |row| row.get(0),
        )
        .sql()
}

pub fn avatar_display(connection: &Connection, id: &str) -> Result<String, String> {
    connection
        .query_row(
            "SELECT display_name FROM avatars WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .sql()
}

pub fn avatar_aliases(connection: &Connection, id: &str) -> Result<Vec<String>, String> {
    let json: String = connection
        .query_row(
            "SELECT aliases_json FROM avatars WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .sql()?;
    Ok(parse_list(&json))
}

fn avatar_notes(connection: &Connection, id: &str) -> Result<String, String> {
    connection
        .query_row(
            "SELECT notes FROM avatars WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .sql()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{CatalogEntry, ParsedCatalog};
    use crate::schema::initialize;

    #[test]
    fn an_older_bundle_cannot_replay_deleted_groups_on_the_next_upgrade() {
        let mut db = Connection::open_in_memory().unwrap();
        let mut seed: SeedFile = serde_json::from_str(
            r#"{
            "revision":2,
            "baseBodies":[{"id":"g","displayName":"Group","note":"","revision":2}],
            "avatars":[{"id":"a","displayName":"A","baseBody":"g","aliases":[],"revision":2}]
        }"#,
        )
        .unwrap();
        initialize(&mut db, false, |tx| initialize_seed(tx, &seed)).unwrap();
        assert!(avatar_exists(&db, "a").unwrap());
        db.execute_batch("DELETE FROM avatars; DELETE FROM base_bodies;")
            .unwrap();
        let old: SeedFile = serde_json::from_str(r#"{"baseBodies":[],"avatars":[]}"#).unwrap();
        for bundle in [&old, &seed] {
            assert_eq!(
                initialize(&mut db, false, |tx| initialize_seed(tx, bundle)).unwrap(),
                0
            );
            assert_eq!(setting(&db, "seed_revision").unwrap().as_deref(), Some("2"));
            assert!(!base_body_exists(&db, "g").unwrap());
            assert!(!avatar_exists(&db, "a").unwrap());
        }
        seed.revision = 3;
        seed.avatars.push(SeedAvatar {
            id: "b".into(),
            display_name: "B".into(),
            base_body: Some("g".into()),
            aliases: vec![],
            booth_id: None,
            revision: 3,
        });
        assert_eq!(
            initialize(&mut db, false, |tx| initialize_seed(tx, &seed)).unwrap(),
            1
        );
        assert_eq!(load_avatars(&db).unwrap()[0].base_body, None);
        assert!(!base_body_exists(&db, "g").unwrap());
    }

    #[test]
    fn bundled_catalog_and_refresh_share_bindings_and_preserve_user_edits() {
        let mut db = Connection::open_in_memory().unwrap();
        let mut catalog = ParsedCatalog {
            fetched_on: "old".into(),
            upstream_updated: "source".into(),
            entries: vec![CatalogEntry {
                booth_id: "123".into(),
                display_name: "Original".into(),
                aliases: vec![],
                author: String::new(),
                shop: String::new(),
                body_base: String::new(),
            }],
        };
        assert_eq!(
            initialize(&mut db, false, |tx| merge_catalog(tx, &catalog)).unwrap(),
            1
        );
        db.execute("UPDATE avatars SET display_name='Edited', notes='Mine'", [])
            .unwrap();
        catalog.upstream_updated.clear();
        catalog.entries[0].display_name = "New".into();
        assert_eq!(
            refresh_catalog(&db, &catalog, "today").unwrap(),
            (0, "source".into())
        );
        assert_eq!(
            initialize(&mut db, false, |tx| merge_catalog(tx, &catalog)).unwrap(),
            0
        );
        let id = avatar_id_for_booth(&db, "123").unwrap().unwrap();
        assert_eq!(avatar_display(&db, &id).unwrap(), "Edited");
        assert_eq!(avatar_notes(&db, &id).unwrap(), "Mine");
        assert_eq!(avatar_aliases(&db, &id).unwrap(), ["New"]);
        assert_eq!(
            setting(&db, "catalog_fetched").unwrap().as_deref(),
            Some("today")
        );
        assert_eq!(
            setting(&db, "catalog_upstream").unwrap().as_deref(),
            Some("source")
        );
    }
}
