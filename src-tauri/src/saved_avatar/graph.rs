//! Expand a file in its own fileID namespace for each instance. A stripped
//! Transform or GameObject aliases the corresponding object in that instance,
//! never a same-numbered object from a different scene or instance.
use super::{
    assets::Assets,
    text::{Doc, documents, field, items as entries, reference, scalar},
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

const MAX_OBJECTS: usize = 100_000;
const MAX_BYTES: usize = 96 * 1024 * 1024;
const LIMIT: &str = "入れ子またはオブジェクト数が上限を超えています";
const INVALID: &str = "シーンまたは Prefab の構造を確認できません";
pub(super) const MAX_SOURCE: usize = 32 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Record {
    pub class: i32,
    // GameObject's local ID in the containing saved source, independent of
    // document order, name or stripped Transform aliases.
    pub local_id: i64,
    // GameObjects have a parent; components have an owner.
    pub parent: Option<usize>,
    pub owner: Option<usize>,
    pub removed: bool,
    pub off: bool,
    pub name: String,
    pub prefabs: Vec<String>,
    pub mesh: String,
    pub materials: Vec<String>,
    pub descriptor: bool,
    pub humanoid: bool,
    pub controllers: Vec<String>,
    pub default_layers: HashSet<usize>,
    pub custom: bool,
    pub basis: Basis,
    pub menu: Option<bool>,
    pub switches: Vec<Switch>,
    pub settings: Option<usize>,
    pub target: Option<usize>,
    pub output: String,
    pub script: String,
}

#[derive(Default)]
pub(super) enum Basis {
    #[default]
    Local,
    Root,
    Target(Option<usize>, String),
}
pub(super) struct Switch {
    pub target: Option<usize>,
    pub path: String,
    pub active: bool,
    pub inverted: bool,
}
pub(super) struct Graph {
    pub records: Vec<Record>,
    pub incomplete: bool,
    pub digest: Sha256,
    remaining: usize,
    instances: usize,
}
#[derive(Default)]
struct Scope {
    ids: HashMap<i64, usize>,
    roots: Vec<usize>,
    model: bool,
}

impl Scope {
    // A PrefabInstance in a prefab gives inherited objects local fileIDs even
    // when Unity writes no stripped document for them. The next level refers
    // to those IDs in the immediate source prefab's namespace. Materialize the
    // aliases once per level so overrides, removals and added children agree.
    fn inherit(&mut self, instances: &HashMap<i64, Scope>, explicit: &HashSet<i64>) {
        let mut ambiguous = HashSet::new();
        for (&instance, child) in instances {
            for (&source, &record) in &child.ids {
                let id = (instance ^ source) & i64::MAX;
                if id == 0 || explicit.contains(&id) || ambiguous.contains(&id) {
                    continue;
                }
                if let Some(prev) = self.ids.insert(id, record)
                    && prev != record
                {
                    // Never choose between instances based on map iteration order.
                    self.ids.remove(&id);
                    ambiguous.insert(id);
                }
            }
        }
    }
}

fn value<'a>(s: &'a str, key: &str) -> &'a str {
    field(s, key).unwrap_or_default()
}
fn local(s: &str, key: &str) -> i64 {
    let (id, guid) = reference(value(s, key));
    if guid.is_empty() { id } else { 0 }
}
fn asset(s: &str) -> String {
    let (id, guid) = reference(s);
    if id == 0 { String::new() } else { guid.into() }
}
fn slot<T: Default>(items: &mut Vec<T>, i: usize, v: T) {
    if i < 256 {
        if items.len() <= i {
            items.resize_with(i + 1, T::default);
        }
        items[i] = v;
    }
}
impl Record {
    fn parse(doc: &Doc<'_>, ids: &HashMap<i64, usize>) -> Self {
        let s = doc.body;
        let link = |s: &str, key: &str| ids.get(&local(s, key)).copied();
        let mut r = Record {
            class: doc.class,
            ..Default::default()
        };
        if doc.class == 1 {
            r.local_id = doc.id;
            r.name = scalar(value(s, "m_Name"));
            r.off = value(s, "m_IsActive") == "0";
            return r;
        }
        r.owner = link(s, "m_GameObject");
        r.off = value(s, "m_Enabled") == "0";
        match doc.class {
            23 | 33 | 137 | 96 | 120 | 199 | 212 => {
                r.mesh = asset(value(s, "m_Mesh"));
                r.materials = entries(s, "m_Materials")
                    .take(256)
                    .map(|row| asset(row.trim()))
                    .collect();
            }
            95 => {
                r.humanoid = !asset(value(s, "m_Avatar")).is_empty();
                r.controllers.push(asset(value(s, "m_Controller")));
            }
            114 => {
                r.descriptor = field(s, "baseAnimationLayers").is_some()
                    && [
                        "lipSync",
                        "ViewPosition",
                        "expressionsMenu",
                        "customizeAnimationLayers",
                    ]
                    .iter()
                    .any(|k| field(s, k).is_some());
                if r.descriptor {
                    r.custom = value(s, "customizeAnimationLayers") != "0";
                    for (i, row) in entries(s, "baseAnimationLayers").take(256).enumerate() {
                        r.controllers.push(asset(value(row, "animatorController")));
                        if value(row, "isDefault") == "1" {
                            r.default_layers.insert(i);
                        }
                    }
                } else if field(s, "pathMode").is_some() && field(s, "animator").is_some() {
                    r.basis = match value(s, "pathMode") {
                        "1" => Basis::Root,
                        "0" => {
                            let rel = s.split_once("relativePathRoot:").map_or("", |(_, v)| v);
                            Basis::Target(
                                link(rel, "targetObject"),
                                scalar(value(rel, "referencePath")),
                            )
                        }
                        _ => return r,
                    };
                    r.controllers.push(asset(value(s, "animator")));
                }
                if field(s, "m_inverted").is_some() {
                    let inverted = value(s, "m_inverted") == "1";
                    for item in entries(s, "m_objects").take(1024) {
                        if item.starts_with("Object:") && field(item, "Active").is_some() {
                            r.switches.push(Switch {
                                target: link(item, "targetObject"),
                                path: scalar(value(item, "referencePath")),
                                active: value(item, "Active") == "1",
                                inverted,
                            });
                        }
                    }
                }
                if let Some((_, control)) = s.split_once("\n  Control:")
                    && field(s, "MenuSource").is_some()
                {
                    r.menu = Some(!r.off && matches!(value(control, "type"), "101" | "102"));
                }
                r.settings = link(s, "AV3Setting");
                if field(s, "TargetAvatar").is_some() && field(s, "MARootObjectPrefab").is_some() {
                    r.target = link(s, "TargetAvatar");
                    r.output = asset(value(s, "MARootObjectPrefab"));
                    r.script = asset(value(s, "m_Script"));
                }
            }
            _ => {}
        }
        r
    }

    fn patch(&mut self, key: &str, v: &str, obj: &str) {
        let array = key.split_once(".Array.data[").and_then(|(k, s)| {
            let (idx, tail) = s.split_once(']')?;
            Some((k, idx.parse::<usize>().ok()?, tail))
        });
        match key {
            "m_Name" if self.class == 1 => self.name = scalar(v),
            "m_IsActive" if self.class == 1 => self.off = v == "0",
            "m_Enabled" if self.class != 1 => self.off = v == "0",
            "m_Controller" | "animator" => slot(&mut self.controllers, 0, asset(obj)),
            "m_Mesh" => self.mesh = asset(obj),
            "customizeAnimationLayers" => self.custom = v == "1",
            "m_Materials.Array.size" => {
                if let Ok(n) = v.parse::<usize>() {
                    self.materials.resize(n.min(256), String::new());
                }
            }
            _ => match array {
                Some(("m_Materials", i, "")) => slot(&mut self.materials, i, asset(obj)),
                Some(("baseAnimationLayers", i, ".animatorController")) => {
                    slot(&mut self.controllers, i, asset(obj))
                }
                Some(("baseAnimationLayers", i, ".isDefault")) => {
                    if v == "1" {
                        self.default_layers.insert(i);
                    } else {
                        self.default_layers.remove(&i);
                    }
                }
                _ => {}
            },
        }
    }
}

impl Graph {
    pub fn load(assets: &Assets, source: &str, text: &str) -> Result<Self, String> {
        let mut g = Self {
            records: vec![],
            incomplete: false,
            digest: Sha256::new(),
            remaining: MAX_BYTES,
            instances: 0,
        };
        let top = g.expand(assets, source, text, &mut vec![])?;
        if !is_scene(source)
            && let Some(guid) = assets.guid(source)
        {
            for root in top.roots {
                g.records[root].prefabs.push(guid.to_string());
            }
        }
        Ok(g)
    }

    fn expand(
        &mut self,
        assets: &Assets,
        path: &str,
        text: &str,
        stack: &mut Vec<String>,
    ) -> Result<Scope, String> {
        if stack.len() >= 24 || self.instances >= 4096 || stack.iter().any(|p| p == path) {
            return Err(LIMIT.into());
        }
        self.remaining = self.remaining.checked_sub(text.len()).ok_or(LIMIT)?;
        self.instances += 1;
        stack.push(path.into());
        self.digest.update(path.as_bytes());
        self.digest.update([0]);
        self.digest.update(assets.guid(path).unwrap_or_default());
        self.digest.update([0]);
        self.digest.update(text.as_bytes());
        self.digest.update([0]);
        let docs: Vec<_> = documents(text).take(MAX_OBJECTS + 1).collect();
        if docs.is_empty() {
            return Err(INVALID.into());
        }
        if self.records.len() + docs.len() > MAX_OBJECTS {
            return Err(LIMIT.into());
        }
        let mut scope = Scope::default();
        let mut instances = HashMap::new();
        let mut seen = HashSet::new();
        for d in &docs {
            if d.id == 0 || !seen.insert(d.id) {
                return Err(INVALID.into());
            }
            if d.stripped || matches!(d.class, 4 | 224) {
                continue;
            }
            if d.class == 1001 {
                let guid = asset(value(d.body, "m_SourcePrefab"));
                let Some(source) = assets.path(&guid) else {
                    self.incomplete = true;
                    continue;
                };
                let previous = self.records.len();
                let child = if source.to_ascii_lowercase().ends_with(".prefab") {
                    if stack.iter().any(|p| p == source) {
                        self.incomplete = true;
                        continue;
                    }
                    let Ok(body) = assets.read(source, MAX_SOURCE.min(self.remaining)) else {
                        self.incomplete = true;
                        continue;
                    };
                    let depth = stack.len();
                    match self.expand(assets, source, &body, stack) {
                        Ok(child) => child,
                        Err(e) if e == INVALID => {
                            // A malformed instance must not leak detached objects into
                            // the current scene, or suppress its other avatars.
                            self.records.truncate(previous);
                            stack.truncate(depth);
                            self.incomplete = true;
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                } else if matches!(
                    source
                        .rsplit('.')
                        .next()
                        .unwrap_or("")
                        .to_ascii_lowercase()
                        .as_str(),
                    "fbx" | "obj" | "dae" | "blend" | "glb" | "gltf"
                ) {
                    // Imported model bones are not present in text. Keep the model as one
                    // part, and never apply arbitrary child active flags to its root.
                    let root = self.records.len();
                    self.records.push(Record {
                        class: 1,
                        mesh: guid.clone(),
                        ..Default::default()
                    });
                    let mut model = Scope {
                        model: true,
                        roots: vec![root],
                        ..Default::default()
                    };
                    if let Some(rename) = entries(d.body, "m_Modifications")
                        .find(|m| value(m, "propertyPath") == "m_Name")
                    {
                        let source_id = reference(value(rename, "target")).0;
                        self.records[root].local_id = source_id;
                        model.ids.insert(source_id, root);
                    }
                    model
                } else {
                    self.incomplete = true;
                    continue;
                };
                if child.roots.len() != 1 {
                    self.records.truncate(previous);
                    self.incomplete = true;
                    continue;
                }
                let root = child.roots[0];
                // Unity GlobalObjectId combines a source object and a prefab
                // instance. Carry this through variants, also for the outer scene.
                for record in &mut self.records[previous..] {
                    if record.local_id != 0 {
                        record.local_id = (record.local_id ^ d.id) & i64::MAX;
                    }
                }
                self.records[root].prefabs.push(guid.clone());
                self.apply(d.body, &child, &guid);
                instances.insert(d.id, child);
            } else if matches!(d.class, 1 | 23 | 33 | 95 | 96 | 114 | 120 | 137 | 199 | 212) {
                scope.ids.insert(d.id, self.records.len());
                self.records.push(Record::default());
            }
        }
        if stack.len() > 1 {
            scope.inherit(&instances, &seen);
        }
        // All instance aliases are known before linking regular components, added
        // children and instance parents, regardless of their order on disk.
        for d in docs.iter().filter(|d| d.stripped) {
            let src = reference(value(d.body, "m_CorrespondingSourceObject")).0;
            let instance = local(d.body, "m_PrefabInstance");
            if let Some(child) = instances.get(&instance)
                && let Some(&id) = child.ids.get(&src).or_else(|| {
                    (child.model && matches!(d.class, 1 | 4 | 224)).then_some(&child.roots[0])
                })
            {
                scope.ids.insert(d.id, id);
            }
        }
        for d in docs
            .iter()
            .filter(|d| !d.stripped && matches!(d.class, 4 | 224))
        {
            if let Some(&go) = scope.ids.get(&local(d.body, "m_GameObject")) {
                scope.ids.insert(d.id, go);
            }
        }
        for d in docs
            .iter()
            .filter(|d| !d.stripped && !matches!(d.class, 4 | 224 | 1001))
        {
            if let Some(&record) = scope.ids.get(&d.id) {
                self.records[record] = Record::parse(d, &scope.ids);
            }
        }
        for d in docs.iter().filter(|d| !d.stripped) {
            let (go, parent) = match d.class {
                1001 => (
                    instances.get(&d.id).and_then(|c| c.roots.first()),
                    local(d.body, "m_TransformParent"),
                ),
                4 | 224 => (scope.ids.get(&d.id), local(d.body, "m_Father")),
                _ => continue,
            };
            let Some(&go) = go else {
                continue;
            };
            if parent == 0 {
                scope.roots.push(go);
            } else if let Some(&p) = scope.ids.get(&parent) {
                self.records[go].parent = Some(p);
            } else {
                self.records[go].removed = true;
                self.incomplete = true;
            }
        }
        stack.pop();
        Ok(scope)
    }

    fn apply(&mut self, s: &str, child: &Scope, guid: &str) {
        for patch in entries(s, "m_Modifications") {
            let (id, src) = reference(value(patch, "target"));
            if !src.is_empty() && src != guid {
                continue;
            }
            let key = value(patch, "propertyPath");
            let obj = value(patch, "objectReference");
            if let Some(&idx) = child.ids.get(&id) {
                self.records[idx].patch(key, value(patch, "value"), obj);
            } else if child.model && key.starts_with("m_Materials.Array.data[") {
                let root = &mut self.records[child.roots[0]];
                if root.materials.len() < 256 {
                    root.materials.push(asset(obj));
                }
            }
        }
        for key in ["m_RemovedComponents", "m_RemovedGameObjects"] {
            for item in entries(s, key) {
                let (id, src) = reference(item);
                if (src.is_empty() || src == guid)
                    && let Some(&idx) = child.ids.get(&id)
                {
                    self.records[idx].removed = true;
                }
            }
        }
    }
}
pub(super) fn is_scene(path: &str) -> bool {
    path.to_ascii_lowercase().ends_with(".unity")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_ids_never_replace_explicit_objects_or_guess_between_instances() {
        // Both instances expose 101 and 102. 101 already has an explicit
        // object; 102 is ambiguous; the other IDs are unique.
        let child = |ids| Scope {
            ids: HashMap::from(ids),
            ..Default::default()
        };
        let instances = HashMap::from([
            (100, child([(1, 1), (2, 2), (3, 3)])),
            (96, child([(5, 4), (6, 5), (8, 6)])),
        ]);
        let mut scope = Scope::default();
        scope.ids.insert(101, 10);
        scope.inherit(&instances, &HashSet::from([101]));
        assert_eq!(scope.ids, HashMap::from([(101, 10), (103, 3), (104, 6)]));
    }
}
