use super::*;
use std::fs;
use tempfile::TempDir;

const AVATAR: &str = "a2111111111111111111111111111111";
const OUTFIT: &str = "b2111111111111111111111111111111";
const HAT: &str = "c2111111111111111111111111111111";
const MAKEUP: &str = "d2111111111111111111111111111111";
const GENERATED: &str = "e2111111111111111111111111111111";

fn file(dir: &TempDir, path: &str, guid: &str, body: &str) {
    let base = dir.path().join("Assets");
    fs::write(base.join(path), body).unwrap();
    if !guid.is_empty() {
        fs::write(
            base.join(format!("{path}.meta")),
            format!("fileFormatVersion: 2\nguid: {guid}\n"),
        )
        .unwrap();
    }
}

fn part(id: i64, name: &str, parent: i64, active: i32) -> String {
    let transform = id + 1;
    format!(
        "--- !u!1 &{id}\nGameObject:\n  m_Name: {name}\n  m_IsActive: {active}\n--- !u!4 &{transform}\nTransform:\n  m_GameObject: {{fileID: {id}}}\n  m_Father: {{fileID: {parent}}}\n"
    )
}
fn avatar() -> String {
    part(1, "Base", 0, 1)
        + "--- !u!114 &3\nMonoBehaviour:\n  m_GameObject: {fileID: 1}\n  lipSync: 0\n  baseAnimationLayers: []\n"
}
fn instance(id: i64, name: &str, parent: i64, guid: &str) -> String {
    format!(
        "--- !u!1001 &{id}\nPrefabInstance:\n  m_Modification:\n    m_TransformParent: {{fileID: {parent}}}\n    m_Modifications:\n    - target: {{fileID: 1, guid: {guid}, type: 3}}\n      propertyPath: m_Name\n      value: {name}\n      objectReference: {{fileID: 0}}\n  m_SourcePrefab: {{fileID: 100100000, guid: {guid}, type: 3}}\n"
    )
}
fn project() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("Assets")).unwrap();
    file(&dir, "outfit.fbx", OUTFIT, "model");
    file(&dir, "hat.fbx", HAT, "hat");
    file(&dir, "a.prefab", AVATAR, &avatar());
    dir
}
fn read(dir: &TempDir) -> (Assets, Catalog) {
    let a = Assets::scan(dir.path(), |_, _| {}).unwrap();
    let c = discover(&a, "test", |_, _| {});
    (a, c)
}
#[test]
fn portrait_ids_follow_instances_across_save_rename_and_document_reordering() {
    let dir = project();
    let source = "Assets/demo.unity";
    let one = instance(10, "同名", 0, AVATAR);
    let two = instance(20, "同名", 0, AVATAR);
    file(&dir, "demo.unity", "", &(one.clone() + &two));
    let (_, first) = read(&dir);
    let id = |a: &Avatar| a.portrait.as_ref().unwrap().portrait_id.clone();
    assert_eq!(
        id(&first.avatars[0]),
        Portrait::new("test", source, 10 ^ 1).unwrap().portrait_id
    );
    assert_ne!(id(&first.avatars[0]), id(&first.avatars[1]));
    assert_ne!(id(&first.avatars[0]), id(&first.avatars[2]));
    file(
        &dir,
        "demo.unity",
        "",
        &(two + &one.replace("同名", "新しい名前")),
    );
    let (_, next) = read(&dir);
    assert_eq!(id(&first.avatars[0]), id(&next.avatars[1]));
    assert_eq!(id(&first.avatars[1]), id(&next.avatars[0]));
    assert_ne!(first.avatars[0].key, next.avatars[1].key);
}

fn selected(a: &Assets, c: &Catalog, i: usize) -> Evidence {
    read_selected(a, "test", &c.avatars[i].key, |_, _| {}).unwrap()
}
fn skin(id: i64, go: i64, guid: &str) -> String {
    format!(
        "--- !u!137 &{id}\nSkinnedMeshRenderer:\n  m_GameObject: {{fileID: {go}}}\n  m_Mesh: {{fileID: 5, guid: {guid}, type: 3}}\n"
    )
}
#[test]
fn repeated_scene_instances_have_distinct_children_and_tools() {
    let dir = project();
    file(
        &dir,
        "generated.prefab",
        GENERATED,
        &(part(1, "Generated", 0, 1) + &skin(3, 1, HAT)),
    );
    let scene = instance(10, "春", 0, AVATAR)
        + &instance(20, "冬", 0, AVATAR)
        + "--- !u!4 &11 stripped\nTransform:\n  m_CorrespondingSourceObject: {fileID: 2}\n  m_PrefabInstance: {fileID: 10}\n--- !u!114 &12 stripped\nMonoBehaviour:\n  m_CorrespondingSourceObject: {fileID: 3}\n  m_PrefabInstance: {fileID: 10}\n--- !u!4 &21 stripped\nTransform:\n  m_CorrespondingSourceObject: {fileID: 2}\n  m_PrefabInstance: {fileID: 20}\n"
        + &part(31, "Outfit", 11, 1)
        + &skin(33, 31, OUTFIT)
        + &part(41, "Hat", 21, 1)
        + &skin(43, 41, HAT)
        + &instance(50, "FX", 11, GENERATED)
        + &part(60, "Settings", 0, 1)
        + &format!(
            "--- !u!114 &62\nMonoBehaviour:\n  m_GameObject: {{fileID: 60}}\n  AV3Setting: {{fileID: 63}}\n--- !u!114 &63\nMonoBehaviour:\n  m_Script: {{fileID: 11500000, guid: {MAKEUP}, type: 3}}\n  TargetAvatar: {{fileID: 12}}\n  MARootObjectPrefab: {{fileID: 1, guid: {GENERATED}, type: 3}}\n"
        );
    file(&dir, "demo.unity", "", &scene);
    let (a, c) = read(&dir);
    assert_eq!(c.avatars.len(), 3);
    let x = selected(&a, &c, 0);
    let y = selected(&a, &c, 1);
    assert_eq!(x.name, "春");
    assert_eq!(y.name, "冬");
    assert_eq!(x.tools.len(), 1);
    assert!(x.tools[0].target && x.tools[0].output);
    assert!(y.tools.is_empty());
    assert!(
        x.refs
            .iter()
            .any(|r| r.guid == OUTFIT && r.asset_bytes == 5)
    );
    assert!(x.refs.iter().all(|r| r.guid != HAT && r.guid != GENERATED));
    assert!(y.refs.iter().any(|r| r.guid == HAT));
    assert!(y.refs.iter().all(|r| r.guid != OUTFIT));
    assert_eq!(
        fs::read_to_string(dir.path().join("Assets/demo.unity")).unwrap(),
        scene
    );
}
#[test]
fn hidden_root_toggle_conflict_and_inactive_item_are_distinct() {
    let dir = project();
    let scene = avatar().replace("m_IsActive: 1", "m_IsActive: 0")
        + &part(10, "衣装", 2, 0)
        + &skin(12, 10, OUTFIT)
        + &part(20, "帽子", 2, 0)
        + &skin(22, 20, HAT)
        + "--- !u!114 &30\nMonoBehaviour:\n  m_GameObject: {fileID: 1}\n  m_inverted: 0\n  m_objects:\n  - Object:\n      referencePath: 衣装\n      targetObject: {fileID: 10}\n    Active: 1\n";
    for conflict in [false, true] {
        let body = if conflict {
            scene.clone() + "  - Object:\n      targetObject: {fileID: 10}\n    Active: 0\n"
        } else {
            scene.clone()
        };
        file(&dir, "test.unity", "", &body);
        let (a, c) = read(&dir);
        assert!(!c.avatars[0].active);
        let e = selected(&a, &c, 0);
        assert!(
            e.refs
                .iter()
                .any(|r| r.guid == OUTFIT
                    && r.state == if conflict { "uncertain" } else { "toggle" })
        );
        assert!(
            e.refs
                .iter()
                .any(|r| r.guid == HAT && r.state == "hidden" && r.asset_bytes == 0)
        );
    }
}
#[test]
fn stale_nested_prefab_or_forged_choice_cannot_redirect_reads() {
    let dir = project();
    file(&dir, "demo.unity", "", &instance(10, "A", 0, AVATAR));
    let (a, c) = read(&dir);
    let k = &c.avatars[0].key;
    for bad in ["../../foo.unity", &"1".repeat(128)] {
        assert!(read_selected(&a, "test", bad, |_, _| {}).is_err());
    }
    assert!(read_selected(&a, "other", k, |_, _| {}).is_err());
    file(
        &dir,
        "a.prefab",
        AVATAR,
        &(avatar() + &part(12, "New", 2, 1)),
    );
    let (a, _) = read(&dir);
    assert!(read_selected(&a, "test", k, |_, _| {}).is_err());
}
#[test]
fn applied_variant_removes_old_renderer_and_replaces_material() {
    let dir = project();
    file(
        &dir,
        "makeup.mat",
        MAKEUP,
        &format!("Material:\n  m_Texture: {{fileID: 1, guid: {HAT}, type: 3}}\n"),
    );
    let base = avatar()
        + &skin(4, 1, HAT)
        + &skin(5, 1, OUTFIT)
        + &format!("  m_Materials:\n  - {{fileID: 10, guid: {OUTFIT}, type: 3}}\n");
    file(&dir, "a.prefab", AVATAR, &base);
    let variant=instance(10,"B",0,AVATAR).replace("  m_SourcePrefab:",&format!("    - target: {{fileID: 5, guid: {AVATAR}, type: 3}}\n      propertyPath: m_Materials.Array.data[0]\n      value:\n      objectReference: {{fileID: 10, guid: {MAKEUP}, type: 3}}\n    m_RemovedComponents:\n    - {{fileID: 4, guid: {AVATAR}, type: 3}}\n  m_SourcePrefab:"));
    file(&dir, "demo.unity", "", &variant);
    let (a, c) = read(&dir);
    let e = selected(&a, &c, 0);
    assert!(
        e.refs
            .iter()
            .any(|r| r.kind == "material" && r.guid == MAKEUP)
    );
    assert!(e.refs.iter().any(|r| r.kind == "texture" && r.guid == HAT));
    assert!(
        !e.refs
            .iter()
            .any(|r| r.kind == "mesh" && r.guid == HAT || r.kind == "material" && r.guid == OUTFIT)
    );
}
#[test]
fn cyclic_and_binary_sources_do_not_hide_a_valid_scene() {
    let dir = project();
    file(&dir, "a.prefab", AVATAR, &instance(10, "loop", 0, AVATAR));
    file(&dir, "b.unity", "", "\0\0\0");
    file(
        &dir,
        "c.unity",
        "",
        &(avatar() + &instance(99, "broken", 0, AVATAR)),
    );
    let (_, c) = read(&dir);
    assert_eq!(c.avatars.len(), 1);
    assert_eq!(c.avatars[0].source, "Assets/c.unity");
    assert!(!c.warnings.is_empty());
}

#[test]
fn nested_avatar_in_container_prefab_ignores_other_branches_and_bad_instances() {
    let dir = project();
    let bad = avatar() + &part(14, "orphan", 0, 1);
    file(&dir, "bad.prefab", GENERATED, &bad);
    let container = part(1, "Stage", 0, 1)
        + &instance(5, "A", 2, AVATAR)
        + &instance(6, "B", 2, GENERATED)
        + &part(12, "Unrelated", 2, 1)
        + &skin(14, 12, HAT);
    file(&dir, "container.prefab", "", &container);
    let (a, c) = read(&dir);
    let nested: Vec<_> = c
        .avatars
        .iter()
        .filter(|a| a.source == "Assets/container.prefab")
        .collect();
    assert_eq!(nested.len(), 1);
    let e = read_selected(&a, "test", &nested[0].key, |_, _| {}).unwrap();
    assert_eq!(e.name, "A");
    assert!(e.refs.iter().all(|r| r.guid != HAT));
    assert!(e.refs.iter().any(|r| r.guid == AVATAR));
}

// Each variant consists only of a PrefabInstance. It doesn't serialize a
// stripped Transform of its own until something references it in that file.
fn stripped_transform(id: i64, instance: i64, source: i64, guid: &str) -> String {
    format!(
        "--- !u!4 &{id} stripped\nTransform:\n  m_CorrespondingSourceObject: {{fileID: {source}, guid: {guid}, type: 3}}\n  m_PrefabInstance: {{fileID: {instance}}}\n"
    )
}

#[test]
fn variant_inherits_root_and_only_the_selected_instance_gets_its_scene_additions() {
    let dir = project();
    file(
        &dir,
        "variant.prefab",
        MAKEUP,
        &instance(100, "Variant", 0, AVATAR),
    );
    let scene = instance(500, "Spring", 0, MAKEUP)
        .replace("target: {fileID: 1,", "target: {fileID: 101,")
        + &instance(600, "Winter", 0, MAKEUP)
            .replace("target: {fileID: 1,", "target: {fileID: 101,")
        + &stripped_transform(510, 500, 102, MAKEUP)
        + &stripped_transform(610, 600, 102, MAKEUP)
        + &part(701, "Jacket", 510, 1)
        + &skin(703, 701, OUTFIT)
        + &instance(800, "Hat", 610, GENERATED);
    file(
        &dir,
        "hat.prefab",
        GENERATED,
        &(part(1, "Hat", 0, 1) + &skin(3, 1, HAT)),
    );
    file(&dir, "demo.unity", "", &scene);
    let (assets, c) = read(&dir);
    let spring = selected(&assets, &c, 0);
    let winter = selected(&assets, &c, 1);
    assert_eq!((&*spring.name, &*winter.name), ("Spring", "Winter"));
    assert!(
        spring
            .refs
            .iter()
            .any(|r| r.guid == OUTFIT && r.state == "active")
    );
    assert!(
        !spring
            .refs
            .iter()
            .any(|r| r.guid == HAT || r.guid == GENERATED)
    );
    assert!(winter.refs.iter().any(|r| r.guid == HAT));
    assert!(!winter.refs.iter().any(|r| r.guid == OUTFIT));
    let prefab = c
        .avatars
        .iter()
        .find(|a| a.source == "Assets/variant.prefab")
        .unwrap();
    let plain = read_selected(&assets, "test", &prefab.key, |_, _| {}).unwrap();
    assert!(!plain.refs.iter().any(|r| r.guid == HAT || r.guid == OUTFIT));
}

#[test]
fn nested_variant_resolves_signed_ids_and_applies_inherited_removals() {
    let dir = project();
    file(&dir, "a.prefab", AVATAR, &(avatar() + &skin(7, 1, HAT)));
    // Negative ID for the first variant; the inherited transform and
    // renderer in the second variant have fileIDs 386 and 391.
    file(
        &dir,
        "v1.prefab",
        MAKEUP,
        &instance(i64::MIN + 128, "V1", 0, AVATAR),
    );
    file(
        &dir,
        "v2.prefab",
        GENERATED,
        &instance(256, "V2", 0, MAKEUP).replace("target: {fileID: 1,", "target: {fileID: 129,"),
    );
    let scene=instance(1024,"Outer",0,GENERATED)
        .replace("target: {fileID: 1,", "target: {fileID: 385,")
        .replace("  m_SourcePrefab:",&format!("    m_RemovedComponents:\n    - {{fileID: 391, guid: {GENERATED}, type: 3}}\n  m_SourcePrefab:"))
        +&stripped_transform(1100,1024,386,GENERATED)
        +&part(1200,"Dress",1100,0)+&skin(1202,1200,OUTFIT);
    file(&dir, "demo.unity", "", &scene);
    let (a, c) = read(&dir);
    let e = selected(&a, &c, 0);
    assert_eq!(e.name, "Outer");
    assert!(
        e.refs
            .iter()
            .any(|r| r.guid == OUTFIT && r.state == "hidden")
    );
    assert!(!e.refs.iter().any(|r| r.guid == HAT));
}

#[test]
fn package_prefab_links_back_to_assets_without_becoming_a_product_or_source() {
    let dir = project();
    let package = dir.path().join("Packages").join("local.test");
    fs::create_dir_all(&package).unwrap();
    let dep = package.join("Toggle.prefab");
    fs::write(&dep, part(1, "Toggle", 0, 1) + &skin(3, 1, HAT)).unwrap();
    fs::write(
        package.join("Toggle.prefab.meta"),
        format!("guid: {GENERATED}\n"),
    )
    .unwrap();
    file(
        &dir,
        "scene.unity",
        "",
        &(avatar() + &instance(50, "attached", 2, GENERATED)),
    );
    let (a, c) = read(&dir);
    assert_eq!(a.sources(), ["Assets/a.prefab", "Assets/scene.unity"]);
    let e = selected(&a, &c, 0);
    assert!(e.refs.iter().any(|r| r.guid == HAT && r.kind == "mesh"));
    assert!(!e.refs.iter().any(|r| r.guid == GENERATED));
    assert!(e.warnings.iter().any(|w| w.contains("Toggle.prefab")));
    let untouched = selected(&a, &c, 1);
    assert!(
        !untouched
            .warnings
            .iter()
            .any(|w| w.contains("Toggle.prefab"))
    );
    assert!(!untouched.refs.iter().any(|r| r.guid == HAT));
    fs::write(&dep, part(1, "Modified", 0, 1)).unwrap();
    let (again, _) = read(&dir);
    assert!(read_selected(&again, "test", &c.avatars[0].key, |_, _| {}).is_err());
}

/// Compare an isolated Unity editor's GameObject IDs with the saved YAML.
/// Each TSV row is name, Assets-relative scene path and GlobalObjectId's
/// resolved local ID. Only pass data from disposable test projects.
#[test]
#[ignore = "requires a Unity portrait test project and its ids.tsv"]
fn portrait_scene_smoke() {
    let project = std::env::var_os("VRCLIBMAN_CHECK_PROJECT").unwrap();
    let path = Path::new(&project);
    let assets = Assets::scan(path, |_, _| {}).unwrap();
    let list = discover(&assets, "test", |_, _| {});
    let rows = fs::read_to_string(path.join("ids.tsv")).unwrap();
    let mut seen = std::collections::HashSet::new();
    for (i, line) in rows.lines().enumerate() {
        let fields: Vec<_> = line.split('\t').collect();
        assert_eq!(fields.len(), 3);
        let id = Portrait::new("test", fields[1], fields[2].parse().unwrap()).unwrap();
        assert!(seen.insert(id.portrait_id.clone()));
        assert!(
            list.avatars.iter().any(|a| a.name == fields[0]
                && a.source == fields[1]
                && a.portrait
                    .as_ref()
                    .is_some_and(|v| v.portrait_id == id.portrait_id)),
            "Unity row {i} did not match exactly"
        );
    }
    assert!(!seen.is_empty());
    println!("matched {} Unity objects", seen.len());
}

/// Opt-in local smoke test. No project names, titles or GUIDs are logged.
#[test]
#[ignore = "requires a local project, library and package index"]
fn saved_project_smoke() {
    use rusqlite::{Connection, OpenFlags};
    let open = |key: &str| {
        let connection = Connection::open_with_flags(
            std::env::var_os(key).unwrap(),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .unwrap();
        connection
            .execute_batch("PRAGMA query_only=ON; PRAGMA busy_timeout=5000;")
            .unwrap();
        connection
    };
    let db = open("VRCLIBMAN_CHECK_LIBRARY");
    let ix = open("VRCLIBMAN_CHECK_INDEX");
    let project = std::env::var_os("VRCLIBMAN_CHECK_PROJECT").unwrap();
    let assets = Assets::scan(Path::new(&project), |_, _| {}).unwrap();
    let list = discover(&assets, "test", |_, _| {});
    println!(
        "avatars={} warnings={}",
        list.avatars.len(),
        list.warnings.len()
    );
    assert!(!list.avatars.is_empty());
    let filter = std::env::var("VRCLIBMAN_CHECK_AVATAR").ok();
    let rows: Vec<_> = list
        .avatars
        .iter()
        .enumerate()
        .filter(|(_, a)| filter.as_ref().is_none_or(|name| &a.name == name))
        .take(10)
        .collect();
    assert!(!rows.is_empty(), "requested avatar missing");
    for (i, a) in rows {
        let e = read_selected(&assets, "test", &a.key, |_, _| {}).unwrap();
        let m = crate::avatar_set_match::resolve_readonly(&ix, &db, &e.refs, &e.tools).unwrap();
        let chosen: Vec<_> = m.items.iter().filter(|v| v.selected).collect();
        println!(
            "#{i} {} active={} refs={} warnings={} body={} selected={} files={} tools={} target+output={} package_prefabs={} unmatched={:?}",
            a.kind,
            a.active,
            e.refs.len(),
            e.warnings.len(),
            m.avatar_id.is_some(),
            chosen.len(),
            chosen.iter().map(|v| v.files.len()).sum::<usize>(),
            m.tools.len(),
            e.tools.iter().any(|t| t.target && t.output),
            e.warnings.iter().any(|v| v.starts_with("Packages 内の ")),
            m.unmatched_by_kind
        );
        for x in m.items {
            println!(
                "selected={} body={} files={} {:?}",
                x.selected,
                x.body,
                x.files.len(),
                x.evidence
            );
        }
    }
}
