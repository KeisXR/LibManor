//! Trial-only interpretation of an already displayed file comparison.
//! Never accept store paths or point IDs supplied by the UI.
use super::{AppHandle, Manager, STORE, TrackedProjectRecord, history};
use crate::uno_host::history::{INDEX, compare, query, with_index};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    revision: String,
    from: i64,
    to: i64,
    backups: bool,
}

impl Request {
    fn resolve(&self, record: &TrackedProjectRecord) -> Result<(String, String), String> {
        with_index(record, |conn, store, oid| {
            let timeline = query(conn, store, oid, self.backups, 0).map_err(|_| INDEX)?;
            compare::summary_points(
                conn,
                &timeline,
                &self.revision,
                self.from,
                self.to,
                self.backups,
            )
        })
        .map_err(str::to_owned)
    }

    pub(super) async fn execute(
        self,
        app: &AppHandle,
        record: TrackedProjectRecord,
    ) -> Result<Value, String> {
        let job = crate::progress::ProgressGuard::new(app.clone(), "local-history-summary");
        job.update(0, 1, "変更内容を確認しています");
        let result = self.read(app, record).await;
        if result.is_ok() {
            job.done_with(1, "変更内容を確認しました");
        } else {
            job.fail("変更内容を確認できませんでした");
        }
        result
    }

    async fn read(self, app: &AppHandle, record: TrackedProjectRecord) -> Result<Value, String> {
        let store = record.store_path.clone().ok_or(STORE)?;
        let (request, record, pair) = tokio::task::spawn_blocking(move || {
            let pair = self.resolve(&record);
            (self, record, pair)
        })
        .await
        .map_err(|_| STORE)?;
        let (from, to) = pair?;
        let diff = history::local_history_diff_native(
            app.clone(),
            app.state(),
            app.state(),
            store,
            from,
            to,
        )
        .await?;
        tokio::task::spawn_blocking(move || {
            // A new capture, repair or move can invalidate the displayed snapshot.
            if request.resolve(&record)? != (diff.from_point_id, diff.to_point_id) {
                return Err(compare::STALE.to_owned());
            }
            // File entries have their own bounded index view. Do not copy the
            // engine's unbounded raw list or the saved text into the reply.
            let products = diff
                .products
                .iter()
                .take(100)
                .map(|item| {
                    json!({
                        "boothId": item.booth_id,
                        "title": label(&item.title),
                        "change": item.change,
                        "matched": item.matched,
                        "linked": item.link.is_some()
                    })
                })
                .collect::<Vec<_>>();
            let migration = diff.migration.map(|m| {
                json!({
                    "fromVersion": label(&m.from_version), "toVersion": label(&m.to_version),
                    "updates": lines(&m.updates), "assetFiles": m.asset_files,
                    "packageFiles": m.package_files, "settingsFiles": m.settings_files,
                    "details": lines(&m.details), "detailCount": m.details.len()
                })
            });
            Ok(json!({
                "trialHistory":true, "revision":request.revision,
                "from":request.from, "to":request.to, "backups":request.backups,
                "highlights":lines(&diff.highlights), "highlightCount":diff.highlights.len(),
                "products":products, "productCount":diff.products.len(), "migration":migration
            }))
        })
        .await
        .map_err(|_| STORE)?
    }
}

fn label(value: &str) -> String {
    let mut chars = value.chars().map(|c| if c.is_control() { ' ' } else { c });
    let mut result: String = chars.by_ref().take(512).collect();
    if chars.next().is_some() {
        result.push('…');
    }
    result
}

fn lines(values: &[String]) -> Vec<String> {
    values.iter().take(500).map(|s| label(s)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summaries_bound_saved_labels_without_splitting_characters() {
        assert_eq!(label("a\nb"), "a b");
        assert_eq!(label(&"服".repeat(513)), "服".repeat(512) + "…");
        assert_eq!(lines(&vec!["行".to_owned(); 501]).len(), 500);
    }
}
