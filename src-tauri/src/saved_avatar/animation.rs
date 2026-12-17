//! 保存済み Animator の入口から到達する Motion だけを調べる。
//! 相対パスの一意性、親の状態、MA との競合は呼び出し側で確認する。
use super::assets::Assets;
use super::text::{documents, field, items, reference, scalar};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Default)]
pub(super) struct Animation {
    pub clips: Vec<String>,
    pub enabled: Vec<String>,
    pub renderers: Vec<(String, i32)>,
    pub materials: Vec<(String, String)>,
    pub incomplete: bool,
}

// 生成された FX は多数の Clip をファイル内に持ち、100 MiB 近くになることがある。
const CONTROLLER_BYTES: usize = 112 * 1024 * 1024;
const CLIP_BYTES: usize = 8 * 1024 * 1024;
const TOTAL_BYTES: usize = 192 * 1024 * 1024;
const MAX_NODES: usize = 65_536;
const MAX_FILES: usize = 1024;
const MAX_BINDINGS: usize = 16_384;

pub(super) fn inspect(assets: &Assets, guid: &str) -> Animation {
    inspect_with(
        guid,
        |id| assets.path(id),
        |path, max| assets.read(path, max).ok(),
    )
}

type Object = (String, i64);

#[derive(Default)]
struct Graph {
    overrides: HashMap<Object, Object>,
    motions: VecDeque<Object>,
    seen: HashSet<Object>,
    result: Animation,
}

fn inspect_with<'a>(
    guid: &str,
    path: impl Fn(&str) -> Option<&'a str>,
    mut read: impl FnMut(&str, usize) -> Option<String>,
) -> Animation {
    let mut graph = Graph::default();
    let mut budget = TOTAL_BYTES;
    let mut load = |guid: &str, controller: bool| {
        let path = path(guid)?;
        let ext = path.rsplit_once('.')?.1;
        let max = if ext.eq_ignore_ascii_case("controller") {
            CONTROLLER_BYTES
        } else if (!controller
            && (ext.eq_ignore_ascii_case("anim") || ext.eq_ignore_ascii_case("asset")))
            || (controller && ext.eq_ignore_ascii_case("overrideController"))
        {
            CLIP_BYTES
        } else {
            return None;
        };
        let text = read(path, max.min(budget))?;
        budget = budget.checked_sub(text.len())?;
        Some((ext, text))
    };
    let controller = (|| {
        let (ext, text) = load(guid, true)?;
        if ext.eq_ignore_ascii_case("overrideController") {
            let (base, id) = graph.parse_overrides(&text)?;
            let (ext, source) = load(&base, true)?;
            if !ext.eq_ignore_ascii_case("controller") {
                return None;
            }
            graph.walk(&base, &source, id, Node::Controller);
        } else {
            graph.walk(guid, &text, 0, Node::Controller);
        }
        Some(())
    })();
    if controller.is_none() {
        return Animation {
            incomplete: true,
            ..Animation::default()
        };
    }
    while let Some((id, file)) = graph.motions.pop_front() {
        let Some((_, text)) = load(&id, false) else {
            graph.result.incomplete = true;
            continue;
        };
        graph.walk(&id, &text, file, Node::Motion);
    }
    let mut result = graph.result;
    result.clips.sort_unstable();
    result.clips.dedup();
    result.enabled.sort_unstable();
    result.enabled.dedup();
    result.renderers.sort_unstable();
    result.renderers.dedup();
    result.materials.sort_unstable();
    result.materials.dedup();
    result
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Node {
    Controller,
    Machine,
    State,
    Edge(i64),
    Motion,
}

impl Graph {
    // 同じ .controller に複数の Clip があるので GUID だけで差し替えない。
    fn parse_overrides(&mut self, text: &str) -> Option<Object> {
        let doc = documents(text).find(|d| d.class == 221 && !d.stripped)?;
        let (id, base) = reference(field(doc.body, "m_Controller")?);
        if base.is_empty() || id == 0 {
            return None;
        }
        for item in items(doc.body, "m_Clips") {
            let (original, src) = reference(field(item, "m_OriginalClip")?);
            let (replacement, dst) = reference(field(item, "m_OverrideClip")?);
            if replacement == 0 {
                continue;
            }
            if original == 0
                || src.is_empty()
                || dst.is_empty()
                || self.overrides.len() >= MAX_NODES
                || self
                    .overrides
                    .insert((src.into(), original), (dst.into(), replacement))
                    .is_some()
            {
                return None;
            }
        }
        Some((base.into(), id))
    }

    fn walk(&mut self, guid: &str, text: &str, mut id: i64, start: Node) {
        let mut nodes = HashMap::new();
        for doc in documents(text) {
            if doc.stripped {
                continue;
            }
            if nodes.len() >= MAX_NODES || nodes.insert(doc.id, (doc.class, doc.body)).is_some() {
                self.result.incomplete = true;
                return;
            }
            if start == Node::Controller && id == 0 && doc.class == 91 {
                id = doc.id;
            }
        }
        // Exit の遷移は子ではなく親のマシンに記録される。子の入口に着いただけではたどらない。
        let mut owners = HashMap::new();
        let mut exits = HashMap::new();
        for (&machine, &(class, body)) in &nodes {
            if class != 1107 {
                continue;
            }
            for item in items(body, "m_ChildStates") {
                let (state, source) = reference(field(item, "m_State").unwrap_or(""));
                if state != 0 && source.is_empty() && owners.insert(state, machine).is_some() {
                    self.result.incomplete = true;
                    return;
                }
            }
            for pair in items(body, "m_StateMachineTransitions") {
                let (child, source) = reference(field(pair, "first").unwrap_or(""));
                if child != 0 && source.is_empty() && exits.insert(child, (machine, pair)).is_some()
                {
                    self.result.incomplete = true;
                    return;
                }
            }
            if exits.len() + owners.len() > MAX_NODES {
                self.result.incomplete = true;
                return;
            }
        }
        let mut exited = HashSet::new();
        let mut pending = VecDeque::from([(id, start)]);
        let mut visited = HashSet::new();
        while let Some((id, kind)) = pending.pop_front() {
            if !visited.insert(id) {
                continue;
            }
            let Some(&(class, body)) = nodes.get(&id) else {
                self.result.incomplete = true;
                continue;
            };
            let mut follow = |value: &str, next: Node| {
                let (mut target, external) = reference(value);
                if target == 0 {
                    return;
                }
                // 壊れた外部参照を、たまたま ID が一致したローカルの Clip にしない。
                if external.is_empty() && value.contains("guid:") {
                    self.result.incomplete = true;
                    return;
                }
                let mut source = if external.is_empty() { guid } else { external };
                if next == Node::Motion
                    && !self.overrides.is_empty()
                    && let Some((dst, replacement)) = self.overrides.get(&(source.into(), target))
                {
                    source = dst;
                    target = *replacement;
                }
                if source == guid {
                    if pending.len() < MAX_NODES {
                        pending.push_back((target, next));
                    } else {
                        self.result.incomplete = true;
                    }
                } else if next != Node::Motion || self.seen.len() >= MAX_FILES {
                    self.result.incomplete = true;
                } else {
                    let key = (source.to_owned(), target);
                    if self.seen.insert(key.clone()) {
                        self.motions.push_back(key);
                    }
                }
            };
            match (kind, class) {
                (Node::Controller, 91) => {
                    for layer in items(body, "m_AnimatorLayers") {
                        if field(layer, "m_SyncedLayerIndex").is_none_or(|v| v == "-1") {
                            follow(field(layer, "m_StateMachine").unwrap_or(""), Node::Machine);
                        }
                    }
                }
                (Node::Machine, 1107) => {
                    follow(field(body, "m_DefaultState").unwrap_or(""), Node::State);
                    for key in ["m_AnyStateTransitions", "m_EntryTransitions"] {
                        for edge in items(body, key) {
                            follow(edge, Node::Edge(id));
                        }
                    }
                }
                (Node::Edge(owner), 1101 | 1109) => {
                    if field(body, "m_Mute").is_some_and(|v| v != "0") {
                        continue;
                    }
                    if field(body, "m_IsExit").is_some_and(|v| v != "0") {
                        if exited.insert(owner)
                            && let Some(&(parent, pair)) = exits.get(&owner)
                        {
                            for edge in items(pair, "second") {
                                follow(edge, Node::Edge(parent));
                            }
                        }
                    } else {
                        follow(field(body, "m_DstState").unwrap_or(""), Node::State);
                        follow(
                            field(body, "m_DstStateMachine").unwrap_or(""),
                            Node::Machine,
                        );
                    }
                }
                (Node::State, 1102) => {
                    follow(field(body, "m_Motion").unwrap_or(""), Node::Motion);
                    for edge in items(body, "m_Transitions") {
                        follow(edge, Node::Edge(owners.get(&id).copied().unwrap_or(0)));
                    }
                }
                (Node::Motion, 206) => {
                    for child in items(body, "m_Childs") {
                        follow(field(child, "m_Motion").unwrap_or(""), Node::Motion);
                    }
                }
                (Node::Motion, 74) => {
                    self.result.clips.push(guid.into());
                    self.result.curves(body);
                }
                _ => self.result.incomplete = true,
            }
        }
    }
}

impl Animation {
    fn curves(&mut self, body: &str) {
        if !body.contains("m_IsActive")
            && !body.contains("m_Enabled")
            && !body.contains("m_Materials.Array.data[")
        {
            return;
        }
        // m_EditorCurves は重複する編集用データ。再生用の配列を優先する。
        let floats = if field(body, "m_FloatCurves").is_some() {
            "m_FloatCurves"
        } else {
            "m_EditorCurves"
        };
        for (key, pointer) in [(floats, false), ("m_PPtrCurves", true)] {
            for binding in items(body, key) {
                let Some(class) = field(binding, "classID").and_then(|v| v.parse::<i32>().ok())
                else {
                    continue;
                };
                let renderer = matches!(class, 23 | 96 | 120 | 137 | 199 | 212);
                let attr = field(binding, "attribute").unwrap_or("");
                let is_active = class == 1 && attr == "m_IsActive";
                if pointer {
                    if !renderer
                        || attr
                            .strip_prefix("m_Materials.Array.data[")
                            .and_then(|s| s.strip_suffix(']'))
                            .and_then(|s| s.parse::<u32>().ok())
                            .is_none()
                    {
                        continue;
                    }
                } else if !(is_active || renderer && attr == "m_Enabled") {
                    continue;
                }
                let Some(path) = field(binding, "path").map(scalar) else {
                    continue;
                };
                if path.len() > 4096
                    || self.enabled.len() + self.renderers.len() + self.materials.len()
                        >= MAX_BINDINGS
                {
                    self.incomplete = true;
                    return;
                }
                if pointer {
                    for frame in items(binding, "curve") {
                        let (id, mat) = reference(field(frame, "value").unwrap_or(""));
                        if id != 0 && !mat.is_empty() {
                            if self.materials.len() >= MAX_BINDINGS {
                                self.incomplete = true;
                                return;
                            }
                            self.materials.push((path.clone(), mat.into()));
                        }
                    }
                } else if items(binding, "m_Curve").any(|frame| {
                    field(frame, "value")
                        .and_then(|v| v.parse::<f32>().ok())
                        .is_some_and(|v| v.is_finite() && v >= 0.5)
                }) {
                    if is_active {
                        self.enabled.push(path);
                    } else {
                        self.renderers.push((path, class));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONTROLLER: &str = "11111111111111111111111111111111";
    const CLIP: &str = "22222222222222222222222222222222";
    const OVERRIDE: &str = "33333333333333333333333333333333";
    const TREE: &str = "44444444444444444444444444444444";
    const MAT: &str = "55555555555555555555555555555555";

    fn run(id: &str, sources: &[(&str, &str, &str)]) -> Animation {
        inspect_with(
            id,
            |key| sources.iter().find(|s| s.0 == key).map(|s| s.1),
            |path, max| {
                let text = sources.iter().find(|s| s.1 == path)?.2;
                (text.len() <= max).then(|| text.to_string())
            },
        )
    }

    const START: &str = "--- !u!91 &9100000
AnimatorController:
  m_AnimatorLayers:
  - serializedVersion: 5
    m_StateMachine: {fileID: 10}
    m_SyncedLayerIndex: -1
  - serializedVersion: 5
    m_StateMachine: {fileID: 999}
    m_SyncedLayerIndex: 0
--- !u!1107 &10
AnimatorStateMachine:
  m_ChildStates:
  - serializedVersion: 1
    m_State: {fileID: 2}
  m_DefaultState: {fileID: 1}
";

    const CLIP_DATA: &str = r#"--- !u!74 &7400000
AnimationClip:
  m_FloatCurves:
  - serializedVersion: 2
    curve:
      m_Curve:
      - time: 0
        value: 0
      - time: 1
        value: 0.5
    attribute: m_IsActive
    path: "Outfit/\u8863\u88c5"
    classID: 1
  - curve:
      m_Curve:
      - time: 1
        value: 0
        inSlope: 1
    attribute: m_IsActive
    path: Storage
    classID: 1
  - curve:
      m_Curve:
      - time: 0
        value: 1
    attribute: m_Enabled
    path: Body
    classID: 137
  - curve:
      m_Curve:
      - time: 0
        value: 1
    attribute: m_Enabled
    path: Script
    classID: 114
  m_PPtrCurves:
  - curve:
    - time: 0
      value: {fileID: 2100000, guid: 55555555555555555555555555555555, type: 2}
    - time: 1
      value: {fileID: 0}
    attribute: m_Materials.Array.data[0]
    path: Body
    classID: 137
  m_EditorCurves:
  - curve:
      m_Curve:
      - time: 1
        value: 1
    attribute: m_IsActive
    path: Storage
    classID: 1
"#;

    #[test]
    fn follows_only_live_edges_and_keeps_enabled_components_separate() {
        let mut controller = START.to_owned();
        controller.push_str(
            "  m_AnyStateTransitions:
  - {fileID: 6}
  m_EntryTransitions:
  - {fileID: 7}
--- !u!1102 &1
AnimatorState:
  m_Transitions:
  - {fileID: 5}
  m_Motion: {fileID: 0}
--- !u!1102 &2
AnimatorState:
  m_Motion: {fileID: 20}
--- !u!74 &20
AnimationClip:
  m_FloatCurves: []
--- !u!1101 &5
AnimatorStateTransition:
  m_DstState: {fileID: 2}
  m_IsExit: 1
--- !u!1101 &6
AnimatorStateTransition:
  m_DstState: {fileID: 2}
  m_Mute: 1
--- !u!1109 &7
AnimatorTransition:
  m_DstStateMachine: {fileID: 8}
--- !u!1107 &8
AnimatorStateMachine:
  m_DefaultState: {fileID: 9}
--- !u!1102 &9
AnimatorState:
  m_Motion: {fileID: -12, guid: 44444444444444444444444444444444, type: 2}
",
        );
        let tree = "--- !u!206 &-12
BlendTree:
  m_Childs:
  - serializedVersion: 2
    m_Motion: {fileID: -12}
  - serializedVersion: 2
    m_Motion: {fileID: 7400000, guid: 22222222222222222222222222222222, type: 2}
";
        let result = run(
            CONTROLLER,
            &[
                (CONTROLLER, "A.controller", &controller),
                (TREE, "B.asset", tree),
                (CLIP, "C.anim", &CLIP_DATA.replace('\n', "\r\n")),
            ],
        );
        assert!(!result.incomplete);
        assert_eq!(result.clips, [CLIP]);
        assert_eq!(result.enabled, ["Outfit/衣装"]);
        assert_eq!(result.renderers, [("Body".into(), 137)]);
        assert_eq!(result.materials, [("Body".into(), MAT.into())]);
    }

    #[test]
    fn nested_exit_follows_only_reachable_unmuted_machine_transitions() {
        let controller = format!(
            "{START}{}",
            r#"  m_StateMachineTransitions:
  - first: {fileID: 11}
    second:
    - {fileID: 31}
--- !u!1102 &1
AnimatorState:
  m_Transitions:
  - {fileID: 20}
--- !u!1101 &20
AnimatorStateTransition:
  m_DstStateMachine: {fileID: 12}
--- !u!1107 &11
AnimatorStateMachine:
  m_StateMachineTransitions:
  - first: {fileID: 12}
    second:
    - {fileID: 30}
--- !u!1107 &12
AnimatorStateMachine:
  m_ChildStates:
  - serializedVersion: 1
    m_State: {fileID: 3}
  m_DefaultState: {fileID: 3}
--- !u!1102 &3
AnimatorState:
  m_Transitions:
  - {fileID: 21}
--- !u!1101 &21
AnimatorStateTransition:
  m_IsExit: 1
  m_Mute: 0
--- !u!1109 &30
AnimatorTransition:
  m_IsExit: 1
--- !u!1109 &31
AnimatorTransition:
  m_DstState: {fileID: 2}
  m_Mute: 0
--- !u!1102 &2
AnimatorState:
  m_Motion: {fileID: 7400000, guid: 22222222222222222222222222222222, type: 2}
"#
        );
        let inspect = |text: &str| {
            run(
                CONTROLLER,
                &[
                    (CONTROLLER, "A.controller", text),
                    (CLIP, "C.anim", CLIP_DATA),
                ],
            )
        };
        let result = inspect(&controller);
        assert!(!result.incomplete);
        assert_eq!(result.enabled, ["Outfit/衣装"]);
        assert_eq!(result.materials, [("Body".into(), MAT.into())]);
        for muted in [
            controller.replacen("m_Mute: 0", "m_Mute: 1", 1),
            controller.replace(
                "m_DstState: {fileID: 2}\n  m_Mute: 0",
                "m_DstState: {fileID: 2}\n  m_Mute: 1",
            ),
        ] {
            assert!(inspect(&muted).clips.is_empty());
        }
    }

    #[test]
    fn override_replaces_only_the_matching_subasset_and_null_keeps_original() {
        let controller = START.to_owned()
            + "--- !u!1102 &1
AnimatorState:
  m_Motion: {fileID: 31}
--- !u!206 &31
BlendTree:
  m_Childs:
  - m_Motion: {fileID: 41}
  - m_Motion: {fileID: 42}
--- !u!74 &41
AnimationClip:
  m_FloatCurves:
  - curve:
      m_Curve:
      - time: 0
        value: 1
    attribute: m_IsActive
    path: Replaced
    classID: 1
--- !u!74 &42
AnimationClip:
  m_FloatCurves: []
";
        let overrides = "--- !u!221 &22100000
AnimatorOverrideController:
  m_Controller: {fileID: 9100000, guid: 11111111111111111111111111111111, type: 2}
  m_Clips:
  - m_OriginalClip: {fileID: 41, guid: 11111111111111111111111111111111, type: 2}
    m_OverrideClip: {fileID: 7400000, guid: 22222222222222222222222222222222, type: 2}
  - m_OriginalClip: {fileID: 42, guid: 11111111111111111111111111111111, type: 2}
    m_OverrideClip: {fileID: 0}
";
        let files = [
            (OVERRIDE, "O.overrideController", overrides),
            (CONTROLLER, "A.controller", &controller),
            (CLIP, "C.anim", CLIP_DATA),
        ];
        let result = run(OVERRIDE, &files);
        assert!(!result.incomplete);
        assert_eq!(result.clips, [CONTROLLER, CLIP]);
        assert_eq!(result.enabled, ["Outfit/衣装"]);
        let missing = run(OVERRIDE, &files[..2]);
        assert!(missing.incomplete);
        assert!(missing.enabled.is_empty());
        assert_eq!(missing.clips, [CONTROLLER]);
    }

    #[test]
    fn duplicate_local_ids_and_broken_links_do_not_enable_objects() {
        let controller = START.to_owned()
            + "--- !u!1102 &1
AnimatorState:
  m_Motion: {fileID: 7400000}
--- !u!1102 &1
AnimatorState:
  m_Motion: {fileID: 7400000}
" + CLIP_DATA;
        let duplicate = run(CONTROLLER, &[(CONTROLLER, "A.controller", &controller)]);
        assert!(duplicate.incomplete);
        assert!(duplicate.enabled.is_empty());
        assert!(run(CONTROLLER, &[(CONTROLLER, "A.controller", START)]).incomplete);
        let damaged = START.to_owned()
            + "--- !u!1102 &1
AnimatorState:
  m_Motion: {fileID: 7400000, guid: broken, type: 2}
" + CLIP_DATA;
        let broken = run(CONTROLLER, &[(CONTROLLER, "A.controller", &damaged)]);
        assert!(broken.incomplete);
        assert!(broken.enabled.is_empty());
    }
}
