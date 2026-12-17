// シーン内の 1 個体で実際に使う参照だけを集める。商品の照合と保存はデスクトップ側。
using System;
using System.Collections.Generic;
using System.IO;
using UnityEditor;
using UnityEngine;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    [Serializable]
    internal sealed class AvatarSetReference
    {
        public string guid;
        public int part;
        public string kind;
        public string state;
        public long assetBytes;
    }

    [Serializable]
    internal sealed class AvatarSetTool
    {
        public string kind = "faceEmo";
        public bool target;
        public bool output;
        public string guid;
    }

    internal sealed partial class AvatarSetCollector
    {
        const string Descriptor = "VRC.SDK3.Avatars.Components.VRCAvatarDescriptor";
        const string FaceEmo = "Suzuryg.FaceEmo.Components.FaceEmoLauncherComponent";
        const string ModularAvatar = "nadena.dev.modular_avatar.core.ModularAvatar";
        internal const int MaxReferences = 16384;
        internal const int MaxTools = 16;
        internal readonly List<AvatarSetReference> References = new List<AvatarSetReference>();
        internal readonly List<AvatarSetTool> Tools = new List<AvatarSetTool>();
        internal readonly GameObject Root;
        internal string Status { get; private set; }
        internal int Current { get; private set; }
        internal int Total { get; private set; }

        readonly List<Transform> nodes = new List<Transform>();
        readonly HashSet<Transform> members = new HashSet<Transform>();
        readonly Dictionary<Transform, string> prefabRoots = new Dictionary<Transform, string>();
        readonly HashSet<string> toolOutputs = new HashSet<string>();
        readonly HashSet<(int, string, string, string)> seen = new HashSet<(int, string, string, string)>();
        readonly Dictionary<string, long> sizes = new Dictionary<string, long>();
        int nextPart;

        internal AvatarSetCollector(GameObject root) => Root = root;

        static MonoBehaviour ComponentOf(Transform t, string fullName)
        {
            foreach (var component in t.GetComponents<MonoBehaviour>())
                if (component && component.GetType().FullName == fullName) return component;
            return null;
        }

        // Descriptor を優先。親に複数の候補があるときは勝手に別個体まで広げない。
        internal static GameObject ResolveRoot(GameObject selection)
        {
            if (!selection || EditorUtility.IsPersistent(selection) || !selection.scene.isLoaded) return null;
            GameObject descriptor = null, animator = null;
            int animators = 0;
            for (var t = selection.transform; t; t = t.parent)
            {
                if (ComponentOf(t, Descriptor))
                {
                    if (descriptor) return null;
                    descriptor = t.gameObject;
                }
                if (t.GetComponent<Animator>())
                {
                    animator = t.gameObject;
                    animators++;
                }
            }
            return descriptor ? descriptor : animators == 1 ? animator : null;
        }

        static string AssetGuid(Object asset)
        {
            if (!asset || !EditorUtility.IsPersistent(asset)) return "";
            var path = AssetDatabase.GetAssetPath(asset);
            if (!path.StartsWith("Assets/", StringComparison.Ordinal) &&
                !path.StartsWith("Packages/", StringComparison.Ordinal)) return "";
            return AssetDatabase.TryGetGUIDAndLocalFileIdentifier(asset, out string guid, out long _) ? guid : "";
        }

        void Record(int part, string kind, string state, string guid)
        {
            if (string.IsNullOrEmpty(guid) || guid.Length != 32 || guid == "00000000000000000000000000000000" ||
                !seen.Add((part, kind, state, guid))) return;
            if (References.Count >= MaxReferences)
                throw new BridgeException("参照数が上限を超えたため、確認画面を開けません。");
            References.Add(new AvatarSetReference {
                guid = guid, part = part, kind = kind, state = state,
                assetBytes = kind != "tool" && (state == "active" || state == "toggle") ? SourceSize(guid) : 0
            });
        }

        // 同じ GUID を使う複数の版を区別するための補足情報。パスや中身は送らない。
        long SourceSize(string guid)
        {
            if (sizes.TryGetValue(guid, out long size)) return size;
            var path = AssetDatabase.GUIDToAssetPath(guid);
            if (path.StartsWith("Assets/", StringComparison.Ordinal))
            {
                try
                {
                    var file = new FileInfo(Path.Combine(Application.dataPath, path.Substring("Assets/".Length)));
                    if (file.Exists) size = file.Length;
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
            return sizes[guid] = size;
        }

        void MaterialRefs(int part, string state, Material material)
        {
            if (!material) return;
            Record(part, "material", state, AssetGuid(material));
            if (!material.shader) return;
            foreach (var property in material.GetTexturePropertyNameIDs())
                Record(part, "texture", state, AssetGuid(material.GetTexture(property)));
        }

        void FindFaceEmo(MonoBehaviour launcher)
        {
            using var source = new SerializedObject(launcher);
            var settings = source.FindProperty("AV3Setting")?.objectReferenceValue as ScriptableObject;
            if (!settings || settings.GetType().FullName != "Suzuryg.FaceEmo.Components.Settings.AV3Setting") return;
            using var data = new SerializedObject(settings);
            var target = data.FindProperty("TargetAvatar")?.objectReferenceValue as Component;
            var outputGuid = AssetGuid(data.FindProperty("MARootObjectPrefab")?.objectReferenceValue);
            var forThis = target && target.gameObject == Root;
            var installed = outputGuid.Length > 0 && prefabRoots.ContainsValue(outputGuid);
            if (!forThis && !installed) return;
            if (installed) toolOutputs.Add(outputGuid);
            var script = AssetGuid(MonoScript.FromScriptableObject(settings));
            if (Tools.Exists(t => t.target == forThis && t.output == installed && t.guid == script)) return;
            if (Tools.Count == MaxTools) throw new BridgeException("使用ツールが多すぎるため、確認画面を開けません。");
            Tools.Add(new AvatarSetTool { target = forThis, output = installed, guid = script });
        }

        bool IsInTool(Transform t)
        {
            if (toolOutputs.Count == 0) return false;
            for (; t && t != Root.transform; t = t.parent)
                if (prefabRoots.TryGetValue(t, out var guid) && toolOutputs.Contains(guid)) return true;
            return false;
        }

        // 走査は EditorApplication.update から数 ms ずつ進める。シーンの保存や生成処理を行わない。
        internal IEnumerable<int> Collect()
        {
            Status = "アバターの構成を確認しています";
            var stack = new Stack<Transform>();
            stack.Push(Root.transform);
            while (stack.Count != 0)
            {
                var t = stack.Pop();
                if (t != Root.transform && ComponentOf(t, Descriptor)) continue;
                members.Add(t);
                nodes.Add(t);
                // 選んだ子がシーン用 Prefab の一部でも、その親を本体にしない。
                if (PrefabUtility.IsAnyPrefabInstanceRoot(t.gameObject))
                {
                    var path = PrefabUtility.GetPrefabAssetPathOfNearestInstanceRoot(t.gameObject);
                    if (!string.IsNullOrEmpty(path))
                        prefabRoots.Add(t, AssetDatabase.AssetPathToGUID(path));
                }
                for (int i = t.childCount - 1; i >= 0; i--) stack.Push(t.GetChild(i));
                yield return ++Current;
            }

            Status = "使用ツールの設定を確認しています";
            // FaceEmo はアバターの外に設定を置く。同じシーンの既知の型だけをたどる。
            foreach (var type in TypeCache.GetTypesDerivedFrom<MonoBehaviour>())
            {
                if (type.FullName != FaceEmo) continue;
                var roots = Root.scene.GetRootGameObjects();
                Total = roots.Length;
                Current = 0;
                foreach (var go in roots)
                {
                    foreach (var c in go.GetComponentsInChildren(type, true))
                        if (c is MonoBehaviour launcher) FindFaceEmo(launcher);
                    yield return ++Current;
                }
            }

            Status = "着せ替えの設定を確認しています";
            Total = nodes.Count;
            Current = 0;
            foreach (var t in nodes)
            {
                if (!IsInTool(t))
                    foreach (var _ in InspectSwitches(t)) yield return Current;
                yield return ++Current;
            }
            ResolveModularSwitches();

            Status = "メッシュと素材の参照を確認しています";
            Current = 0;
            var drawn = new HashSet<Transform>();
            foreach (var t in nodes)
            {
                if (!IsInTool(t))
                {
                    foreach (var renderer in t.GetComponents<Renderer>())
                    {
                        if (!renderer) continue;
                        var part = ++nextPart;
                        var state = State(t, renderer);
                        // 外側の衣装 Prefab と内側の FBX を同じ部品として扱う。
                        // 空の入れ物だけが有効な非表示衣装を、表示中に繰り上げない。
                        for (var parent = t; parent && parent != Root.transform; parent = parent.parent)
                        {
                            if (!prefabRoots.TryGetValue(parent, out var prefab)) continue;
                            drawn.Add(parent);
                            Record(part, "prefab", state, prefab);
                        }
                        var mesh = renderer is SkinnedMeshRenderer skin ? skin.sharedMesh :
                            renderer is MeshRenderer ? t.GetComponent<MeshFilter>()?.sharedMesh : null;
                        Record(part, "mesh", state, AssetGuid(mesh));
                        foreach (var material in renderer.sharedMaterials) MaterialRefs(part, state, material);
                        if (swapped.TryGetValue(renderer, out var materials))
                            foreach (var material in materials)
                                MaterialRefs(part, state == "active" ? "toggle" : "uncertain", material);
                        yield return Current;
                    }
                }
                yield return ++Current;
            }

            // 描画を持たない入れ子のギミックやアバター本体も記録する。
            foreach (var pair in prefabRoots)
            {
                if (drawn.Contains(pair.Key)) continue;
                var root = pair.Key == Root.transform;
                if (root || !IsInTool(pair.Key) || toolOutputs.Contains(pair.Value))
                    Record(++nextPart, root ? "root" : IsInTool(pair.Key) ? "tool" : "prefab", State(pair.Key), pair.Value);
                yield return Current;
            }
        }
    }
}
