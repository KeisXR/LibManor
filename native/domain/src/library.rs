//! Read catalog records from an initialized library. The caller owns the
//! transaction, exclusion policy for individual lookups and display settings.
use crate::model::{Avatar, BaseBody, Category, Link, LocalFile, Product};
use rusqlite::{Connection, OptionalExtension, params};

pub fn product_by_id(connection: &Connection, booth_id: &str) -> rusqlite::Result<Option<Product>> {
    connection
        .query_row(
            &format!("{PRODUCT_SELECT} WHERE booth_id = ?1"),
            params![booth_id],
            map_product,
        )
        .optional()
}

pub fn load_products(connection: &Connection) -> rusqlite::Result<Vec<Product>> {
    let mut statement = connection.prepare(&format!(
        "{PRODUCT_SELECT} WHERE booth_id NOT IN (SELECT booth_id FROM product_exclusions)"
    ))?;
    let rows = statement.query_map([], map_product)?;
    rows.collect::<Result<Vec<_>, _>>()
}

pub fn load_avatars(connection: &Connection) -> rusqlite::Result<Vec<Avatar>> {
    let mut statement = connection
        .prepare(
            "SELECT id, display_name, base_body, aliases_json, is_builtin, owned, notes, hero_image_path FROM avatars",
        )?;
    let rows = statement.query_map([], |row| {
        let aliases: String = row.get(3)?;
        Ok(Avatar {
            id: row.get(0)?,
            display_name: row.get(1)?,
            base_body: row.get(2)?,
            aliases: parse_list(&aliases),
            is_builtin: row.get::<_, i64>(4)? != 0,
            owned: row.get::<_, i64>(5)? != 0,
            notes: row.get(6)?,
            hero_image_path: row.get(7)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>()
}

pub fn load_bases(connection: &Connection) -> rusqlite::Result<Vec<BaseBody>> {
    let mut statement = connection.prepare("SELECT id, display_name, note FROM base_bodies")?;
    let rows = statement.query_map([], |row| {
        Ok(BaseBody {
            id: row.get(0)?,
            display_name: row.get(1)?,
            note: row.get(2)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>()
}

pub fn load_links(connection: &Connection) -> rusqlite::Result<Vec<Link>> {
    let mut statement =
        connection.prepare("SELECT product_id, avatar_id, source FROM product_avatars")?;
    let rows = statement.query_map([], |row| {
        Ok(Link {
            product_id: row.get(0)?,
            avatar_id: row.get(1)?,
            source: row.get(2)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>()
}

pub fn load_files(connection: &Connection) -> rusqlite::Result<Vec<LocalFile>> {
    let mut statement = connection
        .prepare(
            "SELECT path, filename, is_dir, size, linked_product_id, candidate_product_id, match_score, link_source
             FROM local_files",
        )?;
    let rows = statement.query_map([], |row| {
        let size: i64 = row.get(3)?;
        Ok(LocalFile {
            path: row.get(0)?,
            filename: row.get(1)?,
            is_dir: row.get::<_, i64>(2)? != 0,
            size: size.max(0) as u64,
            linked_product_id: row.get(4)?,
            candidate_product_id: row.get(5)?,
            match_score: row.get(6)?,
            link_source: row.get(7)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>()
}

const PRODUCT_SELECT: &str = "
SELECT booth_id, title, shop, description_snippet, url, thumbnail_url, thumbnail_path,
       category, category_locked, genre, genre_locked, compatible_avatars_json, unresolved_names_json,
       is_generic, confidence, links_locked, user_confirmed, needs_review,
       imported_at, updated_at, extracted_at
FROM products
";

fn map_product(row: &rusqlite::Row<'_>) -> rusqlite::Result<Product> {
    let category: Option<String> = row.get(7)?;
    let compatible: String = row.get(11)?;
    let unresolved: String = row.get(12)?;
    Ok(Product {
        booth_id: row.get(0)?,
        title: row.get(1)?,
        shop: row.get(2)?,
        description_snippet: row.get(3)?,
        url: row.get(4)?,
        thumbnail_url: row.get(5)?,
        thumbnail_path: row.get(6)?,
        category: category.as_deref().and_then(Category::parse),
        category_locked: row.get::<_, i64>(8)? != 0,
        genre: row.get(9)?,
        genre_locked: row.get::<_, i64>(10)? != 0,
        compatible_avatars: parse_list(&compatible),
        unresolved_names: parse_list(&unresolved),
        is_generic: row.get::<_, i64>(13)? != 0,
        confidence: row.get(14)?,
        links_locked: row.get::<_, i64>(15)? != 0,
        user_confirmed: row.get::<_, i64>(16)? != 0,
        needs_review: row.get::<_, i64>(17)? != 0,
        imported_at: row.get(18)?,
        updated_at: row.get(19)?,
        extracted_at: row.get(20)?,
    })
}

pub fn parse_list(value: &str) -> Vec<String> {
    serde_json::from_str(value).unwrap_or_default()
}
