using System;
using System.Collections.Generic;
using UnityEditor;
using UnityEditor.Animations;
using UnityEngine;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    internal sealed partial class AvatarSetCollector
    {
        readonly HashSet<Object> on = new HashSet<Object>();
        readonly HashSet<Object> uncertain = new HashSet<Object>();
        readonly Dictionary<Renderer, HashSet<Material>> swapped = new Dictionary<Renderer, HashSet<Material>>();
        readonly List<(Transform source, Transform target, bool active, bool inverted)> switches =
            new List<(Transform, Transform, bool, bool)>();
        readonly HashSet<(Transform, RuntimeAnimatorController)> controllers = new HashSet<(Transform, RuntimeAnimatorController)>();

        // 非表示のルートを選んだ場合にも、その子の構成は同じ。複数の独立した
        // 条件が同時に成立するかは断言できないので、候補に留める。
        string State(Transform target, Renderer renderer = null)
        {
            int conditions = 0;
            if (renderer && !renderer.enabled)
            {
                if (!on.Contains(renderer)) return "hidden";
                conditions++;
            }
            for (var t = target; t && t != Root.transform; t = t.parent)
            {
                if (t.gameObject.activeSelf) continue;
                if (uncertain.Contains(t)) return "uncertain";
                if (!on.Contains(t)) return "hidden";
                conditions++;
            }
            return conditions == 0 ? "active" : conditions == 1 ? "toggle" : "uncertain";
        }

        // Transform.Find は同名の先頭を返す。経路だけで 1 個に決まらない指定を根拠にしない。
        Transform UniquePath(Transform origin, string path)
        {
            if (string.IsNullOrEmpty(path)) return origin;
            foreach (var name in path.Split('/'))
            {
                Transform found = null;
                foreach (Transform child in origin)
                {
                    if (child.name != name) continue;
                    if (found) return null;
                    found = child;
                }
                if (!found || !members.Contains(found)) return null;
                origin = found;
            }
            return origin;
        }

        Transform AvatarReference(SerializedProperty reference, Transform fallback = null)
        {
            if (reference == null) return fallback;
            var direct = reference.FindPropertyRelative("targetObject")?.objectReferenceValue as GameObject;
            if (direct) return members.Contains(direct.transform) ? direct.transform : null;
            var path = reference.FindPropertyRelative("referencePath")?.stringValue;
            if (string.IsNullOrEmpty(path)) return fallback;
            return path == "$$$AVATAR_ROOT$$$" ? Root.transform : UniquePath(Root.transform, path);
        }

        void ReadToggle(MonoBehaviour component)
        {
            using var data = new SerializedObject(component);
            var items = data.FindProperty("m_objects");
            if (items == null || !items.isArray) return;
            var inverted = data.FindProperty("m_inverted")?.boolValue ?? false;
            for (int i = 0; i < items.arraySize; i++)
            {
                var item = items.GetArrayElementAtIndex(i);
                var target = AvatarReference(item.FindPropertyRelative("Object"));
                var active = item.FindPropertyRelative("Active");
                if (target && target != Root.transform && active != null)
                    switches.Add((component.transform, target, active.boolValue, inverted));
            }
        }

        static string EnumName(SerializedProperty property)
        {
            if (property == null || property.propertyType != SerializedPropertyType.Enum) return "";
            var index = property.enumValueIndex;
            return index < 0 || index >= property.enumNames.Length ? "" : property.enumNames[index];
        }

        void ResolveModularSwitches()
        {
            var controlled = new HashSet<Transform>();
            foreach (var change in switches)
                if (!controlled.Add(change.target) || on.Contains(change.target)) uncertain.Add(change.target);
            foreach (var change in switches)
            {
                if (!change.active || uncertain.Contains(change.target)) continue;
                bool known = !change.inverted;
                int menus = 0;
                for (var t = change.source; known && t && t != Root.transform; t = t.parent)
                {
                    if (controlled.Contains(t)) { known = false; break; }
                    var menu = ComponentOf(t, ModularAvatar + "MenuItem");
                    if (menu)
                    {
                        using var settings = new SerializedObject(menu);
                        var type = EnumName(settings.FindProperty("Control.type"));
                        known = menu.enabled && (type == "Toggle" || type == "Button") && ++menus == 1;
                    }
                    else if (!t.gameObject.activeSelf) known = false;
                }
                if (known) on.Add(change.target);
                else uncertain.Add(change.target);
            }
        }

        IEnumerable<int> InspectSwitches(Transform t)
        {
            var animator = t.GetComponent<Animator>();
            if (animator && animator.enabled)
                foreach (var n in InspectController(t, animator.runtimeAnimatorController)) yield return n;

            foreach (var component in t.GetComponents<MonoBehaviour>())
            {
                if (!component || !component.enabled) continue;
                var type = component.GetType().FullName;
                if (type == ModularAvatar + "ObjectToggle") ReadToggle(component);
                if (type == ModularAvatar + "MergeAnimator")
                {
                    using var data = new SerializedObject(component);
                    var mode = EnumName(data.FindProperty("pathMode"));
                    var basis = mode == "Absolute" ? Root.transform : mode == "Relative" ?
                        AvatarReference(data.FindProperty("relativePathRoot"), t) : null;
                    var controller = data.FindProperty("animator")?.objectReferenceValue as RuntimeAnimatorController;
                    if (basis && State(t) == "active")
                        foreach (var n in InspectController(basis, controller)) yield return n;
                }
                if (type == Descriptor && t == Root.transform)
                {
                    using var data = new SerializedObject(component);
                    var layers = data.FindProperty("baseAnimationLayers");
                    if (layers == null || !layers.isArray || data.FindProperty("customizeAnimationLayers")?.boolValue == false)
                        continue;
                    for (int i = 0; i < layers.arraySize; i++)
                    {
                        var layer = layers.GetArrayElementAtIndex(i);
                        if (layer.FindPropertyRelative("isDefault")?.boolValue == true) continue;
                        var controller = layer.FindPropertyRelative("animatorController")?.objectReferenceValue as RuntimeAnimatorController;
                        foreach (var n in InspectController(t, controller)) yield return n;
                    }
                }
            }
        }

        // コントローラー全体の animationClips には、遷移先のない試作ステートも入る。
        // 各レイヤーの入口から実際にたどれるステートと BlendTree に限定する。
        static IEnumerable<AnimationClip> ReachableClips(AnimatorController controller)
        {
            var visited = new HashSet<Object>();
            var pending = new Stack<Object>();
            // Exit の次の遷移は親マシンが持つ。所属だけを先に調べ、到達した Exit で初めて展開する。
            var owners = new Dictionary<Object, AnimatorStateMachine>();
            var machines = new Stack<AnimatorStateMachine>();
            foreach (var layer in controller.layers)
                if (layer.syncedLayerIndex < 0 && layer.stateMachine)
                {
                    pending.Push(layer.stateMachine);
                    machines.Push(layer.stateMachine);
                }
            var indexed = new HashSet<AnimatorStateMachine>();
            while (machines.Count > 0)
            {
                var current = machines.Pop();
                if (!indexed.Add(current)) continue;
                foreach (var child in current.states)
                    if (child.state) owners[child.state] = current;
                foreach (var child in current.stateMachines)
                    if (child.stateMachine)
                    {
                        owners[child.stateMachine] = current;
                        machines.Push(child.stateMachine);
                    }
            }
            var exited = new HashSet<AnimatorStateMachine>();
            void Follow(AnimatorTransitionBase edge, AnimatorStateMachine owner)
            {
                if (!edge || edge.mute) return;
                if (edge.isExit)
                {
                    if (!owner || !exited.Add(owner) || !owners.TryGetValue(owner, out var parent)) return;
                    foreach (var next in parent.GetStateMachineTransitions(owner))
                    {
                        if (!next) continue;
                        owners[next] = parent;
                        pending.Push(next);
                    }
                    return;
                }
                if (edge.destinationState) pending.Push(edge.destinationState);
                if (edge.destinationStateMachine) pending.Push(edge.destinationStateMachine);
            }
            while (pending.Count > 0)
            {
                var node = pending.Pop();
                if (!node || !visited.Add(node)) continue;
                if (node is AnimatorStateMachine machine)
                {
                    pending.Push(machine.defaultState);
                    foreach (var edge in machine.anyStateTransitions) Follow(edge, machine);
                    foreach (var edge in machine.entryTransitions) Follow(edge, machine);
                }
                else if (node is AnimatorTransition exit) Follow(exit, owners[exit]);
                else if (node is AnimatorState state)
                {
                    pending.Push(state.motion);
                    owners.TryGetValue(state, out var owner);
                    foreach (var edge in state.transitions) Follow(edge, owner);
                }
                else if (node is BlendTree tree)
                    foreach (var child in tree.children) pending.Push(child.motion);
                else if (node is AnimationClip clip) yield return clip;
            }
        }

        IEnumerable<int> InspectController(Transform basis, RuntimeAnimatorController runtime)
        {
            if (!runtime || !controllers.Add((basis, runtime))) yield break;
            int part = ++nextPart;
            var state = State(basis);
            Record(part, "controller", state, AssetGuid(runtime));
            if (state != "active") yield break;
            var overrides = runtime as AnimatorOverrideController;
            var controller = (overrides ? overrides.runtimeAnimatorController : runtime) as AnimatorController;
            if (!controller) yield break;
            foreach (var original in ReachableClips(controller))
            {
                var replacement = overrides ? overrides[original] : null;
                var clip = replacement ? replacement : original;
                Record(part, "clip", state, AssetGuid(clip));
                foreach (var binding in AnimationUtility.GetCurveBindings(clip))
                {
                    bool gameObject = binding.type == typeof(GameObject) && binding.propertyName == "m_IsActive";
                    if (!gameObject && (binding.propertyName != "m_Enabled" || !typeof(Renderer).IsAssignableFrom(binding.type))) continue;
                    var target = UniquePath(basis, binding.path);
                    if (!target || IsInTool(target)) continue;
                    var curve = AnimationUtility.GetEditorCurve(clip, binding);
                    if (curve == null || !Array.Exists(curve.keys, key => key.value >= 0.5f)) continue;
                    if (gameObject) on.Add(target);
                    else
                    {
                        var parts = target.GetComponents(binding.type);
                        if (parts.Length == 1) on.Add(parts[0]);
                    }
                }
                foreach (var binding in AnimationUtility.GetObjectReferenceCurveBindings(clip))
                {
                    if (!typeof(Renderer).IsAssignableFrom(binding.type) ||
                        !binding.propertyName.StartsWith("m_Materials.Array.data[", StringComparison.Ordinal)) continue;
                    var target = UniquePath(basis, binding.path);
                    if (!target || IsInTool(target)) continue;
                    var renderers = target.GetComponents(binding.type);
                    if (renderers.Length != 1 || !(renderers[0] is Renderer renderer)) continue;
                    if (!swapped.TryGetValue(renderer, out var list)) swapped.Add(renderer, list = new HashSet<Material>());
                    foreach (var key in AnimationUtility.GetObjectReferenceCurve(clip, binding))
                        if (key.value is Material mat) list.Add(mat);
                }
                yield return Current;
            }
        }
    }
}
