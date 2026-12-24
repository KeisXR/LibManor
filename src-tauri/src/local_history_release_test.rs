//! Optional release check. Input directories are disposable, offline snapshots
//! of the same project, captured with the packaged Unity editor extension.
use super::{engine, file_diff_cache};
use crate::local_history_visual_diff::{diff_visual_snapshots, merge_structured_diffs};
use crate::local_history_visuals::{
    self as visuals, AutoCaptureInput, BindingBasis, VisualEvalMode,
};
use libmanor_history::{CaptureReason, Store};
use std::{fs, path::PathBuf};

#[test]
#[ignore = "requires isolated Unity captures and the Git extracted from the Windows installer"]
fn local_history_release_avatar_roundtrip() {
    let root = PathBuf::from(std::env::var_os("HISTORY_RELEASE_FIXTURE").unwrap());
    let git = root.join("NSIS/git/git.exe");
    engine::verify_bundled_git_runtime(&git, true).unwrap();
    let opts = engine::unity_open_options(git, None, None);
    let output = root.join("Result");
    fs::create_dir(&output).expect("use a fresh output directory");
    let path = output.join("store");
    let cache = visuals::display_cache_root(&output);
    let mut store = Store::create(&path, "release", "Release", opts.clone()).unwrap();
    let mut capture = |input: &str, label: &str| {
        let project = root.join(input);
        assert!(!project.join("Temp/UnityLockfile").exists());
        let point = store.capture(&project, CaptureReason::Manual).unwrap();
        assert!(point.published && store.verify(&point.point_id).unwrap());
        let read = |name: &str| fs::read(root.join(label).join(name)).unwrap();
        let record = visuals::record_auto_capture(
            &path,
            &cache,
            store.store_id(),
            AutoCaptureInput {
                avatar_id: "av_release".into(),
                display_name: None,
                source_scene: None,
                object_id: None,
                binding_basis: BindingBasis::ExactCapture,
                point_id: Some(point.point_id.clone()),
                content_id: Some(point.content_id.clone()),
                op_id: Some(point.op_id.clone()),
                captured_at: None,
                full_body_bytes: Some(read("full.png")),
                face_closeup_bytes: Some(read("face.png")),
                framing_anchor: None,
                capture_spec_version: Some(1),
                overflow_detected: false,
                eval_mode: Some(VisualEvalMode::SavedAssets),
                capture_duration_ms: None,
                unity_version: None,
                color_space: None,
                plugin_versions: Default::default(),
                material_snapshot: Some(serde_json::from_slice(&read("materials.json")).unwrap()),
                note: None,
            },
        )
        .unwrap();
        eprintln!(
            "point {label}: verified, {} bytes reread",
            point.reread_bytes
        );
        (point, record.visual_id)
    };
    let (a, left) = capture("Before", "A");
    let (b, right) = capture("Project", "B");
    assert_ne!(a.content_id, b.content_id);
    drop(store);

    let mut store = Store::open(&path, opts).unwrap();
    store.recover().unwrap();
    let (live, _) = engine::read_live_for_visuals(&store, None).unwrap();
    assert_eq!(live.len(), 2);
    let cmp = visuals::compare_visuals_with_context(
        &path,
        &cache,
        store.store_id(),
        &left,
        &right,
        &live,
        || engine::read_dead_for_visuals(&store),
        None,
        None,
    )
    .unwrap();
    for (side, id) in [(&cmp.left, &a.point_id), (&cmp.right, &b.point_id)] {
        assert_eq!(side.record.point_id.as_ref(), Some(id));
        assert_eq!(side.restore_state, visuals::VisualRestoreState::Restorable);
        for image in [&side.full_body_path, &side.face_path] {
            assert!(image::open(image.as_ref().unwrap()).unwrap().width() > 0);
        }
    }
    assert_ne!(cmp.left.full_body_path, cmp.right.full_body_path);
    let snapshots = diff_visual_snapshots(
        cmp.left_material_snapshot.as_ref(),
        cmp.right_material_snapshot.as_ref(),
    );
    let files = engine::build_file_structured_diff(
        &store,
        &file_diff_cache::Cache::default(),
        &live,
        &a.point_id,
        &b.point_id,
    )
    .unwrap();
    let changed = |diff: &crate::local_history_visual_diff::VisualStructuredDiff| {
        diff.materials
            .iter()
            .filter(|m| m.color_changes.iter().any(|c| c.property_name == "_Color"))
            .map(|m| m.path.clone())
            .collect::<std::collections::BTreeSet<_>>()
    };
    assert!(!changed(&files).is_empty(), "no saved color change");
    assert_eq!(changed(&files), changed(&snapshots));
    let merged = merge_structured_diffs(files, snapshots);
    eprintln!("matched color changes: {}", changed(&merged).len());
    let plan = store
        .plan_export(&a.point_id, &output.join("Restored"))
        .unwrap();
    store.export(&plan).unwrap();
    assert!(store.verify(&b.point_id).unwrap());
}
