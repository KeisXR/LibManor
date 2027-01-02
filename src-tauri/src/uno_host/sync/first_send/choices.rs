//! Only offer edits proposed by the engine or retained from the last review.
//! The host checks the review revision separately. The client returns keys,
//! never arbitrary paths or template contents.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use vcc_git_sync::{
    onboard::{OnboardChoices, OnboardIssue},
    templates::normalize_choice_path,
};

const LIMIT: usize = 128;
const INVALID: &str = "設定の選択を確認できません。もう一度検査してください。";
const CONFLICT: &str =
    "LFS で送るファイルが除外対象にも含まれています。どちらかの選択を外してください。";
const LFS: &str = "add-lfs";
const IGNORE: &str = "add-ignore";
const EXCLUDES: &str = "append-gitignore-template";
const ATTRIBUTES: &str = "append-gitattributes-template";

#[derive(Clone, PartialEq, Eq)]
struct Item {
    key: String,
    kind: &'static str,
    target: String,
    selected: bool,
}

impl Item {
    fn label(&self) -> String {
        match self.kind {
            LFS => format!("{} を LFS で送る", self.target),
            IGNORE => format!("{} を送らない", self.target),
            EXCLUDES => ".gitignore に Unity 用の雛形を足す".into(),
            ATTRIBUTES => ".gitattributes に LFS の雛形を足す".into(),
            _ => unreachable!(),
        }
    }
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) struct Choices {
    items: Vec<Item>,
    truncated: bool,
}

impl Choices {
    pub(crate) fn new(issues: &[OnboardIssue], selected: &OnboardChoices) -> Self {
        let mut choices = Self::default();
        // Fixing a finding removes its issue from the next check. Its edit
        // must remain visible and reversible, even if new issues fill the list.
        for path in &selected.extra_lfs {
            choices.offer(LFS, Some(path), true);
        }
        for path in &selected.extra_ignore {
            choices.offer(IGNORE, Some(path), true);
        }
        if selected.append_gitignore_template {
            choices.offer(EXCLUDES, None, true);
        }
        if selected.append_gitattributes_template {
            choices.offer(ATTRIBUTES, None, true);
        }
        for action in issues.iter().flat_map(|issue| &issue.actions) {
            choices.offer(&action.kind, action.target.as_deref(), false);
            if choices.truncated {
                break;
            }
        }
        choices
    }

    fn offer(&mut self, kind: &str, raw: Option<&str>, selected: bool) {
        let kind = match kind {
            LFS => LFS,
            IGNORE => IGNORE,
            EXCLUDES if raw.is_none() => EXCLUDES,
            ATTRIBUTES if raw.is_none() => ATTRIBUTES,
            _ => return,
        };
        let target = if matches!(kind, LFS | IGNORE) {
            let Some(raw) = raw else { return };
            if raw.len() > 1024
                || raw
                    .chars()
                    .any(|c| matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
            {
                return;
            }
            let Ok(path) = normalize_choice_path(raw) else {
                return;
            };
            path
        } else {
            String::new()
        };
        if self
            .items
            .iter()
            .any(|row| row.kind == kind && row.target == target)
        {
            return;
        }
        if self.items.len() >= LIMIT {
            self.truncated = true;
            return;
        }
        let digest = Sha256::digest(format!("{kind}\0{target}"));
        let key = format!("{digest:x}")[..32].to_owned();
        self.items.push(Item {
            key,
            kind,
            target,
            selected,
        });
    }

    pub(crate) fn truncated(&self) -> bool {
        self.truncated
    }

    pub(crate) fn view(&self) -> Value {
        Value::Array(
            self.items
                .iter()
                .map(|row| {
                    json!({
                        "key":row.key, "kind":row.kind, "label":row.label(),
                        "target":row.target, "selected":row.selected,
                    })
                })
                .collect(),
        )
    }

    pub(crate) fn select(&self, req: &Value) -> Result<OnboardChoices, String> {
        let keys = req["choices"].as_array().ok_or(INVALID)?;
        if keys.len() > self.items.len() {
            return Err(INVALID.into());
        }
        let mut unique = HashSet::new();
        let mut result = OnboardChoices::default();
        for key in keys {
            let key = key.as_str().ok_or(INVALID)?;
            if !unique.insert(key) {
                return Err(INVALID.into());
            }
            let item = self
                .items
                .iter()
                .find(|item| item.key == key)
                .ok_or(INVALID)?;
            match item.kind {
                LFS => result.extra_lfs.push(item.target.clone()),
                IGNORE => result.extra_ignore.push(item.target.clone()),
                EXCLUDES => result.append_gitignore_template = true,
                ATTRIBUTES => result.append_gitattributes_template = true,
                _ => return Err(INVALID.into()),
            }
        }
        for ignore in &result.extra_ignore {
            let ignore = ignore.to_lowercase();
            let root = ignore.trim_end_matches('/');
            // Unity excludes a matching .meta alongside its Assets entry.
            let meta = format!("{root}.meta");
            if result.extra_lfs.iter().any(|path| {
                let file = path.to_lowercase();
                file.trim_end_matches('/') == root
                    || (ignore.ends_with('/') && file.starts_with(&ignore))
                    || (root.starts_with("assets/") && !root.ends_with(".meta") && file == meta)
            }) {
                return Err(CONFLICT.into());
            }
        }
        result.normalized().map_err(|_| INVALID.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vcc_git_sync::onboard::OnboardAction;

    fn action(kind: &str, target: Option<&str>) -> OnboardAction {
        OnboardAction {
            kind: kind.into(),
            label: "private".into(),
            target: target.map(str::to_owned),
            note: Some("private".into()),
        }
    }

    fn issue(actions: Vec<OnboardAction>) -> OnboardIssue {
        OnboardIssue {
            id: "id".into(),
            severity: "block".into(),
            code: "large-file".into(),
            title: "private".into(),
            detail: "private".into(),
            guidance: "private".into(),
            path: None,
            size_bytes: None,
            actions,
        }
    }

    #[test]
    fn offered_edits_remain_reversible_after_rechecking() {
        let issue = issue(vec![
            action(LFS, Some(r"Assets\衣装.psd")),
            action(LFS, Some("Assets/衣装.psd")),
            action(IGNORE, Some("Tools/")),
            action(EXCLUDES, None),
            action(ATTRIBUTES, None),
            action("open-in-folder", Some("private")),
            action(LFS, Some("C:/private")),
            action(IGNORE, Some("../private")),
            action(IGNORE, Some("Assets/")),
            action(LFS, Some("//private/f")),
            action(IGNORE, Some("private\n")),
            action(IGNORE, Some("Assets/\u{202e}private")),
        ]);
        let offered = Choices::new(&[issue], &OnboardChoices::default());
        let view = offered.view();
        assert_eq!(view.as_array().unwrap().len(), 4);
        assert!(!view.to_string().contains("private"));
        let req = json!({"choices":[view[0]["key"],view[1]["key"],view[2]["key"],view[3]["key"]]});
        let edits = offered.select(&req).unwrap();
        assert_eq!(edits.extra_lfs, ["Assets/衣装.psd"]);
        assert_eq!(edits.extra_ignore, ["Tools/"]);
        assert!(edits.append_gitignore_template && edits.append_gitattributes_template);
        let rechecked = Choices::new(&[], &edits);
        assert!(
            rechecked
                .view()
                .as_array()
                .unwrap()
                .iter()
                .all(|v| v["selected"] == true)
        );
        assert_eq!(rechecked.select(&req).unwrap(), edits);
        assert_eq!(
            rechecked.select(&json!({"choices":[]})).unwrap(),
            OnboardChoices::default()
        );
    }

    #[test]
    fn reject_unknown_duplicate_or_conflicting_edits() {
        let choices = Choices::new(
            &[issue(vec![
                action(LFS, Some("Assets/Hair/a")),
                action(IGNORE, Some("Assets/hair/a")),
                action(IGNORE, Some("Assets/Hair/")),
                action(IGNORE, Some("Assets/Hair/b")),
                action(LFS, Some("Assets/Hair/b.meta")),
            ])],
            &OnboardChoices::default(),
        );
        let items = choices.view();
        for keys in [
            json!(null),
            json!([0]),
            json!(["Assets/Hair/a"]),
            json!([items[0]["key"], items[0]["key"]]),
            json!([items[0]["key"], items[1]["key"]]),
            json!([items[0]["key"], items[2]["key"]]),
            json!([items[4]["key"], items[3]["key"]]),
        ] {
            assert!(choices.select(&json!({"choices":keys})).is_err());
        }
        assert!(
            choices
                .select(&json!({"choices":[items[0]["key"],items[3]["key"]]}))
                .is_ok()
        );
    }

    #[test]
    fn large_lists_keep_selected_edits_first() {
        let many = issue(
            (0..=LIMIT)
                .map(|i| action(IGNORE, Some(&format!("file-{i}"))))
                .collect(),
        );
        let selected = OnboardChoices {
            append_gitignore_template: true,
            ..Default::default()
        };
        let choices = Choices::new(&[many], &selected);
        assert!(choices.truncated());
        let view = choices.view();
        assert_eq!(view.as_array().unwrap().len(), LIMIT);
        assert_eq!(
            choices
                .select(&json!({"choices":[view[0]["key"]]}))
                .unwrap(),
            selected
        );
    }
}
