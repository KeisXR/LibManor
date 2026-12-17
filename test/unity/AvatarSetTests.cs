using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.Animations;
using UnityEngine;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    // Compiled only in scripts/check_unity_bridge.py's disposable project.
    internal static class AvatarSetTests
    {
        const string Data = "Assets/AvatarFixtures/";
        const string MA = "nadena.dev.modular_avatar.core.ModularAvatar";

        static GameObject Child(GameObject parent, string name)
        {
            var child = new GameObject(name);
            child.transform.SetParent(parent.transform, false);
            return child;
        }

        static string GuidOf(Object asset) => AssetDatabase.AssetPathToGUID(AssetDatabase.GetAssetPath(asset));

        static T Asset<T>(string name, T asset) where T : Object
        {
            AssetDatabase.CreateAsset(asset, Data + name);
            return asset;
        }

        static Component Attach(GameObject go, string name)
        {
            return go.AddComponent(TypeCache.GetTypesDerivedFrom<MonoBehaviour>().Single(t => t.FullName == name));
        }

        static AvatarSetCollector Collect(GameObject root)
        {
            var collector = new AvatarSetCollector(root);
            foreach (var _ in collector.Collect()) { }
            return collector;
        }

        static Mesh MeshFor(GameObject go, string name)
        {
            var mesh = Asset(name + ".asset", new Mesh());
            go.AddComponent<SkinnedMeshRenderer>().sharedMesh = mesh;
            return mesh;
        }

        static AnimationClip Clip(string name, params (string path, float value)[] bindings)
        {
            var clip = new AnimationClip();
            foreach (var binding in bindings)
                AnimationUtility.SetEditorCurve(clip, EditorCurveBinding.FloatCurve(binding.path, typeof(GameObject), "m_IsActive"),
                    AnimationCurve.Constant(0, 1, binding.value));
            return Asset(name + ".anim", clip);
        }

        static void Toggle(GameObject source, GameObject target, bool active)
        {
            var component = Attach(source, MA + "ObjectToggle");
            using var data = new SerializedObject(component);
            var objects = data.FindProperty("m_objects");
            objects.arraySize = 1;
            var item = objects.GetArrayElementAtIndex(0);
            item.FindPropertyRelative("Object.targetObject").objectReferenceValue = target;
            item.FindPropertyRelative("Active").boolValue = active;
            data.ApplyModifiedPropertiesWithoutUndo();
        }

        internal static void Run(Action<bool, string> check)
        {
            if (!Application.isBatchMode || Bridge.HasToken() ||
                Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER") != "app.vrclibman.bridge.test")
                throw new InvalidOperationException("Disposable test project required.");
            var scene = new GameObject("Fixture");
            try
            {
                var spring = Child(scene, "Spring");
                var winter = Child(scene, "Winter");
                spring.AddComponent<Animator>();
                winter.AddComponent<Animator>();
                var coat = Child(spring, "Jacket");
                var active = MeshFor(coat, "Active");
                var hidden = Child(spring, "Hidden");
                var hiddenMesh = MeshFor(hidden, "Hidden");
                hidden.SetActive(false);
                var option = Child(spring, "Option");
                var optional = MeshFor(option, "Optional");
                option.SetActive(false);
                var unused = MeshFor(Child(winter, "Unused"), "Unused");
                check(AvatarSetCollector.ResolveRoot(coat) == spring, "accessory resolves its animator");
                check(AvatarSetCollector.ResolveRoot(scene) == null, "no project-wide fallback");
                var descriptor = Attach(spring, "VRC.SDK3.Avatars.Components.VRCAvatarDescriptor");
                var nested = Child(spring, "NestedAvatar");
                Attach(nested, "VRC.SDK3.Avatars.Components.VRCAvatarDescriptor");
                var foreign = MeshFor(nested, "Foreign");
                check(!AvatarSetCollector.ResolveRoot(nested), "ambiguous nested descriptors");
                spring.SetActive(false);

                var controller = AnimatorController.CreateAnimatorControllerAtPath(Data + "Outfit.controller");
                var machine = controller.layers[0].stateMachine;
                var clip = Clip("Enable", ("Option", 1), ("Hidden", 0));
                var start = machine.AddState("Default");
                var wardrobeMachine = machine.AddStateMachine("Wardrobe");
                start.AddTransition(wardrobeMachine);
                var leave = wardrobeMachine.AddState("Enter").AddExitTransition();
                var outfit = machine.AddState("Outfit");
                outfit.motion = clip;
                var next = machine.AddStateMachineTransition(wardrobeMachine, outfit);
                machine.AddState("Disconnected").motion = Clip("Disconnected", ("Hidden", 1));
                spring.GetComponent<Animator>().runtimeAnimatorController = controller;
                var collected = Collect(spring);
                bool Has(Object asset, string state) => collected.References.Any(r => r.guid == GuidOf(asset) && r.state == state);
                check(Has(active, "active"), "disabled avatar root still includes its enabled clothing");
                var bytes = new System.IO.FileInfo(AssetDatabase.GetAssetPath(active)).Length;
                check(bytes > 0 && collected.References.Any(r => r.guid == GuidOf(active) && r.assetBytes == bytes),
                    "active references carry the asset size on disk");
                check(collected.References.Where(r => r.state == "hidden").All(r => r.assetBytes == 0),
                    "stored clothing does not contribute a file size");
                check(Has(optional, "toggle"), "on key selects a hidden wardrobe option");
                check(Has(hiddenMesh, "hidden"), "off-only key and disconnected state do not promote hidden mesh");
                check(!collected.References.Any(r => r.guid == GuidOf(unused) || r.guid == GuidOf(foreign)), "other avatar excluded");
                check(Has(clip, "active"), "reachable clip after nested exit included");
                leave.mute = true;
                collected = Collect(spring);
                check(Has(optional, "hidden"), "muted exit leaves the outfit unreachable");
                leave.mute = false;
                next.mute = true;
                collected = Collect(spring);
                check(Has(optional, "hidden"), "muted parent transition leaves the outfit unreachable");
                next.mute = false;
                Child(spring, "Option");
                collected = Collect(spring);
                check(Has(optional, "hidden"), "same-name sibling cannot resolve an animation target");
                var menu = Child(spring, "Menu");
                menu.SetActive(false);
                Attach(menu, MA + "MenuItem");
                Toggle(menu, option, true);
                collected = Collect(spring);
                check(Has(optional, "toggle"), "MA explicit target selects exact disabled child");
                Toggle(Child(spring, "OtherMenu"), option, false);
                collected = Collect(spring);
                check(Has(optional, "uncertain"), "conflicting toggles downgraded to candidate");
                var blocked = Child(spring, "InactiveParent");
                blocked.SetActive(false);
                var inner = Child(blocked, "InactiveChild");
                inner.SetActive(false);
                var inside = MeshFor(inner, "Inside");
                Toggle(Child(spring, "EnableChild"), inner, true);
                collected = Collect(spring);
                check(!Has(inside, "toggle") && !Has(inside, "active"), "disabled parent still blocks child");
                check(!spring.activeSelf && !inner.activeSelf && !option.activeSelf, "collection does not change activation");
                TestRendererAndFx(spring, descriptor, check);
                TestPrefabs(scene, check);
                TestNestedClothing(scene, check);
                TestTransfers(check);
            }
            finally { Object.DestroyImmediate(scene); }
        }

        static void TestRendererAndFx(GameObject spring, Component descriptor, Action<bool, string> check)
        {
            var glasses = Child(spring, "Glasses");
            var glassMesh = MeshFor(glasses, "Glasses");
            var disabled = glasses.GetComponent<SkinnedMeshRenderer>();
            disabled.enabled = false;
            var controller = AnimatorController.CreateAnimatorControllerAtPath(Data + "FX.controller");
            var fx = Clip("EnableGlasses");
            var lens = Asset("Lens.mat", new Material(Shader.Find("Standard")));
            disabled.sharedMaterial = lens;
            var alternate = Asset("SunLens.mat", new Material(lens));
            AnimationUtility.SetObjectReferenceCurve(fx, EditorCurveBinding.PPtrCurve("Glasses", typeof(SkinnedMeshRenderer),
                "m_Materials.Array.data[0]"), new[] { new ObjectReferenceKeyframe { time = 0, value = alternate } });
            AnimationUtility.SetEditorCurve(fx, EditorCurveBinding.FloatCurve("Glasses", typeof(SkinnedMeshRenderer),
                "m_Enabled"), AnimationCurve.Constant(0, 1, 1));
            controller.layers[0].stateMachine.AddState("FX").motion = fx;
            using var data = new SerializedObject(descriptor);
            data.FindProperty("customizeAnimationLayers").boolValue = true;
            var layers = data.FindProperty("baseAnimationLayers");
            layers.arraySize = 1;
            var layer = layers.GetArrayElementAtIndex(0);
            layer.FindPropertyRelative("animatorController").objectReferenceValue = controller;
            data.ApplyModifiedPropertiesWithoutUndo();
            var observed = Collect(spring);
            check(observed.References.Any(r => r.guid == GuidOf(glassMesh) && r.state == "toggle") && !disabled.enabled,
                "descriptor FX can switch on a disabled renderer without modifying it");
            check(observed.References.Any(r => r.guid == GuidOf(alternate) && r.state == "uncertain") && disabled.sharedMaterial == lens,
                "animated material on a disabled renderer remains a candidate");
            disabled.enabled = true;
            check(Collect(spring).References.Any(r => r.guid == GuidOf(alternate) && r.state == "toggle"),
                "material swap on active renderer is reachable");
            disabled.enabled = false;
            layer.FindPropertyRelative("isDefault").boolValue = true;
            data.ApplyModifiedPropertiesWithoutUndo();
            check(Collect(spring).References.Any(r => r.guid == GuidOf(glassMesh) && r.state == "hidden"),
                "default layer ignores stale FX controller reference");
        }

        static void TestPrefabs(GameObject scene, Action<bool, string> check)
        {
            var source = Child(scene, "Outfit");
            var mesh = MeshFor(source, "OutfitMesh");
            var original = Asset("Original.mat", new Material(Shader.Find("Standard")));
            var originalTexture = Asset("UnusedTexture.asset", new Texture2D(2, 2));
            original.mainTexture = originalTexture;
            source.GetComponent<SkinnedMeshRenderer>().sharedMaterial = original;
            var outfit = PrefabUtility.SaveAsPrefabAsset(source, Data + "Outfit.prefab");
            Object.DestroyImmediate(source);
            var outputSource = Child(scene, "Generated");
            var output = PrefabUtility.SaveAsPrefabAsset(outputSource, Data + "Generated.prefab");
            Object.DestroyImmediate(outputSource);

            var body = Child(scene, "Avatar");
            Attach(body, "VRC.SDK3.Avatars.Components.VRCAvatarDescriptor");
            PrefabUtility.InstantiatePrefab(outfit, body.transform);
            PrefabUtility.InstantiatePrefab(output, body.transform);
            var prefab = PrefabUtility.SaveAsPrefabAsset(body, Data + "Avatar.prefab");
            Object.DestroyImmediate(body);
            var selected = (GameObject)PrefabUtility.InstantiatePrefab(prefab, scene.transform);
            var second = (GameObject)PrefabUtility.InstantiatePrefab(prefab, scene.transform);
            var eyes = Asset("Eyes.asset", new Texture2D(2, 2));
            var copy = Asset("Copy.mat", new Material(original) { mainTexture = eyes });
            var renderer = selected.GetComponentInChildren<SkinnedMeshRenderer>();
            renderer.sharedMaterial = copy;
            var launcher = Attach(Child(scene, "Settings"), "Suzuryg.FaceEmo.Components.FaceEmoLauncherComponent");
            var settings = ScriptableObject.CreateInstance(TypeCache.GetTypesDerivedFrom<ScriptableObject>()
                .Single(t => t.FullName == "Suzuryg.FaceEmo.Components.Settings.AV3Setting"));
            using var fields = new SerializedObject(settings);
            fields.FindProperty("TargetAvatar").objectReferenceValue = selected.GetComponent<MonoBehaviour>();
            fields.FindProperty("MARootObjectPrefab").objectReferenceValue = output;
            fields.ApplyModifiedPropertiesWithoutUndo();
            using var container = new SerializedObject(launcher);
            container.FindProperty("AV3Setting").objectReferenceValue = settings;
            container.ApplyModifiedPropertiesWithoutUndo();
            var sample = Collect(selected);
            bool Found(Object asset, string kind) => sample.References.Any(r => r.guid == GuidOf(asset) && r.kind == kind);
            check(Found(prefab, "root") && Found(outfit, "prefab") && Found(mesh, "mesh"),
                "root body and nested outfit retain distinct types");
            check(Found(eyes, "texture") && Found(copy, "material") && !Found(originalTexture, "texture") && !Found(original, "material"),
                "material override and its texture, not the prefab's original references");
            check(renderer.sharedMaterial == copy && original.mainTexture == originalTexture, "material extraction never instantiates or overwrites");
            check(sample.Tools.Count == 1 && sample.Tools[0].target && sample.Tools[0].output && sample.Tools[0].guid.Length == 32,
                "FaceEmo settings outside the avatar resolve the selected instance and its generated prefab");
            check(Found(output, "tool") && !Found(output, "prefab"), "generated prefab excluded from normal products");
            sample = Collect(second);
            check(sample.Tools.Count == 1 && !sample.Tools[0].target && sample.Tools[0].output, "shared output is not proof of target");
            Object.DestroyImmediate(selected.transform.Find("Generated").gameObject);
            sample = Collect(selected);
            check(sample.Tools.Count == 1 && sample.Tools[0].target && !sample.Tools[0].output,
                "removed output not restored from the original prefab");
            PrefabUtility.UnpackPrefabInstance(selected, PrefabUnpackMode.Completely, InteractionMode.AutomatedAction);
            sample = Collect(selected);
            check(!Found(prefab, "root") && !Found(outfit, "prefab") && Found(mesh, "mesh") && Found(eyes, "texture"),
                "unpacked avatar still uses referenced mesh and texture");
            Object.DestroyImmediate(settings);
        }

        static void TestNestedClothing(GameObject scene, Action<bool, string> check)
        {
            var model = Child(scene, "Model");
            var hair = MeshFor(model, "Hair");
            var modelPrefab = PrefabUtility.SaveAsPrefabAsset(model, Data + "Model.prefab");
            Object.DestroyImmediate(model);
            var wrapper = Child(scene, "Wrapper");
            var nested = (GameObject)PrefabUtility.InstantiatePrefab(modelPrefab, wrapper.transform);
            nested.SetActive(false);
            var wrappedPrefab = PrefabUtility.SaveAsPrefabAsset(wrapper, Data + "Wrapper.prefab");
            Object.DestroyImmediate(wrapper);
            var root = Child(scene, "Body");
            root.AddComponent<Animator>();
            PrefabUtility.InstantiatePrefab(wrappedPrefab, root.transform);
            var result = Collect(root);
            var expected = new[] { GuidOf(hair), GuidOf(wrappedPrefab), GuidOf(modelPrefab) };
            check(expected.All(guid => result.References.Any(r => r.guid == guid && r.state == "hidden")) &&
                !result.References.Any(r => r.state == "active"), "active prefab wrapper with a hidden model is not worn");
            check(result.References.Select(r => r.part).Distinct().Count() == 1, "nested prefab evidence stays grouped by renderer");

            var collection = Child(scene, "Collection");
            Child(collection, "ChildAvatar").AddComponent<Animator>();
            var collectionAsset = PrefabUtility.SaveAsPrefabAsset(collection, Data + "Collection.prefab");
            Object.DestroyImmediate(collection);
            var instance = (GameObject)PrefabUtility.InstantiatePrefab(collectionAsset, scene.transform);
            var child = AvatarSetCollector.ResolveRoot(instance.transform.GetChild(0).gameObject);
            check(!Collect(child).References.Any(r => r.guid == GuidOf(collectionAsset)), "enclosing scene prefab is not the avatar body");
        }

        static void TestTransfers(Action<bool, string> check)
        {
            var refs = new List<AvatarSetReference>();
            for (int i = 0; i < AvatarSetCollector.MaxReferences; i++)
                refs.Add(new AvatarSetReference { guid = (i + 1).ToString("x32"), part = i + 1, kind = "controller", state = "uncertain" });
            var tools = new List<AvatarSetTool> { new AvatarSetTool { guid = new string('f', 32), target = true, output = true } };
            var name = AvatarSetTransfer.ShortName(new string('春', 99) + "🌸夏");
            check(name == new string('春', 99) + "🌸", "name bounded at Unicode scalar boundary");
            var sent = new List<AvatarSetTransfer.Chunk>();
            var maxBytes = 0;
            var timer = System.Diagnostics.Stopwatch.StartNew();
            Task.Run(() => AvatarSetTransfer.Send("C:/テスト", name, refs, tools, CancellationToken.None, (route, json) =>
            {
                if (route != "avatar-set") throw new Exception("unexpected route");
                maxBytes = Math.Max(maxBytes, Encoding.UTF8.GetByteCount(json));
                sent.Add(JsonUtility.FromJson<AvatarSetTransfer.Chunk>(json));
                return "{\"ok\":true}";
            }, (_, __) => { })).GetAwaiter().GetResult();
            Debug.Log($"[BridgeTests] Avatar reference encoding and decoding: {refs.Count} refs, {sent.Count} chunks, {timer.ElapsedMilliseconds} ms");
            check(maxBytes <= 16384 && sent.Count <= 256 && sent.Count > 1, "chunk count and UTF-8 ceiling");
            check(sent.SelectMany(c => c.refs).Select(r => r.part).SequenceEqual(refs.Select(r => r.part)), "ordered chunks without duplicates");
            check(sent.TrueForAll(c => c.requestId == sent[0].requestId && c.last == (c.sequence == sent.Count - 1)) &&
                sent.Select(c => c.sequence).SequenceEqual(Enumerable.Range(0, sent.Count)), "single operation and final marker");
            check(sent[0].name == name && sent[0].tools.Length == 1 && sent.Skip(1).All(c =>
                c.project == "" && c.name == "" && c.tools.Length == 0), "only first chunk contains metadata");
            using var stop = new CancellationTokenSource();
            string first = null;
            int stopped = 0;
            try
            {
                AvatarSetTransfer.Send("fixture", name, refs, tools, stop.Token, (route, json) =>
                {
                    if (first == null)
                    {
                        first = JsonUtility.FromJson<AvatarSetTransfer.Chunk>(json).requestId;
                        stop.Cancel();
                    }
                    else if (json.Contains(first) && json.Contains("\"cancel\":true")) stopped++;
                    return "{\"ok\":true}";
                }, (_, __) => { });
                throw new Exception("expected cancellation");
            }
            catch (OperationCanceledException) { check(stopped == 1, "interrupted upload cancels the same operation"); }
            int attempts = 0;
            string last = "";
            try
            {
                AvatarSetTransfer.Send("fixture", name, refs.GetRange(0, 300), tools, CancellationToken.None, (route, json) =>
                {
                    last = json;
                    if (++attempts == 2) throw new BridgeException("fixture");
                    return "{\"ok\":true}";
                }, (_, __) => { });
                throw new Exception("expected failed transfer");
            }
            catch (BridgeException error)
            {
                check(error.Message == "fixture" && attempts == 3 && last.Contains("\"cancel\":true"),
                    "interrupted response preserves first error and discards incomplete draft");
            }
        }
    }
}
