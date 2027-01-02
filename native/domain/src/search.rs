//! Library search. The cards on the search page carry only the first 500 characters of a
//! description, so matching runs here over the stored text: title, shop, the whole
//! description (up to the 8000 characters the import keeps), the genre label and the BOOTH id.
//! Tokens are split on whitespace, lower-cased, and every token must appear (AND), like the
//! page's own filter in `src/searchUtils.ts`. Excluded products are not searched.

use crate::asset_sets;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
use unicode_normalization::{IsNormalized, UnicodeNormalization, is_nfkc_quick};

fn tokens(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

fn genre_label(genre: Option<&str>) -> &'static str {
    let Some(genre) = genre else { return "" };
    crate::genre::ASSET_GENRES
        .iter()
        .chain(crate::genre::WORLD_GENRES.iter())
        .find(|(key, _)| *key == genre)
        .map(|(_, label)| *label)
        .unwrap_or("")
}

fn matches(fields: &[&str], tokens: &[String]) -> bool {
    // Joined with a newline so that a token cannot run across two fields.
    let haystack = fields.join("\n").to_lowercase();
    tokens.iter().all(|token| haystack.contains(token.as_str()))
}

/// BOOTH ids of the products whose stored text holds every token. An empty query matches nothing.
pub fn product_ids(connection: &Connection, query: &str) -> Result<Vec<String>, String> {
    let tokens = tokens(query);
    if tokens.is_empty() {
        return Ok(Vec::new());
    }
    let mut statement = connection
        .prepare(
            "SELECT booth_id, title, shop, description_snippet, genre FROM products
             WHERE booth_id NOT IN (SELECT booth_id FROM product_exclusions)
             ORDER BY booth_id",
        )
        .map_err(|err| format!("検索できません: {err}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|err| format!("検索できません: {err}"))?;
    let mut found = Vec::new();
    for row in rows {
        let (booth_id, title, shop, description, genre) =
            row.map_err(|err| format!("検索できません: {err}"))?;
        let label = genre_label(genre.as_deref());
        if matches(&[&title, &shop, &description, label, &booth_id], &tokens) {
            found.push(booth_id);
        }
    }
    Ok(found)
}

const ERROR: &str = "商品説明とセットの詳細を検索できません。ライブラリを再読み込みしてください。";

#[derive(Default, Serialize)]
pub struct Matches {
    descriptions: Vec<String>,
    folders: Vec<String>,
    files: Vec<String>,
}

fn fold(value: &str) -> String {
    // Match src/searchUtils.ts and Workspace.Fold, including half-width kana.
    // Most long descriptions are already normalized. Skip decomposition for
    // those, but always normalize a Maybe (e.g. a combining dakuten).
    let normalized;
    let text = if is_nfkc_quick(value.chars()) == IsNormalized::Yes {
        value
    } else {
        normalized = value.nfkc().collect::<String>();
        &normalized
    };
    let lower = text.to_lowercase();
    if !lower.contains(|c| ('ぁ'..='ゖ').contains(&c)) {
        return lower;
    }
    lower
        .chars()
        .map(|c| match c {
            'ぁ'..='ゖ' => char::from_u32(c as u32 + 0x60).unwrap_or(c),
            _ => c,
        })
        .collect()
}

/// On-demand matches for fields deliberately omitted from the native catalog.
/// One group per token lets the client combine e.g. a file name and a word
/// late in a description. Neither descriptions nor file paths leave the host.
pub fn desktop_matches(root: &Path, query: &str) -> Result<Vec<Matches>, String> {
    let tokens = fold(query)
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    if tokens.is_empty() {
        return Ok(Vec::new());
    }
    // A separate read transaction avoids blocking extension writes on AppState.db
    // while normalizing large descriptions. The path is never supplied by the UI.
    let mut conn = Connection::open_with_flags(
        root.join("library.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| ERROR)?;
    let tx = conn.transaction().map_err(|_| ERROR)?;
    let mut hits: Vec<_> = tokens.iter().map(|_| Matches::default()).collect();
    let mut visible = HashSet::new();
    {
        let mut stmt = tx
            .prepare(
                "SELECT booth_id, coalesce(description_snippet, '') FROM products
             WHERE coalesce(category,'') <> 'avatar'
               AND booth_id NOT IN (SELECT booth_id FROM product_exclusions)",
            )
            .map_err(|_| ERROR)?;
        let mut rows = stmt.query([]).map_err(|_| ERROR)?;
        while let Some(row) = rows.next().map_err(|_| ERROR)? {
            let id: String = row.get(0).map_err(|_| ERROR)?;
            let value = row
                .get_ref(1)
                .map_err(|_| ERROR)?
                .as_str()
                .map_err(|_| ERROR)?;
            if !value.is_empty() {
                let text = fold(value);
                for (token, result) in tokens.iter().zip(&mut hits) {
                    if text.contains(token) {
                        result.descriptions.push(id.clone());
                    }
                }
            }
            visible.insert(id);
        }
    }
    let sets = asset_sets::list(&tx).map_err(|_| ERROR)?;
    let names: HashMap<_, _> = sets
        .iter()
        .map(|s| (s.id.as_str(), s.name.as_str()))
        .collect();
    for set in &sets {
        let folders = set
            .folder_labels()
            .flat_map(|(name, parent)| {
                std::iter::once(name).chain(parent.and_then(|id| names.get(id).copied()))
            })
            .collect::<Vec<_>>();
        let files = set
            .aggregated_entries()
            .into_iter()
            .filter(|entry| visible.contains(&entry.booth_id))
            .flat_map(|entry| entry.files)
            .collect::<Vec<_>>();
        let folders = fold(&folders.join("\n"));
        let files = fold(&files.join("\n"));
        for (token, result) in tokens.iter().zip(&mut hits) {
            if folders.contains(token) {
                result.folders.push(set.id.clone());
            }
            if files.contains(token) {
                result.files.push(set.id.clone());
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn database(root: &Path) -> Connection {
        let mut db = Connection::open(root.join("library.sqlite")).unwrap();
        crate::schema::initialize(&mut db, false, |_| Ok(())).unwrap();
        db
    }

    #[test]
    fn whole_descriptions_are_searched_with_and_tokens() {
        let directory = tempfile::tempdir().unwrap();
        let connection = database(directory.path());
        // The searched word sits after the 500 characters a card shows.
        let long = format!("{}末尾の対応表記 ライム", "あ".repeat(600));
        connection
            .execute(
                "INSERT INTO products (booth_id, title, shop, description_snippet, genre, imported_at, updated_at)
                 VALUES ('100001', 'Sample Outfit', 'Shop', ?1, 'outfit', 't', 't'),
                        ('100002', '別の服', 'Shop', '短い説明', 'hair', 't', 't'),
                        ('100003', '除外した服', 'Shop', 'ライム', NULL, 't', 't')",
                [long],
            )
            .unwrap();
        connection
            .execute(
                "INSERT INTO product_exclusions (booth_id, excluded_at) VALUES ('100003', 't')",
                [],
            )
            .unwrap();
        assert_eq!(product_ids(&connection, "ライム").unwrap(), ["100001"]);
        assert_eq!(
            product_ids(&connection, "sample  ライム").unwrap(),
            ["100001"]
        );
        assert_eq!(
            product_ids(&connection, "SHOP").unwrap(),
            ["100001", "100002"]
        );
        assert_eq!(
            product_ids(&connection, "髪型").unwrap(),
            ["100002"],
            "genre label"
        );
        assert_eq!(product_ids(&connection, "100002").unwrap(), ["100002"]);
        assert!(product_ids(&connection, "ライム 短い").unwrap().is_empty());
        assert!(product_ids(&connection, "   ").unwrap().is_empty());
        // A token never spans two fields.
        assert!(!matches(&["ab", "cd"], &tokens("bc")));
        // Full-width spaces separate tokens too.
        assert_eq!(tokens("ライム\u{3000}衣装"), ["ライム", "衣装"]);
    }

    #[test]
    fn normalization_preserves_word_boundaries_and_composes_marks() {
        for text in ["らいむ ぎ", "ﾗｲﾑ　ｷﾞ", "ライム ギ", "ﾗｲﾑ ギ"] {
            assert_eq!(fold(text), "ライム ギ");
        }
        assert_eq!(fold("Sample　ABC１２"), "sample abc12");
    }

    #[test]
    fn no_database_created_on_missing_or_empty_query() {
        let dir = tempfile::tempdir().unwrap();
        assert!(desktop_matches(dir.path(), "  ").unwrap().is_empty());
        assert_eq!(
            desktop_matches(dir.path(), "服").err().as_deref(),
            Some(ERROR)
        );
        assert!(!dir.path().join("library.sqlite").exists());
    }

    fn lookup(root: &Path, query: &str) -> serde_json::Value {
        serde_json::to_value(desktop_matches(root, query).unwrap()).unwrap()
    }

    #[test]
    fn returns_only_ids_for_each_term_and_current_entries() {
        let dir = tempfile::tempdir().unwrap();
        let db = database(dir.path());
        let long = format!("{}末尾のＳａｍｐｌｅ　らいむ", "あ".repeat(650));
        db.execute(
            "INSERT INTO products (booth_id,title,description_snippet,imported_at,updated_at)
            VALUES ('120001','A',?1,'t','t'),('120002','B',?1,'t','t')",
            [&long],
        )
        .unwrap();
        db.execute(
            "INSERT INTO product_exclusions(booth_id,excluded_at) VALUES('120002','t')",
            [],
        )
        .unwrap();
        let entry = json!({"boothId":"120001","files":["衣装.zip"]});
        let document = json!({
            "id":"trial","name":"外出","avatarIds":[],"pinned":false,"updated":1,
            "entries":[{"boothId":"120002","files":["除外.zip"]}],
            "folders":[{"id":"f","name":"夏服","parentId":null,"entries":[entry],
                "base":[{"boothId":"120001","files":["過去.zip"]}]}]
        });
        db.execute(
            "INSERT INTO settings(key,value) VALUES('asset-set.v1:trial',?1)",
            [document.to_string()],
        )
        .unwrap();
        // React and MCP use lowercase matching only. Keep the additional
        // width and kana folding local to the WinUI result groups.
        assert_eq!(product_ids(&db, "ＳＡＭＰＬＥ らいむ").unwrap(), ["120001"]);
        assert!(product_ids(&db, "sample").unwrap().is_empty());
        assert!(product_ids(&db, "ﾗｲﾑ").unwrap().is_empty());
        let hits = lookup(dir.path(), "sample　ﾗｲﾑ 夏服 衣装.zip 過去 除外");
        assert_eq!(hits[0]["descriptions"], json!(["120001"]));
        assert_eq!(hits[1]["descriptions"], json!(["120001"]));
        assert_eq!(hits[2]["folders"], json!(["trial"]));
        assert_eq!(hits[3]["files"], json!(["trial"]));
        assert_eq!(hits[4]["files"], json!([]));
        assert_eq!(hits[5]["files"], json!([]));
        assert!(!hits.to_string().contains("末尾"));
        assert_eq!(lookup(dir.path(), "　"), json!([]));
    }
}
