pub use libmanor_domain::catalog::*;
use std::time::Duration;

/// Client for the profile list download.
pub fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|err| format!("HTTPクライアントを初期化できません: {err}"))
}

pub fn bundled() -> Result<ParsedCatalog, String> {
    parse_catalog_json(include_str!("../knowledge/mochifitter-profiles.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_snapshot_keeps_booth_ids_and_credits() {
        let catalog = bundled().unwrap();
        assert!(catalog.entries.len() > 800, "{}", catalog.entries.len());
        assert_eq!(catalog.fetched_on, "2026-10-23");
        let sukiha = catalog
            .entries
            .iter()
            .find(|entry| entry.booth_id == "3016885")
            .unwrap();
        assert_eq!(sukiha.display_name, "透羽");
        let lucifer = catalog.entries.iter().find(|entry| {
            entry.display_name == "ルキフェル"
                || entry.aliases.iter().any(|alias| alias == "Lucifer")
        });
        assert!(lucifer.is_some());
        assert!(catalog_note(sukiha).contains(CREDIT));
    }
}
