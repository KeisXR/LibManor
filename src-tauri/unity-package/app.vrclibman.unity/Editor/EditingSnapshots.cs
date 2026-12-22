using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace VRCLibMan.Editor
{
    // SaveScene(saveAsCopy: true) still asks Unity to flush unrelated dirty assets.
    // While the synchronous copy runs, allow only its exact scratch destination.
    internal sealed class WorkingCopySaveFilter : AssetModificationProcessor
    {
        [ThreadStatic] static string destination;

        static string[] OnWillSaveAssets(string[] paths)
        {
            if (destination == null) return paths;
            return Array.FindAll(paths, p => string.Equals(p.Replace('\\', '/'), destination, StringComparison.Ordinal));
        }

        internal static bool Copy(Scene scene, PrefabStage stage, string tmp)
        {
            if (destination != null) return false;
            destination = tmp;
            try
            {
                if (stage == null) return EditorSceneManager.SaveScene(scene, tmp, true);
                PrefabUtility.SaveAsPrefabAsset(stage.prefabContentsRoot, tmp, out var ok);
                return ok;
            }
            finally { destination = null; }
        }
    }

    // Export only copies. No AssetDatabase operations on project paths, no clearing dirty flags.
    internal static class EditingSnapshots
    {
        const string Header = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";
        internal const int Limit = 32 * 1024 * 1024;

        static bool Add(List<MaterialSnapshot> items, Scene scene, PrefabStage stage, ref int remaining)
        {
            var path = stage == null ? scene.path : stage.assetPath;
            if (!scene.isLoaded || !HistoryCoordinator.IsHistoryAsset(path) ||
                !path.EndsWith(stage == null ? ".unity" : ".prefab", StringComparison.OrdinalIgnoreCase) ||
                items.Count >= 64 || new FileInfo(path).Length > Limit) return false;
            var guid = AssetDatabase.AssetPathToGUID(path);
            var meta = File.ReadAllBytes(path + ".meta");
            if (string.IsNullOrEmpty(guid) ||
                !Encoding.UTF8.GetString(meta).Replace("\r\n", "\n").Contains("\nguid: " + guid + "\n")) return false;
            var bytes = File.ReadAllBytes(path);
            var source = Encoding.UTF8.GetString(bytes).TrimStart('\ufeff').Replace("\r\n", "\n");
            if (!source.StartsWith(Header, StringComparison.Ordinal)) return false;

            // SaveAsPrefabAsset requires a project-relative path, and derives the name from it.
            // The scratch directory is outside the project so Unity never imports our copy.
            var dir = stage == null ? Path.GetTempPath() : "../";
            dir = Path.Combine(dir, "LibManor-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            var tmp = Path.Combine(dir, Path.GetFileName(path)).Replace('\\', '/');
            try
            {
                if (stage == null)
                {
                    if (EditorSceneManager.IsPreviewScene(scene) ||
                        !WorkingCopySaveFilter.Copy(scene, null, tmp) || scene.path != path) return false;
                }
                else
                {
                    if (stage.mode != PrefabStage.Mode.InIsolation || source.Contains("\nPrefabInstance:") ||
                        !stage.prefabContentsRoot || stage.prefabContentsRoot.name != Path.GetFileNameWithoutExtension(path))
                        return false;
                    if (!WorkingCopySaveFilter.Copy(scene, stage, tmp) || stage.assetPath != path) return false;
                }
                if (!scene.isDirty || new FileInfo(tmp).Length > remaining) return false;
                var yaml = File.ReadAllText(tmp).Replace("\r\n", "\n");
                if (!yaml.StartsWith(Header, StringComparison.Ordinal) || yaml.IndexOf('\0') >= 0) return false;
                if (stage != null) yaml = RestoreIds(stage.prefabContentsRoot, source, yaml);
                if (yaml == null || (remaining -= Encoding.UTF8.GetByteCount(yaml)) < 0) return false;
                items.Add(new MaterialSnapshot {
                    path = path, originalSha256 = MaterialSnapshots.Digest(bytes),
                    MetaDigest = MaterialSnapshots.Digest(meta), yaml = yaml
                });
                return true;
            }
            finally
            {
                File.Delete(tmp);
                File.Delete(tmp + ".meta");
                Directory.Delete(dir);
            }
        }

        internal static bool Append(List<MaterialSnapshot> items, int used)
        {
            var remaining = Limit - used;
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            for (int i = 0; i < SceneManager.sceneCount; ++i)
            {
                var scene = SceneManager.GetSceneAt(i);
                if (scene.IsValid() && scene.isDirty && (stage == null || scene != stage.scene) &&
                    !Add(items, scene, null, ref remaining)) return false;
            }
            return stage == null || !stage.scene.isDirty || Add(items, stage.scene, stage, ref remaining);
        }

        static readonly Regex Document = new Regex(@"^--- !u!(\d+) &(-?\d+)\n", RegexOptions.Multiline);
        static readonly Regex ComponentId = new Regex(@"^  - component: \{fileID: (-?\d+)\}$", RegexOptions.Multiline);
        static readonly Regex ChildId = new Regex(@"^  - \{fileID: (-?\d+)\}$", RegexOptions.Multiline);
        static readonly Regex LocalRef = new Regex(@"\{fileID: (-?\d+)\}");

        // A new .prefab gets random file IDs. Match the ordered hierarchy and component lists
        // to the actual stage objects, never by name. Reject topology changes or unknown records.
        static string RestoreIds(GameObject root, string source, string yaml)
        {
            var original = new Dictionary<string, string>();
            var order = new List<string>();
            foreach (Match doc in Document.Matches(source))
            {
                var id = doc.Groups[2].Value;
                original.Add(id, doc.Groups[1].Value);
                order.Add(id);
            }
            var copies = new Dictionary<string, string>();
            var types = new Dictionary<string, string>();
            var headers = Document.Matches(yaml);
            if (headers.Count != original.Count || headers.Count == 0) return null;
            string rootId = null;
            for (int i = 0; i < headers.Count; ++i)
            {
                var doc = headers[i];
                var start = doc.Index + doc.Length;
                var end = i + 1 < headers.Count ? headers[i + 1].Index : yaml.Length;
                var id = doc.Groups[2].Value;
                var data = yaml.Substring(start, end - start);
                copies.Add(id, data);
                types.Add(id, doc.Groups[1].Value);
                if (data.Contains("\n  m_Father: {fileID: 0}\n"))
                {
                    if (rootId != null) return null;
                    rootId = id;
                }
            }

            var map = new Dictionary<string, string>();
            var reverse = new Dictionary<string, string>();
            bool Bind(string copyId, UnityEngine.Object obj)
            {
                if (!obj) return false;
                var target = GlobalObjectId.GetGlobalObjectIdSlow(obj);
                var id = unchecked((long)target.targetObjectId).ToString(System.Globalization.CultureInfo.InvariantCulture);
                if (target.targetPrefabId != 0 || !original.TryGetValue(id, out var type) || type != types[copyId])
                    return false;
                map.Add(copyId, id);
                reverse.Add(id, copyId);
                return true;
            }
            bool Visit(Transform node, string transformId)
            {
                var data = copies[transformId];
                var go = Regex.Match(data, @"\n  m_GameObject: \{fileID: (-?\d+)\}\n").Groups[1].Value;
                if (!Bind(go, node.gameObject)) return false;
                var components = node.GetComponents<Component>();
                var ids = ComponentId.Matches(copies[go]);
                if (ids.Count != components.Length || ids[0].Groups[1].Value != transformId) return false;
                for (var i = 0; i < components.Length; i++)
                    if (!Bind(ids[i].Groups[1].Value, components[i])) return false;
                var children = ChildId.Matches(data);
                if (children.Count != node.childCount) return false;
                for (var i = 0; i < children.Count; ++i)
                    if (!Visit(node.GetChild(i), children[i].Groups[1].Value)) return false;
                return true;
            }
            if (rootId == null || !Visit(root.transform, rootId) || map.Count != original.Count) return null;
            var output = new StringBuilder(Header);
            foreach (var id in order)
            {
                output.Append("--- !u!").Append(original[id]).Append(" &").Append(id).Append('\n');
                var data = copies[reverse[id]];
                // Only plain, local Unity references. External {fileID, guid, type} stay unchanged.
                int start = 0;
                foreach (Match reference in LocalRef.Matches(data))
                {
                    var copyId = reference.Groups[1];
                    if (copyId.Value == "0") continue;
                    var end = reference.Index + reference.Length;
                    if (reference.Index < 2 || data[reference.Index - 1] != ' ' ||
                        (data[reference.Index - 2] != ':' && data[reference.Index - 2] != '-') ||
                        end >= data.Length || data[end] != '\n' || !map.TryGetValue(copyId.Value, out var target))
                        return null;
                    output.Append(data, start, copyId.Index - start).Append(target);
                    start = copyId.Index + copyId.Length;
                }
                output.Append(data, start, data.Length - start);
            }
            return output.ToString();
        }
    }
}
