//! Trial visual history uses the same catalog and image decoder as the main app.
use super::{INVALID, history, local};
use crate::local_history_visuals::VisualSettingsPatch;
use crate::uno_host::pictures;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs::File, path::Path};
use tauri::{AppHandle, Manager};

const PHOTO: &str =
    "この PC のローカルドライブから、リンクを経由しない PNG / JPEG / WebP 画像を選んでください。";

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(super) enum Action {
    Visuals {},
    VisualUpdateAvatar {
        avatar_id: String,
        display_name: Option<String>,
        cover_visual_id: Option<String>,
        reset_framing: Option<bool>,
        set_primary: Option<bool>,
    },
    VisualRecapture {
        avatar_id: String,
        eval_mode: Option<String>,
    },
    VisualSettings {
        patch: Option<VisualSettingsPatch>,
    },
    VisualStorage {},
    VisualClearCache {},
    VisualFullCache {
        visual_id: String,
    },
    VisualCompare {
        left_id: String,
        right_id: String,
        avatar_id: Option<String>,
    },
    VisualStar {
        visual_id: String,
        starred: bool,
    },
    VisualAttach {
        avatar_id: String,
        file_path: String,
        point_id: Option<String>,
    },
}

impl Action {
    // Leave only the common envelope for Request. Both schemas reject unknown
    // keys, including nulls and options belonging to a different action.
    pub(super) fn take(req: &mut Value) -> Result<Option<Self>, String> {
        let Some(name) = req["action"].as_str().filter(|v| v.starts_with("visual")) else {
            return Ok(None);
        };
        let mut header = json!({"action": name});
        // The shared 2.x settings wire accepts old aliases. Do not let a
        // contradictory alias or an unknown change pass the trial envelope.
        if let Some(patch) = req.get("patch") {
            let values = patch.as_object().ok_or(INVALID)?;
            if values.is_empty()
                || values.iter().any(|(name, value)| {
                    value.is_null()
                        || !matches!(
                            name.as_str(),
                            "enabled"
                                | "autoCaptureEnabled"
                                | "captureInactiveAvatars"
                                | "workingBackupLimit"
                                | "debounceSeconds"
                                | "minIntervalSeconds"
                                | "evalMode"
                                | "warnBytes"
                                | "limitBytes"
                                | "maxBytes"
                                | "maxFreezeMs"
                                | "maxCaptureDurationMs"
                        )
                })
                || [
                    ("enabled", "autoCaptureEnabled"),
                    ("limitBytes", "maxBytes"),
                    ("maxFreezeMs", "maxCaptureDurationMs"),
                ]
                .iter()
                .any(|(a, b)| values.contains_key(*a) && values.contains_key(*b))
            {
                return Err(INVALID.into());
            }
        }
        let fields = req.as_object_mut().ok_or(INVALID)?;
        for key in ["op", "id", "confirmed"] {
            if let Some(value) = fields.remove(key) {
                header[key] = value;
            }
        }
        let action: Self =
            serde_json::from_value(std::mem::replace(req, header)).map_err(|_| INVALID)?;
        let valid = |id: &str| !id.is_empty() && id.trim() == id;
        let ok = match &action {
            Self::Visuals {}
            | Self::VisualStorage {}
            | Self::VisualClearCache {}
            | Self::VisualSettings { .. } => true,
            Self::VisualUpdateAvatar {
                avatar_id,
                display_name,
                cover_visual_id,
                reset_framing,
                set_primary,
            } => {
                valid(avatar_id)
                    && (display_name.is_some()
                        || cover_visual_id.is_some()
                        || reset_framing.is_some()
                        || set_primary.is_some())
            }
            Self::VisualRecapture { avatar_id, .. } => valid(avatar_id),
            Self::VisualCompare {
                left_id, right_id, ..
            } => valid(left_id) && valid(right_id),
            Self::VisualStar { visual_id, .. } | Self::VisualFullCache { visual_id } => {
                valid(visual_id)
            }
            // The engine resolves an empty avatar id to the project album.
            Self::VisualAttach {
                point_id,
                file_path,
                ..
            } => point_id.as_deref().is_none_or(valid) && valid(file_path),
        };
        if !ok {
            return Err(INVALID.into());
        }
        Ok(Some(action))
    }

    pub(super) fn writes(&self) -> bool {
        !matches!(
            self,
            Self::Visuals {}
                | Self::VisualCompare { .. }
                | Self::VisualSettings { patch: None }
                | Self::VisualStorage {}
        )
    }

    pub(super) async fn execute(self, app: &AppHandle, store: String) -> Result<Value, String> {
        match self {
            Self::VisualSettings { patch } => Ok(json!(
                history::local_history_visual_settings_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    patch,
                )
                .await?
            )),
            Self::VisualStorage {} => Ok(json!(
                history::local_history_visual_storage_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                )
                .await?
            )),
            Self::VisualClearCache {} => Ok(json!(
                history::local_history_visual_clear_cache_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                )
                .await?
            )),
            Self::VisualFullCache { visual_id } => Ok(json!(
                history::local_history_visual_ensure_full_cache_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    visual_id,
                )
                .await?
            )),
            Self::VisualUpdateAvatar {
                avatar_id,
                display_name,
                cover_visual_id,
                reset_framing,
                set_primary,
            } => Ok(json!(
                history::local_history_visual_update_avatar_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    avatar_id,
                    display_name,
                    cover_visual_id,
                    reset_framing,
                    set_primary,
                )
                .await?
            )),
            Self::VisualRecapture {
                avatar_id,
                eval_mode,
            } => Ok(json!(
                history::local_history_visual_request_recapture_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    avatar_id,
                    eval_mode,
                )
                .await?
            )),
            Self::Visuals {} => Ok(json!(
                history::local_history_visual_list_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    None,
                    None
                )
                .await?
            )),
            Self::VisualCompare {
                left_id,
                right_id,
                avatar_id,
            } => Ok(json!(
                history::local_history_visual_compare_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    left_id,
                    right_id,
                    avatar_id
                )
                .await?
            )),
            Self::VisualStar { visual_id, starred } => Ok(json!(
                history::local_history_visual_set_star_native(
                    app.clone(),
                    app.state(),
                    app.state(),
                    store,
                    visual_id,
                    starred,
                    None,
                    None
                )
                .await?
            )),
            Self::VisualAttach {
                avatar_id,
                file_path,
                point_id,
            } => {
                // On Windows disallow writes/replacement until the engine has
                // rechecked the path, bounded the read and decoded the image.
                let _photo = local_photo(Path::new(&file_path))?;
                Ok(json!(
                    history::local_history_visual_attach_photo_native(
                        app.clone(),
                        app.state(),
                        app.state(),
                        store,
                        avatar_id,
                        point_id,
                        file_path,
                        None,
                        None
                    )
                    .await?
                ))
            }
        }
    }
}

fn local_photo(path: &Path) -> Result<File, String> {
    let name = path.file_name().and_then(|n| n.to_str()).ok_or(PHOTO)?;
    if !path.is_absolute()
        || crate::library_files::safe_filename(name).as_deref() != Some(name)
        || !matches!(
            path.extension()
                .and_then(|e| e.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("png" | "jpg" | "jpeg" | "webp")
        )
    {
        return Err(PHOTO.into());
    }
    // Check the drive and every ancestor before probing the leaf.
    local(path.parent().ok_or(PHOTO)?).map_err(|_| PHOTO)?;
    pictures::private_file(path).ok_or_else(|| PHOTO.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uno_host::history::work::Request;
    use std::fs;

    fn parse(mut fields: Value) -> Result<Option<Action>, String> {
        fields["op"] = json!("historyWork");
        fields["id"] = json!("project");
        Request::parse(&fields).map(|(_, action)| action)
    }

    #[test]
    fn reads_are_scoped_to_a_project_and_only_comparisons_take_a_filter() {
        assert!(Request::parse(&json!({"op":"historyWork","action":"visuals"})).is_err());
        assert!(matches!(
            parse(json!({"action":"visuals"})),
            Ok(Some(Action::Visuals {}))
        ));
        let mut compare = json!({"action":"visualCompare","leftId":"a","rightId":"b"});
        assert!(matches!(
            parse(compare.clone()),
            Ok(Some(Action::VisualCompare {
                avatar_id: None,
                ..
            }))
        ));
        compare["avatarId"] = json!("av_album");
        assert!(
            matches!(parse(compare.clone()), Ok(Some(Action::VisualCompare { avatar_id: Some(id), .. })) if id == "av_album")
        );
        compare["rightId"] = json!("");
        assert!(parse(compare).is_err());
        for fields in [
            json!({"action":"visuals","avatarId":null}),
            json!({"action":"visuals","storePath":"another store"}),
            json!({"action":"visualCompare","leftId":"a"}),
            json!({"action":"visualCompare","leftId":"a","rightId":"b","pointId":null}),
            json!({"action":"points","visualId":null}),
            json!({"action":"capture","filePath":"file.png"}),
            json!({"action":"status","starred":false}),
        ] {
            assert!(parse(fields).is_err());
        }
    }

    #[test]
    fn photo_management_is_explicit_and_rejects_ambiguous_settings() {
        for action in ["visualSettings", "visualStorage"] {
            assert!(parse(json!({"action":action})).is_ok());
        }
        for mut fields in [
            json!({"action":"visualSettings","patch":{"enabled":false}}),
            json!({"action":"visualUpdateAvatar","avatarId":"av1","setPrimary":false}),
            json!({"action":"visualRecapture","avatarId":"av1"}),
            json!({"action":"visualClearCache"}),
            json!({"action":"visualFullCache","visualId":"v"}),
        ] {
            assert!(parse(fields.clone()).is_err());
            fields["confirmed"] = json!(true);
            assert!(parse(fields.clone()).is_ok());
            fields["storePath"] = json!("outside");
            assert!(parse(fields).is_err());
        }
        for patch in [
            json!(null),
            json!({}),
            json!({"enabled":null}),
            json!({"enabled":true,"autoCaptureEnabled":false}),
            json!({"enabled":true,"trialAutoCaptureConsent":true}),
            json!({"maxBytes":12,"limitBytes":15}),
        ] {
            assert!(
                parse(json!({"action":"visualSettings","patch":patch,"confirmed":true})).is_err()
            );
        }
    }

    #[test]
    fn writes_require_confirmation_and_cannot_promote_or_set_other_options() {
        let star = json!({"action":"visualStar","visualId":"v","starred":false});
        let attach = json!({"action":"visualAttach","avatarId":"","filePath":"C:/photo.png"});
        for mut fields in [star.clone(), attach.clone()] {
            assert!(parse(fields.clone()).is_err());
            fields["confirmed"] = json!(false);
            assert!(parse(fields.clone()).is_err());
            fields["confirmed"] = json!(true);
            assert!(parse(fields.clone()).is_ok());
            fields["promoteWorkingBackup"] = json!(true);
            assert!(parse(fields).is_err());
        }
        let mut fields = star;
        fields["confirmed"] = json!(true);
        fields["starred"] = json!("false");
        assert!(parse(fields).is_err());
        let mut fields = attach;
        fields["confirmed"] = json!(true);
        fields["pointId"] = json!("pt");
        assert!(
            matches!(parse(fields.clone()), Ok(Some(Action::VisualAttach {
            avatar_id, point_id: Some(point), ..
        })) if avatar_id.is_empty() && point == "pt")
        );
        fields["visualId"] = json!("another visual");
        assert!(parse(fields).is_err());
    }

    #[test]
    fn photo_gate_requires_an_absolute_local_regular_file_without_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // Only path safety is checked here. The engine decodes the image.
        let file = root.join("写真.JpEg");
        fs::write(&file, b"placeholder").unwrap();
        assert!(local_photo(&file).is_ok());
        let other = root.join("other.txt");
        fs::write(&other, b"placeholder").unwrap();
        let folder = root.join("folder.png");
        fs::create_dir(&folder).unwrap();
        for path in [
            Path::new("photo.jpg"),
            Path::new(r"\\server\photos\image.png"),
            Path::new(r"\\?\C:\photos\image.png"),
            &other,
            &folder,
            &root.join("missing.webp"),
            &folder.join("../写真.JpEg"),
            &root.join("写真.JpEg:stream.png"),
        ] {
            assert!(local_photo(path).is_err());
        }
        let hard_link = root.join("copy.png");
        fs::hard_link(&file, &hard_link).unwrap();
        assert!(local_photo(&hard_link).is_err());
        assert!(local_photo(&file).is_err());
    }
}
