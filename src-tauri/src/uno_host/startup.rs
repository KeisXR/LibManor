use super::*;
use crate::library_migration::{NEW_ID, trial};
use libmanor_host::session::{Build, Connection, Library, ProfileLease, Route, SETUP};
use std::path::Path;

mod editions;
mod transfer;

pub(super) struct Session {
    runtime: tokio::runtime::Handle,
    _lease: ProfileLease,
    connection: Connection,
    source: Option<PathBuf>,
    review: Option<trial::Review>,
    transfer_review: Option<transfer::Review>,
    source_review: Option<(String, trial::SourceReview)>,
    recovery: history::recovery::Session,
}

impl Session {
    pub fn new(
        app: &AppHandle,
        root: &Path,
        runtime: tokio::runtime::Handle,
    ) -> Result<Self, String> {
        let lease = ProfileLease::acquire(root, trial::validate_parent)?;
        #[cfg(all(windows, feature = "experimental-local-history"))]
        let history_build =
            option_env!("LIBMANOR_UNO_HISTORY_STAMP").unwrap_or("LibManor.Uno.History:unverified");
        #[cfg(not(all(windows, feature = "experimental-local-history")))]
        let history_build = "";
        let source = if app.try_state::<Trial>().is_some() {
            #[cfg(debug_assertions)]
            let test = std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some();
            #[cfg(not(debug_assertions))]
            let test = false;
            let old = if test {
                root.parent()
                    .and_then(Path::parent)
                    .ok_or(SETUP)?
                    .join(NEW_ID)
            } else {
                app.path()
                    .app_data_dir()
                    .map_err(|_| SETUP)?
                    .with_file_name(NEW_ID)
            };
            app.manage(history::Source(old.clone()));
            Some(old)
        } else {
            None
        };
        Ok(Self {
            runtime,
            _lease: lease,
            connection: Connection::new(Build {
                // Use the executable's version, not the shared crate's version.
                version: env!("CARGO_PKG_VERSION"),
                history_build,
                isolated: cfg!(debug_assertions)
                    && std::env::var_os("LIBMANOR_UNO_TEST_NAME").is_some(),
                trial: source.is_some(),
            }),
            source,
            review: None,
            transfer_review: None,
            source_review: None,
            recovery: history::recovery::Session::default(),
        })
    }

    // A failed library check must never turn into permission to create a new
    // database, start a watcher, or serve normal library requests. Keep the
    // same single-instance lease until the user retries with a fresh host.
    fn prepare_recovery(app: &AppHandle, root: &Path, reason: &str) -> bool {
        if app.try_state::<AppState>().is_some()
            || !local_history::supported()
            || !history::recovery::available(root)
        {
            return false;
        }
        local_history::setup_desktop_recovery(app, root, reason);
        true
    }

    pub fn dispatch(&mut self, app: &AppHandle, root: &Path, req: Value) -> Result<Value, String> {
        let op = req["op"].as_str().ok_or("操作名がありません。")?;
        if op == "hello" {
            self.transfer_review = None;
            self.source_review = None;
            return self.connection.hello(&req, || match trial::present(root) {
                Ok(present) => Ok(Library::Present(present)),
                Err(reason) if Self::prepare_recovery(app, root, reason) => {
                    Ok(Library::Recovery(reason.into()))
                }
                Err(reason) => Err(reason.into()),
            });
        }
        let route = self.connection.route(&req)?;
        if let Some(old) = &self.source {
            if route == Route::Editions {
                // Read only the OS registrations. No library initialization,
                // network access or app launch is needed, even on first run.
                return Ok(editions::read());
            }
            if route == Route::Transfer {
                self.review = None;
                self.source_review = None;
                return transfer::run(app, root, &req, &mut self.transfer_review);
            }
            if route == Route::Compare {
                self.review = None;
                self.source_review = None;
                self.transfer_review = None;
                if !trial::present(root)? {
                    return Err("試用版のライブラリを準備してから確認してください。".into());
                }
                let profile = req["source"]
                    .as_str()
                    .ok_or("比較する版を選んでください。")?;
                let selected = match profile {
                    // The settings ZIP inspector already has the other counts.
                    "current" => None,
                    _ => Some(trial::comparison_counts(old, root, profile)?),
                };
                let current = crate::library_migration::library_transfer::inspect(root)?
                    .ok_or("試用版の登録件数を確認できません。")?;
                return Ok(json!({"source":profile,"current":current,"selected":selected}));
            }
            if route == Route::Source {
                let pending = self.source_review.take();
                if !trial::present(root)? {
                    return Err("試用版のライブラリを準備してから確認してください。".into());
                }
                if op == "trialSourceAcknowledge" {
                    let (_, shown) = pending
                        .filter(|(id, shown)| {
                            req["confirmed"] == true
                                && req["reviewId"] == id.as_str()
                                && req["source"] == shown.profile()
                        })
                        .ok_or("もう一度コピー元の変更を確認してください。")?;
                    trial::acknowledge_source(old, root, shown)?;
                    return Ok(json!({"acknowledged":true}));
                }
                use trial::SourceStatus;
                return Ok(match trial::source_status(old, root)? {
                    SourceStatus::None => json!({"state":"none"}),
                    SourceStatus::Unchanged(source) => json!({"state":"unchanged","source":source}),
                    SourceStatus::Unavailable(source) => {
                        json!({"state":"unavailable","source":source})
                    }
                    SourceStatus::Missing(source) => json!({"state":"missing","source":source}),
                    SourceStatus::Changed(shown) => {
                        let mut bytes = [0u8; 16];
                        getrandom::fill(&mut bytes).map_err(|_| SETUP)?;
                        let id = format!("{:032x}", u128::from_le_bytes(bytes));
                        let reply =
                            json!({"state":"changed","source":shown.profile(),"reviewId":id});
                        self.source_review = Some((id, shown));
                        reply
                    }
                });
            }
            if route == Route::Start {
                self.transfer_review = None;
                self.source_review = None;
                // A failed rescan or start also consumes the previous approval.
                let previous = self.review.take();
                if trial::present(root)? {
                    return Err("試用中のライブラリを上書きできません。".into());
                }
                // Older trial clients omitted source and only supported 2.x.
                let profile = req
                    .get("source")
                    .map(|v| v.as_str().ok_or("コピー元を選び直してください。"))
                    .transpose()?;
                let selected = trial::selected_source(old, profile)?;
                let old = selected.as_path();
                if op == "trialInspect" {
                    let review = trial::review(old, root)?;
                    let shortfall = review.shortfall_bytes();
                    let mut info = json!({
                        "products": review.products, "files": review.files, "bytes": review.bytes,
                        "imageBytes": review.image_bytes, "availableBytes": review.available_bytes,
                        "shortfallBytes": shortfall, "canCopy": shortfall == 0
                    });
                    if let Some(profile) = profile {
                        info["source"] = json!(profile);
                        if req["includeCounts"] == true
                            && let Some(counts) = &review.counts
                        {
                            info["counts"] = json!(counts);
                        }
                    }
                    self.review = (shortfall == 0).then_some(review);
                    return Ok(info);
                }
                let source = match req["mode"].as_str() {
                    Some("empty") if profile.is_none() => None,
                    Some("copy") => {
                        Some((old, previous.ok_or("先にコピーの内容を確認してください。")?))
                    }
                    _ => return Err("開始方法を選択してください。".into()),
                };
                let total = source
                    .as_ref()
                    .map_or(1, |(_, r)| r.files.saturating_add(1));
                let progress = crate::progress::ProgressGuard::new(app.clone(), "trial");
                progress.update(0, total, "ライブラリを準備しています");
                let result = trial::create(root, source, |i, _| {
                    progress.update(i, total, "コピーしています")
                });
                if let Err(e) = result {
                    progress.fail("準備を中断しました");
                    return Err(e.into());
                }
                progress.done_with(total, "ライブラリを準備しました");
                return Ok(json!({"ready":true}));
            }
            if route == Route::DisableExtension {
                app.state::<Receivers>().set(Link::Extension, false);
                self.connection.receiver_changed(false);
                preview::cancel(app);
                asset_updates::desktop::stop();
                app.state::<AppState>().extension_bridge.reset(Some(app));
                release_idle_receiver(app);
                return extension::status(app, false);
            }
        }
        if app.try_state::<AppState>().is_none() && !self.connection.recovering() {
            if self.source.is_some() && !trial::present(root)? {
                return Err("最初に試用版のライブラリを準備してください。".into());
            }
            if let Err(reason) = initialize(app, root) {
                if self.source.is_some() && Self::prepare_recovery(app, root, &reason) {
                    self.connection.recover(reason.clone());
                }
                return Err(reason);
            }
        }
        if matches!(
            op,
            "extensionPackage" | "prepareExtensionPackage" | "revealExtensionPackage"
        ) {
            if self.source.is_none() {
                return Err(SETUP.into());
            }
            return bundle::dispatch(root, req);
        }
        if op == "historyRecovery" {
            let original = self.source.as_deref().ok_or(SETUP)?;
            return self
                .runtime
                .block_on(self.recovery.execute(app, root, original, req));
        }
        if route == Route::EnableExtension {
            enable_extension(app)?;
            self.connection.receiver_changed(true);
            return extension::status(app, false);
        }
        let files_changed = matches!(
            op,
            "exclude"
                | "folder"
                | "link"
                | "registerFiles"
                | "moveFiles"
                | "moveStaged"
                | "pull"
                | "remote"
                | "download"
                | "scan"
                | "routeDownloads"
        );
        let projects_changed = matches!(
            op,
            "projectAdd" | "projectRemove" | "projectHide" | "projectAvatar"
        );
        let response = self.runtime.block_on(execute(app, root, req));
        if response.is_ok() {
            if files_changed {
                crate::unity_index_jobs::wake(app);
            } else if projects_changed {
                crate::unity_index_jobs::wake_projects(app);
            }
        }
        release_idle_receiver(app);
        response
    }
}
