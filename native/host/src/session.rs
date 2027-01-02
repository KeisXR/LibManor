//! Per-process desktop permissions and startup handshake.
//! The caller supplies the installed build identity and probes the validated
//! library. No request can choose its own profile, version or capabilities.
use crate::PROTOCOL;
use serde_json::{Value, json};
use std::{fs::File, path::Path};

pub const SETUP: &str = "試用版の保存先を確認できません。アクセス権を確認してください。";

// No receiver on startup. Reconnecting the pipe never grants an earlier session's consent.
const OFFLINE: &[&str] = &[
    "extensionPackage",
    "prepareExtensionPackage",
    "revealExtensionPackage",
    "mcpStatus",
    "mcpSettings",
    "mcpRenew",
    "agentClients",
    "agentConfig",
    "agentSkill",
    "status",
    "searchProducts",
    "classificationQueue",
    "classificationOptions",
    "confirmClassification",
    "load",
    "create",
    "createEmpty",
    "attachProduct",
    "setFolder",
    "setFork",
    "setDetach",
    "setDiff",
    "setSync",
    "setCover",
    "savedAvatars",
    "editorStatus",
    "editorEnable",
    "editorInstall",
    "editorPlan",
    "editorApply",
    "editorRenew",
    "editorAutoThumb",
    "editorDrafts",
    "editorDismiss",
    "editorCreate",
    "editorCapture",
    "savedAvatarInspect",
    "savedAvatarPrepare",
    "savedAvatarDismiss",
    "savedAvatarCreate",
    "savedAvatarPortrait",
    "moveSetProduct",
    "copySetProduct",
    "setProductFiles",
    "undoSetChange",
    "add",
    "remove",
    "rename",
    "duplicate",
    "delete",
    "pin",
    "pinGenre",
    "jsonPreview",
    "json",
    "classify",
    "classifyUndo",
    "reclassify",
    "classificationFeedback",
    "saveClassificationFeedback",
    "product",
    "productPreview",
    "adultImages",
    "productUpdate",
    "markOwnedAvatar",
    "owned",
    "ownedManual",
    "ownedRelease",
    "ownedUndo",
    "avatar",
    "avatarHero",
    "avatarHeroImage",
    "knowledge",
    "catalogInfo",
    "refreshAvatarCatalog",
    "avatarSave",
    "avatarReview",
    "avatarDelete",
    "avatarMerge",
    "restoreSeed",
    "bodySave",
    "bodyDelete",
    "resolve",
    "managed",
    "productLink",
    "exclude",
    "orders",
    "summary",
    "prices",
    "labelCreate",
    "labelRename",
    "labelDelete",
    "itemLabels",
    "gift",
    "runs",
    "entries",
    "entrySearch",
    "unresolved",
    "undoEntry",
    "updateHistory",
    "updateTargets",
    "updateStatus",
    "folder",
    "remote",
    "remoteFiles",
    "remoteHints",
    "compareRemote",
    "push",
    "pull",
    "scan",
    "previewFiles",
    "registerFiles",
    "moveFiles",
    "unlinked",
    "link",
    "local",
    "files",
    "productFolders",
    "directory",
    "zipEntries",
    "revealPath",
    "instances",
    "installs",
    "projects",
    "projectSyncStatus",
    "projectAdd",
    "projectRemove",
    "projectHide",
    "projectAvatar",
    "projectThumbnail",
    "projectOpen",
    "projectScan",
    "projectContents",
    "hiddenProjectContents",
    "projectNeeds",
    "projectHistory",
    "historyWork",
    "historyRecovery",
    "syncWork",
    "editors",
    "editor",
    "packages",
    "inspectionSettings",
    "inspectionDetails",
    "inspectionSummaries",
    "packageCheck",
    "inspect",
    "setImportPlan",
    "inspectSet",
    "importStatus",
    "cancelReview",
    "launch",
];

const CONNECTED: &[&str] = &[
    "connect",
    "pairingCode",
    "renew",
    "pending",
    "library",
    "purchases",
    "giftPrices",
    "interval",
    "routeDownloads",
    "download",
    "staged",
    "moveStaged",
    "free",
    "fileCheck",
    "fetchFiles",
    "thumbnails",
    "fetchProductPreview",
    "updates",
];

/// Keep the lease outside the database lifetime, including first use and
/// recovery. The adapter must check its profile and existing lock file before
/// opening it. Never truncate an existing file or remove it on close.
pub struct ProfileLease {
    _file: File,
}

impl ProfileLease {
    pub fn acquire(
        root: &Path,
        validate: impl FnOnce(&Path) -> Result<(), &'static str>,
    ) -> Result<Self, &'static str> {
        let parent = root.parent().ok_or(SETUP)?;
        std::fs::create_dir_all(parent).map_err(|_| SETUP)?;
        validate(parent)?;
        let file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(parent.join(".uno-host.lock"))
            .map_err(|_| SETUP)?;
        file.try_lock().map_err(|_| "同じライブラリが開いています。もう一方のウィンドウを終了してから再試行してください。")?;
        Ok(Self { _file: file })
    }
}

#[derive(Clone, Copy)]
pub struct Build {
    pub version: &'static str,
    pub history_build: &'static str,
    pub isolated: bool,
    pub trial: bool,
}

pub enum Library {
    Present(bool),
    Recovery(String),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Route {
    Editions,
    Transfer,
    Compare,
    Source,
    Start,
    EnableExtension,
    DisableExtension,
    Library,
}

pub struct Connection {
    build: Build,
    negotiated: bool,
    extension_enabled: bool,
    recovery_reason: Option<String>,
}

impl Connection {
    pub fn new(build: Build) -> Self {
        Self {
            build,
            negotiated: false,
            extension_enabled: false,
            recovery_reason: None,
        }
    }

    pub fn recovering(&self) -> bool {
        self.recovery_reason.is_some()
    }

    /// Recovery is terminal for this connection. Retrying the original
    /// library requires a new worker and a fresh lease.
    pub fn recover(&mut self, reason: String) {
        self.recovery_reason = Some(reason);
    }

    fn capabilities(&self) -> Vec<&'static str> {
        if !self.build.trial {
            return Vec::new();
        }
        if self.recovering() {
            return vec!["historyRecovery"];
        }
        let mut commands = OFFLINE.to_vec();
        commands.push("enableExtension");
        if self.extension_enabled {
            commands.push("disableExtension");
            commands.extend_from_slice(CONNECTED);
        }
        commands
    }

    pub fn hello(
        &mut self,
        request: &Value,
        inspect: impl FnOnce() -> Result<Library, String>,
    ) -> Result<Value, String> {
        // A bad retry or an inaccessible database invalidates the previous
        // handshake before any other request can be accepted.
        self.negotiated = false;
        let Build {
            version,
            trial,
            isolated,
            history_build,
        } = self.build;
        if request["protocol"] != PROTOCOL
            || request["trial"] != trial
            || (trial && request["version"] != version)
        {
            return Err(
                "画面と連携用ホストの版が異なります。同じ配布物から起動してください。".into(),
            );
        }
        let ready = if !trial || self.recovering() {
            true
        } else {
            match inspect()? {
                Library::Present(ready) => ready,
                Library::Recovery(reason) => {
                    self.recover(reason);
                    true
                }
            }
        };
        self.negotiated = true;
        Ok(
            json!({"protocol":PROTOCOL,"version":version,"trial":trial,"isolated":isolated,
            "historyBuild":history_build,"ready":ready,"capabilities":self.capabilities(),
            "recoveryOnly":self.recovering(),"recoveryReason":self.recovery_reason}),
        )
    }

    /// Resolving a request must not grant access. Only a successful receiver
    /// start or an actual stop may change subsequent permissions.
    pub fn receiver_changed(&mut self, enabled: bool) {
        self.extension_enabled = enabled;
    }

    pub fn route(&self, request: &Value) -> Result<Route, &'static str> {
        let op = request["op"].as_str().ok_or("操作名がありません。")?;
        if !self.build.trial {
            // Plain development clients predate the trial handshake.
            return if op == "trialEditions" {
                Err(SETUP)
            } else {
                Ok(Route::Library)
            };
        }
        if !self.negotiated {
            return Err("試用版の接続を確認してください。");
        }
        if self.recovering() && op != "historyRecovery" {
            return Err("現在は改変履歴の救出だけを利用できます。ライブラリは開いていません。");
        }
        match op {
            "trialEditions" => Ok(Route::Editions),
            "trialTransferInspect" | "trialTransferRestore" | "trialTransferExport" => {
                Ok(Route::Transfer)
            }
            "trialCompare" => Ok(Route::Compare),
            "trialSourceStatus" | "trialSourceAcknowledge" => Ok(Route::Source),
            "trialInspect" | "trialStart" => Ok(Route::Start),
            "enableExtension" => {
                if request["confirmed"] != true {
                    return Err("拡張機能を使う前に接続先と利用範囲を確認してください。");
                }
                Ok(Route::EnableExtension)
            }
            "disableExtension" if self.extension_enabled => {
                if request["confirmed"] != true {
                    return Err("拡張機能の受信を停止する前に確認してください。");
                }
                Ok(Route::DisableExtension)
            }
            _ if OFFLINE.contains(&op) || (self.extension_enabled && CONNECTED.contains(&op)) => {
                Ok(Route::Library)
            }
            _ => Err("試用版ではこの操作を利用できません。LibManor 2.x で操作してください。"),
        }
    }
}

#[cfg(test)]
mod tests;
