using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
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

        static string Digest(byte[] bytes)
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

        static MaterialSnapshot Read(Material mat, string path)
        {
            if (!path.EndsWith(".mat", StringComparison.OrdinalIgnoreCase) ||
                !AssetDatabase.IsMainAsset(mat) || !mat.shader ||
                !AssetDatabase.TryGetGUIDAndLocalFileIdentifier(mat, out string guid, out long id) ||
                id != 2100000 || new FileInfo(path).Length > Limit) return null;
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
                if (new FileInfo(tmp).Length > Limit) return null;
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

        internal static bool TryRead(out MaterialSnapshot[] result)
        {
            result = null;
            var items = new List<MaterialSnapshot>();
            var total = 0;
            try
            {
                foreach (var mat in Resources.FindObjectsOfTypeAll<Material>())
                {
                    if (!mat || !EditorUtility.IsDirty(mat) || !EditorUtility.IsPersistent(mat)) continue;
                    var path = AssetDatabase.GetAssetPath(mat);
                    if (!HistoryCoordinator.IsHistoryAsset(path)) continue;
                    var item = Read(mat, path);
                    if (item == null || items.Count >= 64) return false;
                    total += Encoding.UTF8.GetByteCount(item.yaml);
                    if (total > Limit) return false;
                    items.Add(item);
                }
            }
            catch (Exception) { return false; }
            if (items.Count == 0) return false;
            items.Sort((x, y) => string.CompareOrdinal(x.path, y.path));
            result = items.ToArray();
            return true;
        }

        internal static bool Matches(MaterialSnapshot[] expected)
        {
            if (expected == null || !TryRead(out var now) || now.Length != expected.Length) return false;
            for (var i = 0; i < expected.Length; i++)
            {
                var x = expected[i];
                var y = now[i];
                if (x.path != y.path || x.originalSha256 != y.originalSha256 ||
                    x.MetaDigest != y.MetaDigest || x.yaml != y.yaml) return false;
            }
            return true;
        }

        // Sample only materials while idle. Do the file work only after tracking is confirmed.
        internal static string Fingerprint()
        {
            var items = new List<string>();
            foreach (var mat in Resources.FindObjectsOfTypeAll<Material>())
            {
                if (!mat || !EditorUtility.IsDirty(mat) || !EditorUtility.IsPersistent(mat)) continue;
                var path = AssetDatabase.GetAssetPath(mat);
                if (!HistoryCoordinator.IsHistoryAsset(path)) continue;
                // Bound the temporary list even if the editor has many dirty assets.
                if (items.Count == 64) return "over-limit";
                items.Add(path + "\n" + Digest(Encoding.UTF8.GetBytes(EditorJsonUtility.ToJson(mat))));
            }
            if (items.Count == 0) return null;
            items.Sort(StringComparer.Ordinal);
            return Digest(Encoding.UTF8.GetBytes(string.Join("\n", items)));
        }

        static double nextSample, stableSince, retryAfter;
        static string candidate, recorded, recordedTracking;
        static bool warned;
        static Task<HistoryStatusResult> pending;

        internal static void Remember(string key, string tracking)
        {
            recorded = key;
            recordedTracking = tracking;
            warned = false;
            retryAfter = EditorApplication.timeSinceStartup + 60;
        }

        internal static void Tick()
        {
            var now = EditorApplication.timeSinceStartup;
            if (now < nextSample || EditorApplication.isPlayingOrWillChangePlaymode ||
                EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            nextSample = now + 3;
            if (ImportQueue.Active(out _, out _, out _) || !Bridge.HasToken()) return;
            if (pending == null && now < retryAfter) return;
            var key = Fingerprint();
            if (key != candidate)
            {
                candidate = key;
                stableSince = now;
                pending = null;
            }
            if (key == null)
            {
                recorded = null;
                warned = false;
                return;
            }
            if (now - stableSince < 6) return;
            if (pending == null)
            {
                pending = HistoryCoordinator.QueryStatusAsync();
                return;
            }
            if (!pending.IsCompleted) return;
            var task = pending;
            pending = null;
            retryAfter = now + 30;
            if (task.IsCanceled || task.IsFaulted) return;
            var status = task.Result;
            if (status.Kind != HistoryStatusKind.Active || !status.SupportsMaterialSnapshots ||
                (recorded == key && recordedTracking == status.TrackingId)) return;
            HistoryCoordinator.TryStartCoordinatedCapture("unsaved_material", (ok, _, message) =>
            {
                if (ok) Debug.Log(Bridge.ProductName + ": " + message);
                else if (!warned)
                {
                    warned = true;
                    Debug.LogWarning(Bridge.ProductName + ": マテリアルの自動記録を確認できません。再試行します。" + message);
                }
            }, status);
        }
    }
}
