// 隔離した PreviewRenderUtility 上で Humanoid アバター 1 体の上半身ポートレート（PNG）を撮影する。
// - ユーザーのシーン・オブジェクト・RenderSettings・アセットを一切変更・dirty 化しない。
// - クローンは非アクティブな親の下で生成し、有効化前に MonoBehaviour 等を外すため、
//   [ExecuteAlways] などのユーザー処理を実行せず、保存ポーズと子の非表示状態をそのまま保つ。
// - VRChat SDK や任意モジュール（ParticleSystem / Audio / UI / Physics 等）へのコンパイル依存を持たない。
using System;
using System.Collections.Generic;
using UnityEditor;
using UnityEngine;
using UnityEngine.Rendering;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    internal static class AvatarPortraitCapture
    {
        internal const int PrimaryWidth = 960;
        internal const int PrimaryHeight = 720;
        internal const int FallbackWidth = 640;
        internal const int FallbackHeight = 480;

        // 960x720 で 1 MiB を超える極端なノイズ画像のみ 640x480 へ落とし、巨大画像の送信を防ぐ。
        internal const int SoftMaxPngBytes = 1024 * 1024;
        internal const int HardMaxPngBytes = 1536 * 1024;

        internal const float TargetEyeDropUnits = 0.176f;
        internal const float VisibleHeightUnits = 1.74f;
        internal const float CameraYawDegrees = 10f;
        internal const float CameraPitchDegrees = 3f;
        internal const float VerticalFovDegrees = 16f;

        // 灰青背景（暗髪・白髪のどちらも潰れにくい中明度の落ち着いたスレート調）
        static readonly Color BackgroundColor = new Color(0.27f, 0.31f, 0.37f, 1f);
        static readonly Color AmbientColor = new Color(0.30f, 0.32f, 0.36f, 1f);
        static readonly Color KeyLightColor = new Color(1.0f, 0.99f, 0.97f, 1f);
        static readonly Color FillLightColor = new Color(0.86f, 0.90f, 1.0f, 1f);

        internal struct Framing
        {
            public Vector3 CameraPosition;
            public Quaternion CameraRotation;
            public Vector3 TargetPosition;
            public Vector3 Forward;
            public float Unit;
            public float Distance;
            public float NearClip;
            public float FarClip;
        }

        internal static bool HasGraphicsDevice()
        {
            return SystemInfo.graphicsDeviceType != GraphicsDeviceType.Null;
        }

        /// Humanoid Animator を持つアバターか（非アクティブな GameObject でも判定可能）。
        internal static bool IsHumanoidAvatar(GameObject candidate)
        {
            if (!candidate) return false;
            var animator = candidate.GetComponent<Animator>();
            if (!animator) return false;
            var avatar = animator.avatar;
            return avatar != null && avatar.isValid && avatar.isHuman;
        }

        /// 目の中点（なければ Head）、頭腰間距離 unit、上腕左右から正面とカメラ配置を計算する。
        internal static Framing ComputeFraming(
            Vector3? leftEye,
            Vector3? rightEye,
            Vector3? head,
            Vector3? hips,
            Vector3? leftUpperArm,
            Vector3? rightUpperArm,
            Vector3 fallbackForward,
            Bounds fallbackBounds)
        {
            var up = Vector3.up;

            // 目の中点（片目だけある場合は Head を優先、なければ片目、なければ Bounds から推定）
            Vector3 eyePos;
            if (leftEye.HasValue && rightEye.HasValue)
                eyePos = (leftEye.Value + rightEye.Value) * 0.5f;
            else if (head.HasValue)
                eyePos = head.Value;
            else if (leftEye.HasValue)
                eyePos = leftEye.Value;
            else if (rightEye.HasValue)
                eyePos = rightEye.Value;
            else
                eyePos = fallbackBounds.center + up * (fallbackBounds.extents.y * 0.65f);

            // 頭腰間距離 unit
            float unit = 0f;
            if (head.HasValue && hips.HasValue)
                unit = Vector3.Distance(head.Value, hips.Value);
            if (unit < 0.05f || float.IsNaN(unit) || float.IsInfinity(unit))
            {
                var height = fallbackBounds.size.y;
                unit = height > 0.05f ? Mathf.Clamp(height * 0.42f, 0.1f, 10f) : 0.55f;
            }

            // 上腕左右から正面: Cross(right - left, up)
            var forward = Vector3.zero;
            if (rightUpperArm.HasValue && leftUpperArm.HasValue)
            {
                forward = Vector3.Cross(rightUpperArm.Value - leftUpperArm.Value, up);
                forward.y = 0f;
            }
            if (forward.sqrMagnitude < 1e-6f)
            {
                forward = fallbackForward;
                forward.y = 0f;
            }
            if (forward.sqrMagnitude < 1e-6f)
                forward = Vector3.forward;
            forward.Normalize();

            // 注視点 = 目 - 上 * 0.176 * unit、縦可視高さ = 1.74 * unit、縦 FOV = 16°
            var target = eyePos - up * (TargetEyeDropUnits * unit);
            var visibleHeight = VisibleHeightUnits * unit;
            var halfFovRad = (VerticalFovDegrees * 0.5f) * Mathf.Deg2Rad;
            var distance = visibleHeight / (2f * Mathf.Tan(halfFovRad));

            // 横 10 度、上 3 度
            var yawDir = (Quaternion.AngleAxis(CameraYawDegrees, up) * forward).normalized;
            var pitchRad = CameraPitchDegrees * Mathf.Deg2Rad;
            var camDir = (yawDir * Mathf.Cos(pitchRad) + up * Mathf.Sin(pitchRad)).normalized;
            var camPos = target + camDir * distance;
            var camRot = Quaternion.LookRotation((target - camPos).normalized, up);

            var nearClip = Mathf.Clamp(distance * 0.05f, 0.01f, 0.5f);
            var farClip = Mathf.Max(100f, distance * 12f);

            return new Framing
            {
                CameraPosition = camPos,
                CameraRotation = camRot,
                TargetPosition = target,
                Forward = forward,
                Unit = unit,
                Distance = distance,
                NearClip = nearClip,
                FarClip = farClip,
            };
        }

        /// アバター 1 体を隔離プレビューで撮影して PNG バイト列を返す。失敗・サイズ超過時は null。
        internal static byte[] CaptureAvatarPng(GameObject original, int width = PrimaryWidth, int height = PrimaryHeight)
        {
            if (!original || !IsHumanoidAvatar(original) || !HasGraphicsDevice()) return null;

            PreviewRenderUtility preview = null;
            GameObject holder = null;
            try
            {
                preview = new PreviewRenderUtility();
                preview.ambientColor = AmbientColor;

                // 非アクティブな親を先にプレビューシーンへ移してからクローンを生成する。
                // これにより、クローン上の [ExecuteAlways] 等の Awake / OnEnable が一度も走らない。
                holder = new GameObject("VRCLibMan_AvatarPortraitHolder");
                holder.hideFlags = HideFlags.HideAndDontSave;
                holder.SetActive(false);
                preview.AddSingleGO(holder);

                var clone = Object.Instantiate(original, holder.transform, false);
                clone.hideFlags = HideFlags.HideAndDontSave;
                // 大座標の浮動小数点誤差を避けるため原点へ移しつつ、ワールド回転・スケールと子のローカル姿勢を保持する。
                clone.transform.localPosition = Vector3.zero;
                clone.transform.localRotation = original.transform.rotation;
                clone.transform.localScale = original.transform.lossyScale;

                SanitizeClone(clone);

                // ルートのみ有効化し、子の activeSelf（非表示設定）はそのまま維持する。
                clone.SetActive(true);
                holder.SetActive(true);

                var framing = ComputeCloneFraming(clone);

                var png = RenderPortraitPng(preview, framing, width, height);
                if (png != null && png.Length > SoftMaxPngBytes &&
                    (width > FallbackWidth || height > FallbackHeight))
                {
                    png = RenderPortraitPng(preview, framing, FallbackWidth, FallbackHeight);
                }
                if (png == null || png.Length == 0 || png.Length > HardMaxPngBytes)
                    return null;
                return png;
            }
            catch (Exception)
            {
                return null;
            }
            finally
            {
                if (holder != null)
                {
                    try { Object.DestroyImmediate(holder); } catch (Exception) { }
                }
                if (preview != null)
                {
                    try { preview.Cleanup(); } catch (Exception) { }
                }
            }
        }

        static void SanitizeClone(GameObject clone)
        {
            var rootAnimator = clone.GetComponent<Animator>();
            var transforms = clone.GetComponentsInChildren<Transform>(true);
            for (var i = 0; i < transforms.Length; i++)
            {
                var go = transforms[i].gameObject;
                go.hideFlags = HideFlags.HideAndDontSave;

                StripMonoBehaviours(go);
                SanitizeBuiltInComponents(go, rootAnimator);
            }
        }

        /// [RequireComponent] の依存順を守りながらすべての MonoBehaviour を無効化・破棄する。
        static void StripMonoBehaviours(GameObject go)
        {
            var behaviours = go.GetComponents<MonoBehaviour>();
            if (behaviours == null || behaviours.Length == 0) return;

            var remaining = new List<MonoBehaviour>(behaviours.Length);
            for (var i = 0; i < behaviours.Length; i++)
            {
                var mb = behaviours[i];
                if (mb == null) continue;
                mb.enabled = false;
                remaining.Add(mb);
            }

            // 他のコンポーネントから RequireComponent されていないものから順に破棄する。
            for (var pass = 0; pass < behaviours.Length && remaining.Count > 0; pass++)
            {
                var allComponents = go.GetComponents<Component>();
                var removedAny = false;
                for (var i = remaining.Count - 1; i >= 0; i--)
                {
                    var candidate = remaining[i];
                    if (candidate == null)
                    {
                        remaining.RemoveAt(i);
                        continue;
                    }
                    if (IsRequiredByAnotherComponent(candidate, allComponents)) continue;
                    Object.DestroyImmediate(candidate, false);
                    remaining.RemoveAt(i);
                    removedAny = true;
                }
                if (!removedAny) break;
            }
        }

        static bool IsRequiredByAnotherComponent(Component target, Component[] components)
        {
            var targetType = target.GetType();
            for (var i = 0; i < components.Length; i++)
            {
                var other = components[i];
                if (other == null || ReferenceEquals(other, target)) continue;
                var attrs = other.GetType().GetCustomAttributes(typeof(RequireComponent), true);
                for (var a = 0; a < attrs.Length; a++)
                {
                    if (!(attrs[a] is RequireComponent req)) continue;
                    if (MatchesRequired(req.m_Type0, targetType) ||
                        MatchesRequired(req.m_Type1, targetType) ||
                        MatchesRequired(req.m_Type2, targetType))
                    {
                        return true;
                    }
                }
            }
            return false;
        }

        static bool MatchesRequired(Type required, Type candidate)
        {
            return required != null && required.IsAssignableFrom(candidate);
        }

        static void SanitizeBuiltInComponents(GameObject go, Animator rootAnimator)
        {
            var components = go.GetComponents<Component>();
            for (var i = 0; i < components.Length; i++)
            {
                var c = components[i];
                if (c == null) continue;

                if (c is Animator animator)
                {
                    // コントローラーを外し、保存ポーズを上書きしない。子の Animator は停止する。
                    animator.runtimeAnimatorController = null;
                    animator.cullingMode = AnimatorCullingMode.AlwaysAnimate;
                    animator.enabled = ReferenceEquals(animator, rootAnimator);
                    continue;
                }

                if (c is SkinnedMeshRenderer smr)
                {
                    // 狭い FOV (16°) での誤カリングを防ぐ。元の enabled 状態は維持する。
                    smr.updateWhenOffscreen = true;
                    continue;
                }

                if (c is LODGroup lod)
                {
                    lod.ForceLOD(0);
                    continue;
                }

                if (c is Camera cam)
                {
                    cam.enabled = false;
                    continue;
                }

                if (c is Light light)
                {
                    light.enabled = false;
                    continue;
                }

                if (c is ReflectionProbe probe)
                {
                    probe.enabled = false;
                    continue;
                }

                if (c is TrailRenderer trail)
                {
                    trail.enabled = false;
                    continue;
                }

                if (c is LineRenderer line)
                {
                    line.enabled = false;
                    continue;
                }

                // 任意モジュールに依存しないよう、型名でパーティクル・音声・UI・クロス・Constraint を停止する。
                var fullName = c.GetType().FullName ?? "";
                if (c is Renderer renderer && ShouldDisableExtraRenderer(fullName))
                {
                    renderer.enabled = false;
                    continue;
                }

                if (c is Behaviour behaviour && ShouldDisableExtraBehaviour(fullName))
                {
                    behaviour.enabled = false;
                }
            }
        }

        static bool ShouldDisableExtraRenderer(string fullName)
        {
            return fullName == "UnityEngine.ParticleSystemRenderer" ||
                fullName == "UnityEngine.VFX.VFXRenderer";
        }

        static bool ShouldDisableExtraBehaviour(string fullName)
        {
            return fullName == "UnityEngine.Canvas" ||
                fullName == "UnityEngine.AudioSource" ||
                fullName == "UnityEngine.AudioListener" ||
                fullName == "UnityEngine.Cloth" ||
                fullName == "UnityEngine.Playables.PlayableDirector" ||
                fullName == "UnityEngine.Video.VideoPlayer" ||
                fullName.StartsWith("UnityEngine.Animations.", StringComparison.Ordinal);
        }

        static Framing ComputeCloneFraming(GameObject clone)
        {
            var animator = clone.GetComponent<Animator>();
            var boneMap = BuildHumanBoneFallbackMap(clone, animator != null ? animator.avatar : null);

            Vector3? BonePos(HumanBodyBones bone)
            {
                Transform t = null;
                if (animator != null && animator.isHuman)
                    t = animator.GetBoneTransform(bone);
                if (t == null && boneMap != null)
                    boneMap.TryGetValue(bone, out t);
                return t != null ? (Vector3?)t.position : null;
            }

            var bounds = ComputeVisibleBounds(clone);
            return ComputeFraming(
                BonePos(HumanBodyBones.LeftEye),
                BonePos(HumanBodyBones.RightEye),
                BonePos(HumanBodyBones.Head),
                BonePos(HumanBodyBones.Hips),
                BonePos(HumanBodyBones.LeftUpperArm),
                BonePos(HumanBodyBones.RightUpperArm),
                clone.transform.forward,
                bounds);
        }

        /// GetBoneTransform が取れないケース向けに Avatar.humanDescription からボーン Transform を補完する。
        static Dictionary<HumanBodyBones, Transform> BuildHumanBoneFallbackMap(GameObject clone, Avatar avatar)
        {
            if (avatar == null || !avatar.isValid || !avatar.isHuman) return null;
            var human = avatar.humanDescription.human;
            if (human == null || human.Length == 0) return null;

            var needed = new[]
            {
                HumanBodyBones.LeftEye,
                HumanBodyBones.RightEye,
                HumanBodyBones.Head,
                HumanBodyBones.Hips,
                HumanBodyBones.LeftUpperArm,
                HumanBodyBones.RightUpperArm,
            };

            var byHumanName = new Dictionary<string, HumanBodyBones>(needed.Length, StringComparer.Ordinal);
            var traitNames = HumanTrait.BoneName;
            for (var i = 0; i < needed.Length; i++)
            {
                var idx = (int)needed[i];
                if (idx >= 0 && idx < traitNames.Length)
                    byHumanName[traitNames[idx]] = needed[i];
            }

            var boneNameToHuman = new Dictionary<string, HumanBodyBones>(needed.Length, StringComparer.Ordinal);
            for (var i = 0; i < human.Length; i++)
            {
                if (string.IsNullOrEmpty(human[i].boneName) || string.IsNullOrEmpty(human[i].humanName)) continue;
                if (byHumanName.TryGetValue(human[i].humanName, out var bodyBone) &&
                    !boneNameToHuman.ContainsKey(human[i].boneName))
                {
                    boneNameToHuman[human[i].boneName] = bodyBone;
                }
            }
            if (boneNameToHuman.Count == 0) return null;

            var result = new Dictionary<HumanBodyBones, Transform>(boneNameToHuman.Count);
            var transforms = clone.GetComponentsInChildren<Transform>(true);
            for (var i = 0; i < transforms.Length; i++)
            {
                var t = transforms[i];
                if (boneNameToHuman.TryGetValue(t.name, out var bodyBone) && !result.ContainsKey(bodyBone))
                    result[bodyBone] = t;
            }
            return result;
        }

        static Bounds ComputeVisibleBounds(GameObject clone)
        {
            var renderers = clone.GetComponentsInChildren<Renderer>(false);
            var hasBounds = false;
            var bounds = new Bounds(clone.transform.position + Vector3.up * 0.8f, new Vector3(0.6f, 1.6f, 0.6f));
            for (var i = 0; i < renderers.Length; i++)
            {
                var r = renderers[i];
                if (r == null || !r.enabled) continue;
                if (!(r is SkinnedMeshRenderer) && !(r is MeshRenderer)) continue;
                var b = r.bounds;
                if (b.size.sqrMagnitude <= 1e-8f) continue;
                if (!hasBounds)
                {
                    bounds = b;
                    hasBounds = true;
                }
                else
                {
                    bounds.Encapsulate(b);
                }
            }
            return bounds;
        }

        static void ConfigurePreviewScene(PreviewRenderUtility preview, Framing framing)
        {
            var cam = preview.camera;
            cam.cameraType = CameraType.Preview;
            cam.clearFlags = CameraClearFlags.SolidColor;
            cam.backgroundColor = BackgroundColor;
            cam.orthographic = false;
            cam.fieldOfView = VerticalFovDegrees;
            cam.nearClipPlane = framing.NearClip;
            cam.farClipPlane = framing.FarClip;
            cam.cullingMask = ~0;
            cam.allowHDR = false;
            cam.allowMSAA = false;
            cam.transform.SetPositionAndRotation(framing.CameraPosition, framing.CameraRotation);

            var up = Vector3.up;
            var isLinear = QualitySettings.activeColorSpace == ColorSpace.Linear;
            var lights = preview.lights;
            if (lights != null && lights.Length > 0 && lights[0] != null)
            {
                // 斜め前上からの主ライト
                var keyFrom = (Quaternion.AngleAxis(-25f, up) * framing.Forward * Mathf.Cos(28f * Mathf.Deg2Rad) +
                    up * Mathf.Sin(28f * Mathf.Deg2Rad)).normalized;
                lights[0].type = LightType.Directional;
                lights[0].transform.rotation = Quaternion.LookRotation(-keyFrom, up);
                lights[0].color = KeyLightColor;
                lights[0].intensity = isLinear ? 1.05f : 0.90f;
                lights[0].shadows = LightShadows.None;
                lights[0].cullingMask = ~0;
                lights[0].enabled = true;
            }
            if (lights != null && lights.Length > 1 && lights[1] != null)
            {
                // 反対側の控えめな補助ライト
                var fillFrom = (Quaternion.AngleAxis(40f, up) * framing.Forward * Mathf.Cos(10f * Mathf.Deg2Rad) +
                    up * Mathf.Sin(10f * Mathf.Deg2Rad)).normalized;
                lights[1].type = LightType.Directional;
                lights[1].transform.rotation = Quaternion.LookRotation(-fillFrom, up);
                lights[1].color = FillLightColor;
                lights[1].intensity = isLinear ? 0.35f : 0.25f;
                lights[1].shadows = LightShadows.None;
                lights[1].cullingMask = ~0;
                lights[1].enabled = true;
            }
        }

        static byte[] RenderPortraitPng(PreviewRenderUtility preview, Framing framing, int width, int height)
        {
            var cam = preview.camera;
            var desc = new RenderTextureDescriptor(width, height, RenderTextureFormat.ARGB32, 24)
            {
                sRGB = QualitySettings.activeColorSpace == ColorSpace.Linear,
                msaaSamples = 1,
                useMipMap = false,
                autoGenerateMips = false,
            };

            RenderTexture rt = null;
            Texture2D tex = null;
            Texture2D staticPreviewDummy = null;
            var prevActive = RenderTexture.active;
            var previewBegan = false;
            try
            {
                // BeginStaticPreview / EndStaticPreview により、アクティブシーンの Fog や Ambient を
                // dirty にせず安全にプレビュー用設定へ切り替える。
                preview.BeginStaticPreview(new Rect(0, 0, 16, 16));
                previewBegan = true;

                var prevTarget = cam.targetTexture;
                var prevAspect = cam.aspect;
                var prevRect = cam.rect;
                try
                {
                    rt = RenderTexture.GetTemporary(desc);
                    ConfigurePreviewScene(preview, framing);
                    cam.targetTexture = rt;
                    cam.rect = new Rect(0f, 0f, 1f, 1f);
                    cam.aspect = (float)width / height;
                    cam.Render();

                    RenderTexture.active = rt;
                    tex = new Texture2D(width, height, TextureFormat.RGB24, false, false);
                    tex.ReadPixels(new Rect(0, 0, width, height), 0, 0, false);
                    tex.Apply(false, false);
                    return tex.EncodeToPNG();
                }
                finally
                {
                    cam.targetTexture = prevTarget;
                    cam.aspect = prevAspect;
                    cam.rect = prevRect;
                    RenderTexture.active = prevActive;
                }
            }
            finally
            {
                if (previewBegan)
                {
                    try { staticPreviewDummy = preview.EndStaticPreview(); } catch (Exception) { }
                    if (staticPreviewDummy != null) Object.DestroyImmediate(staticPreviewDummy);
                }
                RenderTexture.active = prevActive;
                if (tex != null) Object.DestroyImmediate(tex);
                if (rt != null) RenderTexture.ReleaseTemporary(rt);
            }
        }
    }
}
