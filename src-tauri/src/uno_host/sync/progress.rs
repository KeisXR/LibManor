//! Keep a single latest sample per active operation. The project path is only
//! an internal key. UI rows are addressed by the reviewed plan's targetIndex.
use super::{CHANGED, Plan, Review, Target};
use crate::project_sync::progress::{format_detail, format_label};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};
use vcc_git_sync::{pathsafe, progress::SyncProgress};

pub(super) fn check_review(
    review: Option<&Review>,
    running: &Plan,
    req: &Value,
) -> Result<(), String> {
    let review = review.ok_or(CHANGED)?;
    if req["revision"] != review.revision
        || req["id"] != json!(review.id)
        || &review.plan != running
    {
        return Err(CHANGED.into());
    }
    Ok(())
}

#[derive(Clone)]
struct Job {
    sample: SyncProgress,
    sent: Instant,
}

#[derive(Clone, Default)]
pub(super) struct Jobs {
    // Foreground before background, even for concurrent jobs on one project.
    active: BTreeMap<(bool, Option<String>, String), Job>,
}

fn key(path: &Path) -> String {
    // The engine's lexical key does not stat the project on each event.
    pathsafe::path_key(path).unwrap_or_else(|_| path.to_string_lossy().into_owned())
}

fn display(sample: &SyncProgress) -> Value {
    json!({
        "background": sample.background,
        "done": sample.done,
        "label": format_label(sample),
        "detail": format_detail(sample),
        "current": sample.current,
        "total": sample.total,
        "bytesDone": sample.bytes_done,
        "bytesTotal": sample.bytes_total,
        "percent": sample.percent.map(|n| n.min(100)),
    })
}

impl Jobs {
    pub(super) fn record(&mut self, mut sample: SyncProgress) -> Option<Value> {
        if sample.background && sample.project.is_none() {
            return None;
        }
        let path = sample.project.take().map(|s| key(Path::new(&s)));
        let id = (sample.background, path, sample.operation.clone());
        // Use only shared operation/stage labels and numbers. The engine's
        // free text and diagnostic must never appear in the trial pipe.
        sample.message.clear();
        sample.error = sample.error.map(|_| String::new());
        if sample.done {
            self.active.remove(&id);
            return (!sample.background).then(|| display(&sample));
        }
        let now = Instant::now();
        let mut sent = now;
        let mut publish = !sample.background;
        if publish
            && let Some(last) = self.active.get(&id)
            && last.sample.stage == sample.stage
            && now.duration_since(last.sent) < Duration::from_millis(80)
        {
            sent = last.sent;
            publish = false;
        }
        let update = publish.then(|| display(&sample));
        self.active.insert(id, Job { sample, sent });
        update
    }

    pub(super) fn has_background(&self) -> bool {
        self.active.keys().any(|(background, _, _)| *background)
    }

    fn matching(&self, target: &Target) -> impl Iterator<Item = &SyncProgress> {
        let stored = key(&target.path);
        let resolved = key(&target.resolved);
        self.active.iter().filter_map(move |((_, path, _), job)| {
            let path = path.as_ref()?;
            (path == &stored || path == &resolved).then_some(&job.sample)
        })
    }

    pub(super) fn background_for(&self, target: &Target) -> bool {
        self.matching(target).any(|s| s.background)
    }

    pub(super) fn for_target(&self, target: &Target) -> Vec<Value> {
        self.matching(target).map(display).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(root: &Path, parent: &str) -> Target {
        Target {
            path: root.join(parent).join("SameName"),
            resolved: root.join(parent).join("resolved").join("SameName"),
            project_id: None,
            remote: None,
        }
    }

    fn sample(path: &Path) -> SyncProgress {
        SyncProgress {
            operation: "sync".into(),
            project: Some(path.display().to_string()),
            stage: "lfs_upload".into(),
            message: "private-message".into(),
            current: 2,
            total: Some(5),
            bytes_done: Some(1024),
            bytes_total: Some(2048),
            percent: Some(50),
            background: true,
            done: false,
            error: None,
        }
    }

    #[test]
    fn concurrent_progress_uses_full_identity_and_only_background_blocks_stop() {
        let root = tempfile::tempdir().unwrap();
        let a = target(root.path(), "one");
        let b = target(root.path(), "two");
        let mut jobs = Jobs::default();
        let mut background = sample(&a.resolved);
        assert!(jobs.record(background.clone()).is_none());
        let mut foreground = SyncProgress {
            background: false,
            ..background.clone()
        };
        let line = jobs.record(foreground.clone()).unwrap();
        assert_eq!(line["detail"], "大きなファイルを送信中 · 1 KB / 2 KB (50%)");
        assert_eq!(line["label"], "同期中");
        assert_eq!(line["total"], 5);
        assert_eq!(line["bytesDone"], 1024);
        assert!(!line.to_string().contains("SameName"));
        assert!(!line.to_string().contains("private-message"));
        assert_eq!(jobs.for_target(&a)[0], line);
        assert_eq!(jobs.for_target(&a).len(), 2);
        assert!(jobs.for_target(&b).is_empty());
        let mut second = SyncProgress {
            operation: "push".into(),
            ..background.clone()
        };
        jobs.record(second.clone());
        background.done = true;
        assert!(jobs.record(background).is_none());
        assert!(jobs.has_background() && jobs.background_for(&a));
        assert!(!jobs.background_for(&b));
        second.done = true;
        second.error = Some("private-error".into());
        jobs.record(second);
        assert!(!jobs.has_background());
        assert_eq!(jobs.for_target(&a), vec![line]);
        foreground.done = true;
        foreground.error = Some("private-error".into());
        let finished = jobs.record(foreground).unwrap();
        assert_eq!(finished["done"], true);
        assert!(!finished.to_string().contains("private-error"));
        assert!(jobs.for_target(&a).is_empty());
    }

    #[test]
    fn unknown_stages_and_unscoped_jobs_never_publish_paths_or_free_text() {
        let mut jobs = Jobs::default();
        let event = SyncProgress {
            operation: "https://user:secret@example.test".into(),
            project: None,
            stage: "private-directory".into(),
            bytes_done: None,
            bytes_total: None,
            percent: Some(150),
            ..sample(Path::new("not-used"))
        };
        assert!(jobs.record(event.clone()).is_none() && !jobs.has_background());
        let mut event = SyncProgress {
            background: false,
            ..event
        };
        let line = jobs.record(event.clone()).unwrap();
        assert_eq!(line["label"], "処理中");
        assert_eq!(line["detail"], "2 / 5 (100%)");
        assert_eq!(line["percent"], 100);
        assert!(!line.to_string().contains("secret"));
        event.done = true;
        assert_eq!(jobs.record(event).unwrap()["done"], true);
        assert!(jobs.active.is_empty());
    }

    #[test]
    fn polling_requires_the_same_review_and_cannot_consume_it() {
        let root = tempfile::tempdir().unwrap();
        let plan = |name| Plan {
            config: [0; 32],
            targets: vec![target(root.path(), name)],
        };
        let mut review = Review {
            revision: "valid".into(),
            id: Some("current".into()),
            launch_version: None,
            plan: plan("one"),
            book: Default::default(),
        };
        let request = json!({"revision":"valid", "id":"current"});
        let running = plan("one");
        assert!(check_review(None, &running, &request).is_err());
        for req in [
            json!({"revision":"valid"}),
            json!({"revision":"old","id":"current"}),
        ] {
            assert!(check_review(Some(&review), &running, &req).is_err());
        }
        assert!(check_review(Some(&review), &plan("two"), &request).is_err());
        for _ in 0..2 {
            check_review(Some(&review), &running, &request).unwrap();
        }
        review.id = None;
        check_review(Some(&review), &running, &json!({"revision":"valid"})).unwrap();
        assert!(check_review(Some(&review), &running, &request).is_err());
    }
}
