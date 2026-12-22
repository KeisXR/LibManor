using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using UnityEditor;
using UnityEngine;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    [Serializable]
    internal sealed class MaterialSnapshot
    {
        public string path;
        public string originalSha256;
        public string yaml;
        [NonSerialized] public string MetaDigest;
    }

    // Serialize a transient clone only. Never save, reimport or clear the original dirty asset.
    internal static class MaterialSnapshots
    {
        const int Limit = 1024 * 1024;
        const string Header = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!21 &";
        const string Main = Header + "2100000\nMaterial:\n";
        const string Clone = Header + "1\nMaterial:\n";

        internal static string Digest(byte[] bytes)
        {
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }

        static bool SingleMaterial(string yaml, string prefix)
        {
            return yaml.StartsWith(prefix, StringComparison.Ordinal) &&
                yaml.LastIndexOf("\n---", StringComparison.Ordinal) == Header.IndexOf("\n---", StringComparison.Ordinal) &&
                yaml.Contains("\n  m_Shader: ");
        }

        static MaterialSnapshot Read(Material mat, string path, int budget)
        {
            if (!path.EndsWith(".mat", StringComparison.OrdinalIgnoreCase) ||
                !AssetDatabase.IsMainAsset(mat) || !mat.shader ||
                !AssetDatabase.TryGetGUIDAndLocalFileIdentifier(mat, out string guid, out long id) ||
                id != 2100000 || new FileInfo(path).Length > budget) return null;
            var disk = File.ReadAllBytes(path);
            var source = Encoding.UTF8.GetString(disk).TrimStart('\ufeff').Replace("\r\n", "\n");
            var meta = File.ReadAllBytes(path + ".meta");
            if (!SingleMaterial(source, Main) ||
                !Encoding.UTF8.GetString(meta).Replace("\r\n", "\n").Contains("\nguid: " + guid + "\n")) return null;

            using (var serialized = new SerializedObject(mat))
            {
                var property = serialized.GetIterator();
                while (property.Next(true))
                {
                    if (property.propertyType != SerializedPropertyType.ObjectReference) continue;
                    var reference = property.objectReferenceValue;
                    if (reference ? !EditorUtility.IsPersistent(reference) : property.objectReferenceInstanceIDValue != 0)
                        return null;
                }
            }

            var tmp = Path.Combine(Path.GetTempPath(), "LibManor-" + Guid.NewGuid().ToString("N") + ".mat");
            var copy = Object.Instantiate(mat);
            try
            {
                copy.name = mat.name;
                EditorUtility.CopySerialized(mat, copy);
                UnityEditorInternal.InternalEditorUtility.SaveToSerializedFileAndForget(new Object[] { copy }, tmp, true);
                if (new FileInfo(tmp).Length > budget) return null;
                var yaml = File.ReadAllText(tmp).Replace("\r\n", "\n");
                if (!SingleMaterial(yaml, Clone) || !EditorUtility.IsDirty(mat)) return null;
                // Unity assigns ID 1 to the clone. Scene and prefab references use the original ID.
                return new MaterialSnapshot {
                    path = path, originalSha256 = Digest(disk), MetaDigest = Digest(meta),
                    yaml = Main + yaml.Substring(Clone.Length)
                };
            }
            finally
            {
                Object.DestroyImmediate(copy);
                File.Delete(tmp);
            }
        }

        internal static bool TryRead(out MaterialSnapshot[] result, bool includeEditing = false, bool allowEmpty = false)
        {
            result = null;
            var items = new List<MaterialSnapshot>();
            var total = 0;
            var limit = includeEditing ? EditingSnapshots.Limit : Limit;
            try
            {
                foreach (var mat in Resources.FindObjectsOfTypeAll<Material>())
                {
                    if (!mat || !EditorUtility.IsDirty(mat) || !EditorUtility.IsPersistent(mat)) continue;
                    var path = AssetDatabase.GetAssetPath(mat);
                    if (!HistoryCoordinator.IsHistoryAsset(path)) continue;
                    var item = Read(mat, path, limit - total);
                    if (item == null || items.Count >= 64) return false;
                    total += Encoding.UTF8.GetByteCount(item.yaml);
                    if (total > limit) return false;
                    items.Add(item);
                }
                if (includeEditing && !EditingSnapshots.Append(items, total)) return false;
            }
            catch (Exception) { return false; }
            if (items.Count == 0 && !allowEmpty) return false;
            items.Sort((x, y) => string.CompareOrdinal(x.path, y.path));
            result = items.ToArray();
            return true;
        }

        internal static bool Matches(MaterialSnapshot[] expected, bool includeEditing = false)
        {
            if (expected == null || !TryRead(out var now, includeEditing, expected.Length == 0) || now.Length != expected.Length) return false;
            for (var i = 0; i < expected.Length; i++)
            {
                var x = expected[i];
                var y = now[i];
                if (x.path != y.path || x.originalSha256 != y.originalSha256 ||
                    x.MetaDigest != y.MetaDigest || x.yaml != y.yaml) return false;
            }
            return true;
        }

    }
}
