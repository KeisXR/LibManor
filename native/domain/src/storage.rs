//! Database access for shared documents. Keep driver details out of UI errors.
use rusqlite::{Connection, OptionalExtension};

pub const SHOW_ADULT_IMAGES: &str = "show_adult_images";

pub fn show_adult_images(connection: &Connection) -> Result<bool, String> {
    Ok(setting(connection, SHOW_ADULT_IMAGES)?.as_deref() == Some("1"))
}

pub trait Sql<T> {
    fn sql(self) -> Result<T, String>;
}
impl<T> Sql<T> for rusqlite::Result<T> {
    fn sql(self) -> Result<T, String> {
        self.map_err(|_| {
            "ライブラリを読み書きできません。保存先とデータを確認してください。".into()
        })
    }
}
pub fn setting(db: &Connection, key: &str) -> Result<Option<String>, String> {
    db.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .sql()
}
pub fn set_setting(db: &Connection, key: &str, value: &str) -> Result<(), String> {
    db.execute(
        "INSERT INTO settings (key,value) VALUES (?1,?2)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        [key, value],
    )
    .sql()?;
    Ok(())
}
