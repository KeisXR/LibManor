//! Distribution is part of the bundled config, never a preference in the shared database.
pub(crate) enum Distribution {
    Github,
    MsStore { product_id: String },
}

impl Distribution {
    pub(crate) fn from_config(config: &tauri::Config) -> Self {
        match config.plugins.0.get("libmanor-store") {
            None => Self::Github,
            // Even a broken Store configuration must never fall back to self-updating.
            Some(store) => Self::MsStore {
                product_id: store["productId"].as_str().unwrap_or_default().to_owned(),
            },
        }
    }

    pub(crate) fn listing_url(&self) -> Result<String, String> {
        match self {
            Self::MsStore { product_id }
                if !product_id.is_empty()
                    && product_id.bytes().all(|b| b.is_ascii_alphanumeric()) =>
            {
                Ok(format!("ms-windows-store://pdp/?ProductId={product_id}"))
            }
            _ => Err("Microsoft Store の製品 ID が設定されていません。".into()),
        }
    }
}

pub(crate) fn is_store() -> bool {
    matches!(
        crate::bundled_identity().distribution,
        Distribution::MsStore { .. }
    )
}

#[cfg(windows)]
pub(crate) fn sync_startup_task(enabled: bool) -> Result<(), String> {
    use windows::ApplicationModel::{StartupTask, StartupTaskState as State};

    let failed = |_| "Microsoft Store 版のスタートアップ設定を変更できません。".to_owned();
    let task = StartupTask::GetAsync(windows::core::h!("LibManorStartup"))
        .and_then(|op| op.join())
        .map_err(failed)?;
    let mut state = task.State().map_err(failed)?;
    if enabled && state == State::Disabled {
        state = task
            .RequestEnableAsync()
            .and_then(|op| op.join())
            .map_err(failed)?;
    } else if !enabled && state == State::Enabled {
        task.Disable().map_err(failed)?;
        state = task.State().map_err(failed)?;
    }
    match (enabled, state) {
        (true, State::Enabled | State::EnabledByPolicy)
        | (false, State::Disabled | State::DisabledByUser | State::DisabledByPolicy) => Ok(()),
        (true, State::DisabledByUser) => Err(
            "Windows の「設定 → アプリ → スタートアップ」で LibManor をオンにしてください。".into(),
        ),
        _ => Err("Windows がスタートアップ設定の変更を許可していません。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn store_listing_uses_only_the_embedded_product_id() {
        let mut config = tauri::Config::default();
        assert!(matches!(
            Distribution::from_config(&config),
            Distribution::Github
        ));
        for id in ["", "bad&query", "9AB123456789"] {
            config.plugins.0.insert(
                "libmanor-store".into(),
                serde_json::json!({"productId": id}),
            );
            let dist = Distribution::from_config(&config);
            assert!(matches!(dist, Distribution::MsStore { .. }));
            if id.starts_with('9') {
                assert_eq!(
                    dist.listing_url().unwrap(),
                    "ms-windows-store://pdp/?ProductId=9AB123456789"
                );
            } else {
                assert!(dist.listing_url().is_err());
            }
        }
    }
}
