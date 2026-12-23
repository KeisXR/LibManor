// アバターの構造化マテリアル・シェーダー・テクスチャ設定スナップショットおよび
// VPM パッケージバージョン（NDMF / Modular Avatar / lilToon / VRChat Avatars）の読取専用抽出器。
// - renderer.sharedMaterials と読取専用 SerializedObject のみを使用し、いかなるアセットも変更・dirty 化しない。
// - VRChat SDK / NDMF / Modular Avatar / lilToon へのコンパイル依存を一切持たない。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using UnityEditor;
using UnityEngine;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    [Serializable]
    public sealed class AvatarMaterialSnapshot
    {
        public string avatarName = "";
        public string avatarId = "";
        public List<MaterialDetailEntry> materials = new List<MaterialDetailEntry>();
    }

    [Serializable]
    public sealed class MeshSlotRef
    {
        public string meshName = "";
        public int materialSlot;
    }

    [Serializable]
    public sealed class MaterialDetailEntry
    {
        public string materialName = "";
        public string materialGuid = "";
        public long materialLocalId;
        public string materialPath = "";
        public string shaderName = "";
        public string shaderGuid = "";
        public List<string> sharedMeshes = new List<string>();
        public List<MeshSlotRef> meshSlots = new List<MeshSlotRef>();
        public List<MaterialColorEntry> colors = new List<MaterialColorEntry>();
        public List<MaterialFloatEntry> floats = new List<MaterialFloatEntry>();
        public List<MaterialTextureEntry> textures = new List<MaterialTextureEntry>();
    }

    [Serializable]
    public sealed class MaterialColorEntry
    {
        public string name = "";
        public float r;
        public float g;
        public float b;
        public float a;
    }

    [Serializable]
    public sealed class MaterialFloatEntry
    {
        public string name = "";
        public float value;
    }

    [Serializable]
    public sealed class MaterialTextureEntry
    {
        public string slot = "";
        public string guid = "";
        public string path = "";
    }

    public static class VisualHistorySnapshot
    {
        public static readonly string[] TrackedPackages =
        {
            "nadena.dev.ndmf",
            "nadena.dev.modular-avatar",
            "jp.lilxyzw.liltoon",
            "com.vrchat.avatars",
        };

        const int MaxHierarchyDepth = 64;
        static Dictionary<string, string> cachedPluginVersions;

        /// 対象アバターの有効なメッシュからマテリアル設定を読取専用で抽出し、同一マテリアルを重複排除する。
        public static AvatarMaterialSnapshot Capture(GameObject avatarRoot, string avatarId = "")
        {
            var snapshot = new AvatarMaterialSnapshot
            {
                avatarName = avatarRoot != null ? (avatarRoot.name ?? "") : "",
                avatarId = avatarId ?? "",
                materials = new List<MaterialDetailEntry>(),
            };

            if (!avatarRoot) return snapshot;

            var byMaterialKey = new Dictionary<string, MaterialDetailEntry>(StringComparer.Ordinal);
            CollectRendererMaterialsRecursive(avatarRoot.transform, avatarRoot.transform, "", byMaterialKey, snapshot.materials, 0);

            for (var i = 0; i < snapshot.materials.Count; i++)
            {
                var entry = snapshot.materials[i];
                entry.meshSlots.Sort((a, b) =>
                {
                    var cmp = string.CompareOrdinal(a.meshName, b.meshName);
                    return cmp != 0 ? cmp : a.materialSlot.CompareTo(b.materialSlot);
                });
                entry.sharedMeshes.Clear();
                for (var s = 0; s < entry.meshSlots.Count; s++)
                {
                    var slotRef = entry.meshSlots[s];
                    var label = FormatSharedMeshLabel(slotRef.meshName, slotRef.materialSlot);
                    if (!entry.sharedMeshes.Contains(label))
                        entry.sharedMeshes.Add(label);
                }
            }

            snapshot.materials.Sort((a, b) =>
            {
                var cmp = string.CompareOrdinal(a.materialPath, b.materialPath);
                if (cmp != 0) return cmp;
                cmp = string.CompareOrdinal(a.materialGuid, b.materialGuid);
                if (cmp != 0) return cmp;
                cmp = a.materialLocalId.CompareTo(b.materialLocalId);
                if (cmp != 0) return cmp;
                return string.CompareOrdinal(a.materialName, b.materialName);
            });
            return snapshot;
        }

        public static string ToJson(AvatarMaterialSnapshot snapshot, bool prettyPrint = false)
        {
            return JsonUtility.ToJson(snapshot ?? new AvatarMaterialSnapshot(), prettyPrint);
        }

        /// Packages/vpm-manifest.json から主要プラグインのインストール版を読取専用で取得する（ドメインリロード単位でキャッシュ）。
        public static Dictionary<string, string> GetInstalledPluginVersions()
        {
            if (cachedPluginVersions == null)
                cachedPluginVersions = ReadInstalledPluginVersions();
            return new Dictionary<string, string>(cachedPluginVersions, StringComparer.Ordinal);
        }

        internal static void ClearPluginVersionCache()
        {
            cachedPluginVersions = null;
        }

        static void CollectRendererMaterialsRecursive(
            Transform root,
            Transform current,
            string relativePath,
            Dictionary<string, MaterialDetailEntry> byMaterialKey,
            List<MaterialDetailEntry> output,
            int depth)
        {
            if (!current || depth > MaxHierarchyDepth) return;
            // ルート自体は非アクティブでも配下の有効状態（activeSelf）をそのまま反映する。
            if (current != root && !current.gameObject.activeSelf) return;

            var meshName = string.IsNullOrEmpty(relativePath) ? (current.name ?? "") : relativePath;
            var renderer = current.GetComponent<Renderer>();
            if (renderer != null && renderer.enabled &&
                (renderer is SkinnedMeshRenderer || renderer is MeshRenderer))
            {
                var sharedMaterials = renderer.sharedMaterials;
                if (sharedMaterials != null)
                {
                    for (var slot = 0; slot < sharedMaterials.Length; slot++)
                    {
                        var mat = sharedMaterials[slot];
                        if (mat == null) continue;
                        string guid;
                        long localId;
                        string key;
                        if (TryGetAssetGuidAndLocalIdSafe(mat, out guid, out localId))
                        {
                            key = guid + ":" + localId.ToString(CultureInfo.InvariantCulture);
                        }
                        else
                        {
                            guid = "";
                            localId = 0;
                            key = "inst:" + mat.GetInstanceID().ToString(CultureInfo.InvariantCulture);
                        }

                        if (!byMaterialKey.TryGetValue(key, out var entry))
                        {
                            entry = ExtractMaterialDetailEntry(mat, guid, localId);
                            byMaterialKey[key] = entry;
                            output.Add(entry);
                        }

                        AddMeshSlotUnique(entry, meshName, slot);
                    }
                }
            }

            var childCount = current.childCount;
            for (var i = 0; i < childCount; i++)
            {
                var child = current.GetChild(i);
                var childPath = string.IsNullOrEmpty(relativePath)
                    ? (child.name ?? "")
                    : relativePath + "/" + (child.name ?? "");
                CollectRendererMaterialsRecursive(root, child, childPath, byMaterialKey, output, depth + 1);
            }
        }

        static void AddMeshSlotUnique(MaterialDetailEntry entry, string meshName, int slot)
        {
            var safeMesh = meshName ?? "";
            for (var i = 0; i < entry.meshSlots.Count; i++)
            {
                if (entry.meshSlots[i].materialSlot == slot &&
                    string.Equals(entry.meshSlots[i].meshName, safeMesh, StringComparison.Ordinal))
                {
                    return;
                }
            }
            entry.meshSlots.Add(new MeshSlotRef
            {
                meshName = safeMesh,
                materialSlot = slot,
            });
        }

        static string FormatSharedMeshLabel(string meshName, int slot)
        {
            return (meshName ?? "") + " (slot " + slot.ToString(CultureInfo.InvariantCulture) + ")";
        }

        static MaterialDetailEntry ExtractMaterialDetailEntry(Material mat, string guid, long localId)
        {
            var entry = new MaterialDetailEntry
            {
                materialName = mat.name ?? "",
                materialPath = GetAssetPathSafe(mat),
                materialGuid = guid ?? "",
                materialLocalId = localId,
                shaderName = mat.shader != null ? (mat.shader.name ?? "") : "",
                shaderGuid = mat.shader != null ? GetAssetGuidSafe(mat.shader) : "",
            };

            try
            {
                using (var serialized = new SerializedObject(mat))
                {
                    ExtractColors(serialized, entry.colors);
                    ExtractFloats(serialized, entry.floats);
                    ExtractTextures(serialized, entry.textures);
                }
            }
            catch (Exception)
            {
                // 読取専用スナップショットの失敗で撮影や履歴を止めない。
            }

            entry.colors.Sort((a, b) => string.CompareOrdinal(a.name, b.name));
            entry.floats.Sort((a, b) => string.CompareOrdinal(a.name, b.name));
            entry.textures.Sort((a, b) => string.CompareOrdinal(a.slot, b.slot));
            return entry;
        }

        static void ExtractColors(SerializedObject serialized, List<MaterialColorEntry> target)
        {
            var prop = serialized.FindProperty("m_SavedProperties.m_Colors");
            if (prop == null || !prop.isArray) return;
            var count = prop.arraySize;
            for (var i = 0; i < count; i++)
            {
                var elem = prop.GetArrayElementAtIndex(i);
                var nameProp = elem.FindPropertyRelative("first");
                var valProp = elem.FindPropertyRelative("second");
                if (nameProp == null || valProp == null) continue;
                var name = nameProp.stringValue;
                if (string.IsNullOrEmpty(name)) continue;
                var c = valProp.colorValue;
                target.Add(new MaterialColorEntry
                {
                    name = name,
                    r = SanitizeFloat(c.r),
                    g = SanitizeFloat(c.g),
                    b = SanitizeFloat(c.b),
                    a = SanitizeFloat(c.a),
                });
            }
        }

        static void ExtractFloats(SerializedObject serialized, List<MaterialFloatEntry> target)
        {
            var floatsProp = serialized.FindProperty("m_SavedProperties.m_Floats");
            if (floatsProp != null && floatsProp.isArray)
            {
                var count = floatsProp.arraySize;
                for (var i = 0; i < count; i++)
                {
                    var elem = floatsProp.GetArrayElementAtIndex(i);
                    var nameProp = elem.FindPropertyRelative("first");
                    var valProp = elem.FindPropertyRelative("second");
                    if (nameProp == null || valProp == null) continue;
                    var name = nameProp.stringValue;
                    if (string.IsNullOrEmpty(name)) continue;
                    target.Add(new MaterialFloatEntry
                    {
                        name = name,
                        value = SanitizeFloat(valProp.floatValue),
                    });
                }
            }

            var intsProp = serialized.FindProperty("m_SavedProperties.m_Ints");
            if (intsProp != null && intsProp.isArray)
            {
                var count = intsProp.arraySize;
                for (var i = 0; i < count; i++)
                {
                    var elem = intsProp.GetArrayElementAtIndex(i);
                    var nameProp = elem.FindPropertyRelative("first");
                    var valProp = elem.FindPropertyRelative("second");
                    if (nameProp == null || valProp == null) continue;
                    var name = nameProp.stringValue;
                    if (string.IsNullOrEmpty(name)) continue;
                    target.Add(new MaterialFloatEntry
                    {
                        name = name,
                        value = valProp.intValue,
                    });
                }
            }
        }

        static void ExtractTextures(SerializedObject serialized, List<MaterialTextureEntry> target)
        {
            var prop = serialized.FindProperty("m_SavedProperties.m_TexEnvs");
            if (prop == null || !prop.isArray) return;
            var count = prop.arraySize;
            for (var i = 0; i < count; i++)
            {
                var elem = prop.GetArrayElementAtIndex(i);
                var nameProp = elem.FindPropertyRelative("first");
                var texProp = elem.FindPropertyRelative("second.m_Texture");
                if (nameProp == null || texProp == null) continue;
                var slotName = nameProp.stringValue;
                if (string.IsNullOrEmpty(slotName)) continue;
                var texObj = texProp.objectReferenceValue;
                if (texObj == null) continue;
                target.Add(new MaterialTextureEntry
                {
                    slot = slotName,
                    guid = GetAssetGuidSafe(texObj),
                    path = GetAssetPathSafe(texObj),
                });
            }
        }

        static float SanitizeFloat(float v)
        {
            return float.IsNaN(v) || float.IsInfinity(v) ? 0f : v;
        }

        static string GetAssetPathSafe(Object asset)
        {
            if (!asset || !EditorUtility.IsPersistent(asset)) return "";
            var path = AssetDatabase.GetAssetPath(asset);
            return string.IsNullOrEmpty(path) ? "" : path.Replace('\\', '/');
        }

        static bool TryGetAssetGuidAndLocalIdSafe(Object asset, out string guid, out long localId)
        {
            guid = "";
            localId = 0;
            if (!asset || !EditorUtility.IsPersistent(asset)) return false;
            if (AssetDatabase.TryGetGUIDAndLocalFileIdentifier(asset, out string foundGuid, out long foundLocalId) &&
                !string.IsNullOrEmpty(foundGuid))
            {
                guid = foundGuid;
                localId = foundLocalId;
                return true;
            }
            return false;
        }

        static string GetAssetGuidSafe(Object asset)
        {
            return TryGetAssetGuidAndLocalIdSafe(asset, out var guid, out _) ? guid : "";
        }

        static Dictionary<string, string> ReadInstalledPluginVersions()
        {
            var versions = new Dictionary<string, string>(StringComparer.Ordinal);
            try
            {
                var projectRoot = Directory.GetParent(Application.dataPath)?.FullName;
                if (string.IsNullOrEmpty(projectRoot)) return versions;

                var manifestPath = Path.Combine(projectRoot, "Packages", "vpm-manifest.json");
                if (File.Exists(manifestPath))
                {
                    var json = File.ReadAllText(manifestPath, Encoding.UTF8);
                    var parsed = ParseVpmManifestVersions(json);
                    foreach (var kv in parsed)
                        versions[kv.Key] = kv.Value;
                }

                // vpm-manifest.json に無い組み込み・ローカル配置パッケージは package.json から補完する。
                for (var i = 0; i < TrackedPackages.Length; i++)
                {
                    var pkgId = TrackedPackages[i];
                    if (versions.ContainsKey(pkgId)) continue;
                    var pkgJsonPath = Path.Combine(projectRoot, "Packages", pkgId, "package.json");
                    if (!File.Exists(pkgJsonPath)) continue;
                    try
                    {
                        var pkgJson = File.ReadAllText(pkgJsonPath, Encoding.UTF8);
                        var ver = ParseTopLevelStringField(pkgJson, "version");
                        if (!string.IsNullOrEmpty(ver))
                            versions[pkgId] = ver;
                    }
                    catch (Exception) { }
                }
            }
            catch (Exception)
            {
                // 読取失敗でも空辞書で続行する。
            }
            return versions;
        }

        /// Packages/vpm-manifest.json の "locked"（優先）および "dependencies" から対象パッケージ版を読み取る。
        internal static Dictionary<string, string> ParseVpmManifestVersions(string json)
        {
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            if (string.IsNullOrEmpty(json)) return result;

            var root = MiniJson.ParseObject(json);
            if (root == null) return result;

            ExtractSectionVersions(root, "locked", result);
            ExtractSectionVersions(root, "dependencies", result);
            return result;
        }

        static void ExtractSectionVersions(
            Dictionary<string, object> root,
            string sectionName,
            Dictionary<string, string> result)
        {
            if (!root.TryGetValue(sectionName, out var sectionObj)) return;
            var section = sectionObj as Dictionary<string, object>;
            if (section == null) return;

            for (var i = 0; i < TrackedPackages.Length; i++)
            {
                var pkgId = TrackedPackages[i];
                if (result.ContainsKey(pkgId)) continue;
                if (!section.TryGetValue(pkgId, out var entryObj)) continue;
                var entry = entryObj as Dictionary<string, object>;
                if (entry == null) continue;
                if (entry.TryGetValue("version", out var verObj) && verObj is string ver && !string.IsNullOrEmpty(ver))
                    result[pkgId] = ver;
            }
        }

        static string ParseTopLevelStringField(string json, string fieldName)
        {
            var root = MiniJson.ParseObject(json);
            if (root == null) return null;
            if (root.TryGetValue(fieldName, out var value) && value is string str)
                return str;
            return null;
        }

        // 外部ライブラリ不要の最小読取専用 JSON パーサー（vpm-manifest.json / package.json 用）。
        static class MiniJson
        {
            public static Dictionary<string, object> ParseObject(string text)
            {
                if (string.IsNullOrEmpty(text)) return null;
                var index = 0;
                SkipWhitespace(text, ref index);
                if (index >= text.Length || text[index] != '{') return null;
                try
                {
                    return ReadObject(text, ref index, 0);
                }
                catch (Exception)
                {
                    return null;
                }
            }

            static Dictionary<string, object> ReadObject(string text, ref int index, int depth)
            {
                if (depth > 32) return null;
                var map = new Dictionary<string, object>(StringComparer.Ordinal);
                index++; // '{'
                SkipWhitespace(text, ref index);
                if (index < text.Length && text[index] == '}')
                {
                    index++;
                    return map;
                }

                while (index < text.Length)
                {
                    SkipWhitespace(text, ref index);
                    if (index >= text.Length || text[index] != '"') return null;
                    var key = ReadString(text, ref index);
                    if (key == null) return null;

                    SkipWhitespace(text, ref index);
                    if (index >= text.Length || text[index] != ':') return null;
                    index++;

                    var val = ReadValue(text, ref index, depth + 1);
                    map[key] = val;

                    SkipWhitespace(text, ref index);
                    if (index >= text.Length) return null;
                    if (text[index] == ',')
                    {
                        index++;
                        continue;
                    }
                    if (text[index] == '}')
                    {
                        index++;
                        return map;
                    }
                    return null;
                }
                return null;
            }

            static object ReadValue(string text, ref int index, int depth)
            {
                if (depth > 32) return null;
                SkipWhitespace(text, ref index);
                if (index >= text.Length) return null;

                var c = text[index];
                if (c == '{') return ReadObject(text, ref index, depth);
                if (c == '[') return ReadArray(text, ref index, depth);
                if (c == '"') return ReadString(text, ref index);
                if (c == 't' && MatchLiteral(text, ref index, "true")) return true;
                if (c == 'f' && MatchLiteral(text, ref index, "false")) return false;
                if (c == 'n' && MatchLiteral(text, ref index, "null")) return null;
                return ReadNumberToken(text, ref index);
            }

            static List<object> ReadArray(string text, ref int index, int depth)
            {
                var list = new List<object>();
                index++; // '['
                SkipWhitespace(text, ref index);
                if (index < text.Length && text[index] == ']')
                {
                    index++;
                    return list;
                }
                while (index < text.Length)
                {
                    list.Add(ReadValue(text, ref index, depth + 1));
                    SkipWhitespace(text, ref index);
                    if (index >= text.Length) return null;
                    if (text[index] == ',')
                    {
                        index++;
                        continue;
                    }
                    if (text[index] == ']')
                    {
                        index++;
                        return list;
                    }
                    return null;
                }
                return null;
            }

            static string ReadString(string text, ref int index)
            {
                index++; // '"'
                var sb = new StringBuilder();
                while (index < text.Length)
                {
                    var c = text[index++];
                    if (c == '"') return sb.ToString();
                    if (c == '\\')
                    {
                        if (index >= text.Length) return null;
                        var esc = text[index++];
                        switch (esc)
                        {
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case '/': sb.Append('/'); break;
                            case 'b': sb.Append('\b'); break;
                            case 'f': sb.Append('\f'); break;
                            case 'n': sb.Append('\n'); break;
                            case 'r': sb.Append('\r'); break;
                            case 't': sb.Append('\t'); break;
                            case 'u':
                                if (index + 4 > text.Length) return null;
                                var hex = text.Substring(index, 4);
                                index += 4;
                                if (ushort.TryParse(hex, System.Globalization.NumberStyles.HexNumber, null, out var code))
                                    sb.Append((char)code);
                                break;
                            default:
                                sb.Append(esc);
                                break;
                        }
                    }
                    else
                    {
                        sb.Append(c);
                    }
                }
                return null;
            }

            static string ReadNumberToken(string text, ref int index)
            {
                var start = index;
                while (index < text.Length)
                {
                    var c = text[index];
                    if ((c >= '0' && c <= '9') || c == '-' || c == '+' || c == '.' || c == 'e' || c == 'E')
                        index++;
                    else
                        break;
                }
                return index > start ? text.Substring(start, index - start) : null;
            }

            static bool MatchLiteral(string text, ref int index, string literal)
            {
                if (index + literal.Length > text.Length) return false;
                if (string.CompareOrdinal(text, index, literal, 0, literal.Length) != 0) return false;
                index += literal.Length;
                return true;
            }

            static void SkipWhitespace(string text, ref int index)
            {
                while (index < text.Length && char.IsWhiteSpace(text[index]))
                    index++;
            }
        }
    }
}
