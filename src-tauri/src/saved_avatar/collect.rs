//! Mirror the live collector's evidence rules. Only walk down from one avatar,
//! never follow arbitrary serialized references into the rest of the project.
use super::{
    Avatar, Evidence, Observation, ToolObservation, animation,
    assets::Assets,
    graph::{Basis, Graph, Record},
    text::reference,
};
use std::collections::{BTreeSet, HashMap, HashSet};

struct Tree<'a> {
    rows: &'a [Record],
    root: usize,
    members: Vec<usize>,
    components: Vec<Vec<usize>>,
    names: HashMap<(usize, &'a str), Option<usize>>,
    inside: HashSet<usize>,
    blocked: HashSet<usize>,
    enabled: HashSet<usize>,
    uncertain: HashSet<usize>,
    swaps: HashMap<usize, Vec<String>>,
}

impl<'a> Tree<'a> {
    fn new(rows: &'a [Record], root: usize) -> Self {
        let mut children = vec![vec![]; rows.len()];
        let mut components = vec![vec![]; rows.len()];
        for (i, r) in rows.iter().enumerate().filter(|(_, r)| !r.removed) {
            if let Some(parent) = r.parent {
                children[parent].push(i);
            }
            if let Some(go) = r.owner {
                components[go].push(i);
            }
        }
        let mut members = vec![];
        let mut names = HashMap::new();
        let mut inside = HashSet::new();
        let mut stack = vec![(root, 0)];
        while let Some((id, depth)) = stack.pop() {
            if depth >= 256 || !inside.insert(id) {
                continue;
            }
            members.push(id);
            for &child in &children[id] {
                if components[child].iter().any(|&c| rows[c].descriptor) {
                    continue;
                }
                names
                    .entry((id, rows[child].name.as_str()))
                    .and_modify(|v| *v = None)
                    .or_insert(Some(child));
                stack.push((child, depth + 1));
            }
        }
        Self {
            rows,
            root,
            members,
            components,
            names,
            inside,
            blocked: HashSet::new(),
            enabled: HashSet::new(),
            uncertain: HashSet::new(),
            swaps: HashMap::new(),
        }
    }
    fn path(&self, mut start: usize, path: &str) -> Option<usize> {
        if path == "$$$AVATAR_ROOT$$$" {
            return Some(self.root);
        }
        if !path.is_empty() {
            for bit in path.split('/') {
                start = (*self.names.get(&(start, bit))?)?;
            }
        }
        self.usable(start).then_some(start)
    }
    fn usable(&self, go: usize) -> bool {
        self.inside.contains(&go) && !self.blocked.contains(&go)
    }
    fn ancestors(&self, id: usize) -> impl Iterator<Item = usize> + '_ {
        std::iter::successors(Some(id), |&i| self.rows[i].parent)
            .take_while(|&i| i != self.root)
            .take(256)
    }
    fn state(&self, id: usize, renderer: Option<usize>) -> &'static str {
        let mut conditions = 0;
        for i in renderer.into_iter().chain(self.ancestors(id)) {
            if !self.rows[i].off {
                continue;
            }
            if self.uncertain.contains(&i) {
                return "uncertain";
            }
            if !self.enabled.contains(&i) {
                return "hidden";
            }
            conditions += 1;
        }
        match conditions {
            0 => "active",
            1 => "toggle",
            _ => "uncertain",
        }
    }
    fn tools(&mut self, out: &mut Vec<ToolObservation>) {
        let mut outputs = HashSet::new();
        let prefabs: HashSet<_> = self
            .members
            .iter()
            .flat_map(|&i| &self.rows[i].prefabs)
            .collect();
        for r in self
            .rows
            .iter()
            .filter(|r| !r.removed && r.class == 114 && r.owner.is_some())
        {
            let Some(settings) = r.settings.map(|s| &self.rows[s]) else {
                continue;
            };
            if settings.removed || settings.script.is_empty() {
                continue;
            }
            let target = settings.target.is_some_and(|c| {
                self.rows[c].descriptor
                    && self.rows[c].owner == Some(self.root)
                    && !self.rows[c].removed
            });
            let output = !settings.output.is_empty() && prefabs.contains(&settings.output);
            if output {
                outputs.insert(&settings.output);
            }
            if (target || output)
                && !out
                    .iter()
                    .any(|t| t.target == target && t.output == output && t.guid == settings.script)
            {
                out.push(ToolObservation {
                    kind: "faceEmo".into(),
                    target,
                    output,
                    guid: settings.script.clone(),
                });
            }
        }
        for &go in &self.members {
            if go != self.root
                && (self.rows[go]
                    .parent
                    .is_some_and(|p| self.blocked.contains(&p))
                    || self.rows[go].prefabs.iter().any(|p| outputs.contains(p)))
            {
                self.blocked.insert(go);
            }
        }
    }
    fn switches(&mut self) {
        let mut controlled = HashSet::new();
        let mut changes = vec![];
        for &go in &self.members {
            if !self.usable(go) {
                continue;
            }
            for &i in &self.components[go] {
                let c = &self.rows[i];
                if c.off {
                    continue;
                }
                for s in &c.switches {
                    let target = if let Some(t) = s.target {
                        self.usable(t).then_some(t)
                    } else {
                        self.path(self.root, &s.path)
                    };
                    let Some(t) = target.filter(|&t| t != self.root) else {
                        continue;
                    };
                    if !controlled.insert(t) || self.enabled.contains(&t) {
                        self.uncertain.insert(t);
                    }
                    if s.active {
                        changes.push((go, t, s.inverted));
                    }
                }
            }
        }
        for (go, t, inverted) in changes {
            let mut menus = 0;
            let known = !inverted
                && self.ancestors(go).all(|i| {
                    if controlled.contains(&i) {
                        return false;
                    }
                    if let Some(ok) = self.components[i].iter().find_map(|&c| self.rows[c].menu) {
                        menus += 1;
                        return ok && menus == 1;
                    }
                    !self.rows[i].off
                });
            if known {
                self.enabled.insert(t);
            } else {
                self.uncertain.insert(t);
            }
        }
    }
    fn renderer(&self, go: usize, class: Option<i32>) -> Option<usize> {
        let mut found = self.components[go]
            .iter()
            .copied()
            .filter(|&c| self.rows[c].renderer() && class.is_none_or(|k| self.rows[c].class == k));
        let first = found.next()?;
        found.next().is_none().then_some(first)
    }
    fn motions(
        &mut self,
        out: &mut Collector<'_>,
        mut progress: impl FnMut(u32, u32),
    ) -> Result<(), String> {
        let mut controllers = vec![];
        let mut seen = HashSet::new();
        for &go in &self.members {
            if !self.usable(go) {
                continue;
            }
            for &id in &self.components[go] {
                let c = &self.rows[id];
                if c.off
                    || c.controllers.is_empty()
                    || (c.descriptor && (!c.custom || go != self.root))
                    || (c.class == 114 && self.state(go, None) != "active")
                {
                    continue;
                }
                let basis = match &c.basis {
                    Basis::Local => go,
                    Basis::Root => self.root,
                    Basis::Target(id, path) => {
                        let Some(basis) = id
                            .or_else(|| {
                                if path.is_empty() {
                                    Some(go)
                                } else {
                                    self.path(self.root, path)
                                }
                            })
                            .filter(|&i| self.usable(i))
                        else {
                            continue;
                        };
                        basis
                    }
                };
                for (idx, guid) in c.controllers.iter().enumerate() {
                    if !guid.is_empty()
                        && !c.default_layers.contains(&idx)
                        && seen.insert((basis, guid))
                    {
                        controllers.push((basis, guid, self.state(basis, None)));
                    }
                }
            }
        }
        let total = controllers.len() as u32;
        let mut cache = HashMap::new();
        let mut budget = 512 * 1024 * 1024u64;
        let mut bindings = 0;
        for (i, (basis, guid, state)) in controllers.into_iter().enumerate() {
            progress(i as u32 + 1, total);
            out.part += 1;
            out.push("controller", guid, state)?;
            if state != "active" {
                continue;
            }
            if !cache.contains_key(guid) {
                let Some(remaining) = budget.checked_sub(out.assets.bytes(guid)) else {
                    out.incomplete = true;
                    break;
                };
                if cache.len() >= 128 {
                    out.incomplete = true;
                    break;
                }
                budget = remaining;
                cache.insert(guid, animation::inspect(out.assets, guid));
            }
            let motion = &cache[guid];
            out.incomplete |= motion.incomplete;
            bindings += motion.enabled.len() + motion.renderers.len() + motion.materials.len();
            if bindings > 65_536 {
                out.incomplete = true;
                break;
            }
            for clip in &motion.clips {
                out.push("clip", clip, state)?;
            }
            for path in &motion.enabled {
                if let Some(id) = self.path(basis, path) {
                    self.enabled.insert(id);
                }
            }
            for (path, class) in &motion.renderers {
                if let Some(renderer) = self
                    .path(basis, path)
                    .and_then(|go| self.renderer(go, Some(*class)))
                {
                    self.enabled.insert(renderer);
                }
            }
            for (path, mat) in &motion.materials {
                if let Some(renderer) = self
                    .path(basis, path)
                    .and_then(|go| self.renderer(go, None))
                {
                    self.swaps.entry(renderer).or_default().push(mat.clone());
                }
            }
        }
        Ok(())
    }
}
impl Record {
    fn renderer(&self) -> bool {
        matches!(self.class, 23 | 96 | 120 | 137 | 199 | 212)
    }
}

struct Collector<'a> {
    assets: &'a Assets,
    refs: Vec<Observation>,
    package_prefabs: BTreeSet<String>,
    part: u32,
    incomplete: bool,
    textures: HashMap<String, Vec<String>>,
    budget: usize,
}
impl Collector<'_> {
    fn push(&mut self, kind: &str, guid: &str, state: &str) -> Result<(), String> {
        let Some(path) = self.assets.path(guid) else {
            return Ok(());
        };
        // Follow package components, materials and animation bindings, but a
        // shared package is not evidence for buying a product bundling it.
        if path.starts_with("Packages/") {
            if matches!(kind, "prefab" | "root") && path.to_ascii_lowercase().ends_with(".prefab") {
                let name = path.rsplit('/').next().unwrap_or_default();
                self.package_prefabs.insert(name.chars().take(80).collect());
            }
            return Ok(());
        }
        if self.refs.len() >= 16384 {
            return Err("参照が多すぎます。対象のアバターを確認してください".into());
        }
        self.refs.push(Observation {
            part: self.part,
            kind: kind.into(),
            guid: guid.into(),
            state: state.into(),
            asset_bytes: if matches!(state, "active" | "toggle") {
                self.assets.bytes(guid)
            } else {
                0
            },
        });
        Ok(())
    }
    fn material(&mut self, guid: &str, state: &str) -> Result<(), String> {
        self.push("material", guid, state)?;
        if !self.textures.contains_key(guid) {
            let Some(path) = self
                .assets
                .path(guid)
                .filter(|s| s.to_ascii_lowercase().ends_with(".mat"))
            else {
                return Ok(());
            };
            let mut textures = vec![];
            if let Ok(s) = self.assets.read(path, self.budget.min(4 * 1024 * 1024)) {
                self.budget -= s.len();
                for line in s.lines() {
                    if let Some(v) = line.trim_start().strip_prefix("m_Texture:") {
                        let (id, g) = reference(v);
                        if id != 0 && !g.is_empty() {
                            textures.push(g.to_string());
                        }
                    }
                }
                textures.sort_unstable();
                textures.dedup();
            } else {
                self.incomplete = true;
            }
            self.textures.insert(guid.into(), textures);
        }
        for g in self.textures[guid].clone() {
            self.push("texture", &g, state)?;
        }
        Ok(())
    }
}

pub(super) fn collect(
    assets: &Assets,
    g: &Graph,
    root: usize,
    avatar: Avatar,
    progress: impl FnMut(u32, u32),
) -> Result<Evidence, String> {
    let mut tree = Tree::new(&g.records, root);
    let mut out = Collector {
        assets,
        refs: vec![],
        package_prefabs: BTreeSet::new(),
        part: 0,
        incomplete: g.incomplete,
        textures: HashMap::new(),
        budget: 64 * 1024 * 1024,
    };
    let mut tools = vec![];
    tree.tools(&mut tools);
    tree.motions(&mut out, progress)?;
    tree.switches();
    let mut drawn = HashSet::new();
    for &go in &tree.members {
        if !tree.usable(go) {
            continue;
        }
        let node = &g.records[go];
        let model = (!node.mesh.is_empty()).then_some(go);
        for id in model.into_iter().chain(
            tree.components[go]
                .iter()
                .copied()
                .filter(|&i| g.records[i].renderer()),
        ) {
            out.part += 1;
            let state = tree.state(go, (id != go).then_some(id));
            for ancestor in tree.ancestors(go) {
                for prefab in &g.records[ancestor].prefabs {
                    drawn.insert(ancestor);
                    out.push("prefab", prefab, state)?;
                }
            }
            let r = &g.records[id];
            let mesh = if r.class == 23 {
                tree.components[go]
                    .iter()
                    .map(|&i| &g.records[i])
                    .find(|r| r.class == 33)
                    .map_or("", |r| r.mesh.as_str())
            } else {
                &r.mesh
            };
            out.push("mesh", mesh, state)?;
            // FBX submesh visibility isn't serialized, so don't promote its
            // per-renderer material overrides on an inferred model node.
            for mat in &r.materials {
                out.material(mat, if id == go { "uncertain" } else { state })?;
            }
            if let Some(swaps) = tree.swaps.get(&id) {
                for mat in swaps {
                    out.material(
                        mat,
                        if state == "active" {
                            "toggle"
                        } else {
                            "uncertain"
                        },
                    )?;
                }
            }
        }
    }
    for &go in &tree.members {
        if !tree.usable(go) || drawn.contains(&go) {
            continue;
        }
        for guid in &g.records[go].prefabs {
            out.part += 1;
            out.push(
                if go == root { "root" } else { "prefab" },
                guid,
                tree.state(go, None),
            )?;
        }
    }
    let mut warnings = assets.warnings();
    if !out.package_prefabs.is_empty() {
        let names = out
            .package_prefabs
            .iter()
            .take(5)
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join("、");
        let extra = out.package_prefabs.len().saturating_sub(5);
        let more = if extra > 0 {
            format!(" ほか{extra}件")
        } else {
            String::new()
        };
        warnings.push(format!(
            "Packages 内の {names}{more} は参照のみです。一括 Import には含みません。"
        ));
    }
    if out.incomplete {
        warnings.push(
            "一部の参照やアニメーションを確認できませんでした。選択内容をご確認ください。".into(),
        );
    }
    if tree
        .members
        .iter()
        .any(|&go| !g.records[go].mesh.is_empty())
    {
        warnings.push("モデル内部の表示状態は保存済みデータだけでは判断できないため、モデル単位で照合しています。".into());
    }
    Ok(Evidence {
        name: avatar.name,
        source: avatar.source,
        refs: out.refs,
        tools,
        warnings,
    })
}
