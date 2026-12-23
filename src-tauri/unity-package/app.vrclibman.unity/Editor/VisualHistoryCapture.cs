// 隔離した PreviewRenderUtility 上で Humanoid アバターの定点撮影（全身 + 顔アップ）を行う。
// - 初回撮影時に Humanoid ボーン基準の固定 CameraFramingAnchor とベースライン画角余白を算出し、
//   2 回目以降は再利用することで帽子・羽・大型アクセサリー追加時でもアバター本体が縮小されない。
// - 描画対象レンダラーの投影範囲が full_body 画角 [0.01, 0.99] を超え、かつ初回ベースライン余白
//   （+ 許容誤差 0.02）を上回った場合のみ構図を変更せず overflowDetected = true として記録する。
// - Linear 色空間の lilToon 向けに、既定背景はニュートラルスレートグレー（#454F5E / RGB24）を使用する。
// - post_build 時は NDMF の OverrideTemporaryDirectoryScope(null) 内で隔離クローンを holder 配下に
//   保ったまま評価し、生成アセットの書き込みやプレビューシーン脱離によるブランク描画を防ぐ。
// - ReadPixels 後に輝度標準偏差を検査し、stdDevLuma <= 2.0f のブランク描画は "blank_render" として破棄する。
// - ユーザーのシーン・オブジェクト・RenderSettings・アセットを一切変更・dirty 化しない。
// - VRChat SDK / NDMF / Modular Avatar / lilToon へのコンパイル依存を一切持たない（リフレクションのみ）。
using System;
using System.Collections.Generic;
using System.Reflection;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace VRCLibMan.Editor
{
    [Serializable]
    public sealed class CameraFramingAnchor
    {
        public int specVersion = VisualHistoryCapture.CurrentSpecVersion;
        public int framingRevision = 1;
        public float footY;
        public float hipsY;
        public float headY;
        public Vector3 eyePos;
        public Vector3 forward = Vector3.forward;
        public float unitHeight;
        public Vector3 fullBodyTarget;
        public float fullBodyDistance;
        public float fullBodyFov = VisualHistoryCapture.DefaultFullBodyFov;
        public Vector3 faceTarget;
        public float faceDistance;
        public float faceFov = VisualHistoryCapture.DefaultFaceFov;
        public bool hasBaselineBounds;
        public float baselineMinX;
        public float baselineMaxX;
        public float baselineMinY;
        public float baselineMaxY;

        public bool HasValidBaselineBounds()
        {
            return IsFinite(baselineMinX) && IsFinite(baselineMaxX) &&
                IsFinite(baselineMinY) && IsFinite(baselineMaxY) &&
                (hasBaselineBounds || (baselineMaxX > baselineMinX && baselineMaxY > baselineMinY));
        }

        public bool IsValid()
        {
            return specVersion > 0 &&
                framingRevision > 0 &&
                IsFinite(unitHeight) && unitHeight > 1e-3f &&
                IsFinite(fullBodyDistance) && fullBodyDistance > 1e-3f &&
                IsFinite(fullBodyFov) && fullBodyFov > 1f && fullBodyFov < 120f &&
                IsFinite(faceDistance) && faceDistance > 1e-3f &&
                IsFinite(faceFov) && faceFov > 1f && faceFov < 120f &&
                IsFinite(forward) && forward.sqrMagnitude > 1e-4f &&
                IsFinite(eyePos) && IsFinite(fullBodyTarget) && IsFinite(faceTarget) &&
                IsFinite(baselineMinX) && IsFinite(baselineMaxX) &&
                IsFinite(baselineMinY) && IsFinite(baselineMaxY);
        }

        public CameraFramingAnchor Clone()
        {
            return new CameraFramingAnchor
            {
                specVersion = specVersion,
                framingRevision = framingRevision,
                footY = footY,
                hipsY = hipsY,
                headY = headY,
                eyePos = eyePos,
                forward = forward,
                unitHeight = unitHeight,
                fullBodyTarget = fullBodyTarget,
                fullBodyDistance = fullBodyDistance,
                fullBodyFov = fullBodyFov,
                faceTarget = faceTarget,
                faceDistance = faceDistance,
                faceFov = faceFov,
                hasBaselineBounds = hasBaselineBounds,
                baselineMinX = baselineMinX,
                baselineMaxX = baselineMaxX,
                baselineMinY = baselineMinY,
                baselineMaxY = baselineMaxY,
            };
        }

        static bool IsFinite(float v)
        {
            return !float.IsNaN(v) && !float.IsInfinity(v);
        }

        static bool IsFinite(Vector3 v)
        {
            return IsFinite(v.x) && IsFinite(v.y) && IsFinite(v.z);
        }
    }

    public sealed class VisualCaptureOptions
    {
        public string avatarId = "";
        public CameraFramingAnchor existingAnchor;
        public bool resetFraming;
        public string requestedEvalMode = VisualHistoryCapture.EvalModeSavedAssets;
        public string backgroundPreset = VisualHistoryCapture.BackgroundNeutralGray;
        public int fullBodyWidth = VisualHistoryCapture.FullBodyPrimaryWidth;
        public int fullBodyHeight = VisualHistoryCapture.FullBodyPrimaryHeight;
        public int faceWidth = VisualHistoryCapture.FacePrimaryWidth;
        public int faceHeight = VisualHistoryCapture.FacePrimaryHeight;
    }

    public sealed class VisualCaptureResult
    {
        public byte[] fullBodyPng;
        public byte[] faceCloseupPng;
        public CameraFramingAnchor anchor;
        public AvatarMaterialSnapshot materialSnapshot;
        public bool overflowDetected;
        public string evalMode = VisualHistoryCapture.EvalModeUnknown;
        public int captureDurationMs;
        public string unityVersion = "";
        public string colorSpace = "";
        public string renderPipeline = "";
        public Dictionary<string, string> pluginVersions = new Dictionary<string, string>(StringComparer.Ordinal);
        public string backgroundPreset = VisualHistoryCapture.BackgroundNeutralGray;
        public string lightingPreset = VisualHistoryCapture.LightingPresetStudio2Point;
        public string posePreset = VisualHistoryCapture.PosePresetSceneSaved;
        public string error = "";

        public bool Succeeded =>
            string.IsNullOrEmpty(error) &&
            fullBodyPng != null && fullBodyPng.Length > 0 &&
            faceCloseupPng != null && faceCloseupPng.Length > 0 &&
            anchor != null && anchor.IsValid();
    }

    public static class VisualHistoryCapture
    {
        public const int CurrentSpecVersion = 1;

        public const int FullBodyPrimaryWidth = 768;
        public const int FullBodyPrimaryHeight = 1152;
        public const int FullBodyFallbackWidth = 512;
        public const int FullBodyFallbackHeight = 768;

        public const int FacePrimaryWidth = 1024;
        public const int FacePrimaryHeight = 1024;
        public const int FaceFallbackWidth = 640;
        public const int FaceFallbackHeight = 640;

        public const int SoftMaxPngBytes = 2 * 1024 * 1024;
        public const int HardMaxPngBytes = 4 * 1024 * 1024;

        public const float DefaultFullBodyFov = 18f;
        public const float DefaultFaceFov = 16f;

        public const string EvalModeSavedAssets = "saved_assets";
        public const string EvalModePostBuild = "post_build";
        public const string EvalModeUnknown = "unknown";

        public const string BackgroundNeutralGray = "neutral_gray";
        public const string BackgroundTransparent = "transparent";
        public const string LightingPresetStudio2Point = "studio_2point_v1";
        public const string PosePresetSceneSaved = "scene_saved";
        public const string ErrorBlankRender = "blank_render";

        const float OverflowViewportMin = 0.01f;
        const float OverflowViewportMax = 0.99f;
        const float BaselineOverflowEpsilon = 0.02f;
        const float BlankRenderMinLumaStdDev = 2.0f;
        const string NdmfAvatarProcessorTypeName = "nadena.dev.ndmf.AvatarProcessor";
        const string NdmfOverrideTempDirScopeTypeName = "nadena.dev.ndmf.OverrideTemporaryDirectoryScope";

        // ニュートラルスレートグレー（#454F5E）+ RGB24:
        // Unity Linear 色空間の lilToon（透過・リム・加算パス）でアルファ破損を防ぎつつ安定した PNG を得る既定色。
        static readonly Color NeutralGrayBackground = new Color(0.27f, 0.31f, 0.37f, 1f);
        static readonly Color TransparentBackground = new Color(0f, 0f, 0f, 0f);
        static readonly Color AmbientColorLinear = new Color(0.13f, 0.14f, 0.16f, 1f);
        static readonly Color AmbientColorGamma = new Color(0.24f, 0.26f, 0.30f, 1f);
        static readonly Color KeyLightColor = new Color(1.0f, 0.99f, 0.97f, 1f);
        static readonly Color FillLightColor = new Color(0.86f, 0.90f, 1.0f, 1f);

        static bool ndmfLookupCompleted;
        static MethodInfo cachedNdmfProcessAvatar;
        static ConstructorInfo cachedNdmfTempDirScopeCtor;
        static bool cachedNdmfTempDirScopeTakesString;

        struct ViewShot
        {
            public Vector3 CameraPosition;
            public Quaternion CameraRotation;
            public float FieldOfView;
            public float NearClip;
            public float FarClip;
            public Vector3 Forward;
        }

        public static bool HasGraphicsDevice()
        {
            return SystemInfo.graphicsDeviceType != GraphicsDeviceType.Null;
        }

        public static bool IsHumanoidAvatar(GameObject candidate)
        {
            return AvatarPortraitCapture.IsHumanoidAvatar(candidate);
        }

        public static string DetectRenderPipeline()
        {
            var pipeline = GraphicsSettings.currentRenderPipeline;
            if (pipeline == null)
                pipeline = QualitySettings.renderPipeline;
            if (pipeline == null)
                return "BuiltIn";

            var typeName = pipeline.GetType().FullName ?? pipeline.GetType().Name;
            if (typeName.IndexOf("UniversalRenderPipeline", StringComparison.OrdinalIgnoreCase) >= 0)
                return "URP";
            if (typeName.IndexOf("HDRenderPipeline", StringComparison.OrdinalIgnoreCase) >= 0)
                return "HDRP";
            return pipeline.GetType().Name;
        }

        /// Humanoid ボーン（欠損時は humanDescription / 初回バウンズ）から固定基準構図を算出する。
        public static CameraFramingAnchor ComputeAnchor(
            Vector3? leftFoot,
            Vector3? rightFoot,
            Vector3? leftToes,
            Vector3? rightToes,
            Vector3? hips,
            Vector3? head,
            Vector3? leftEye,
            Vector3? rightEye,
            Vector3? leftUpperArm,
            Vector3? rightUpperArm,
            Vector3 fallbackForward,
            Bounds fallbackBounds,
            int framingRevision = 1)
        {
            var up = Vector3.up;

            // 両目中点（片目のみは Head 優先、なければ片目、なければバウンズから推定）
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

            var hipsY = hips.HasValue ? hips.Value.y : fallbackBounds.center.y;
            var headY = head.HasValue ? head.Value.y : Mathf.Max(eyePos.y, fallbackBounds.max.y - fallbackBounds.size.y * 0.12f);

            // 頭腰間距離（顔アップと頭頂・足底オフセットの安定した基準単位）
            float headToHips = 0f;
            if (head.HasValue && hips.HasValue)
                headToHips = Vector3.Distance(head.Value, hips.Value);
            if (headToHips < 0.05f || float.IsNaN(headToHips) || float.IsInfinity(headToHips))
            {
                var h = fallbackBounds.size.y;
                headToHips = h > 0.05f ? Mathf.Clamp(h * 0.38f, 0.10f, 10f) : 0.55f;
            }

            // 足元基準 Y（LeftFoot / RightFoot / Toes の最低点。ボーン欠損時はバウンズ下端）
            float footY;
            var hasFoot = false;
            var minFoot = float.MaxValue;
            if (leftFoot.HasValue) { minFoot = Mathf.Min(minFoot, leftFoot.Value.y); hasFoot = true; }
            if (rightFoot.HasValue) { minFoot = Mathf.Min(minFoot, rightFoot.Value.y); hasFoot = true; }
            if (leftToes.HasValue) { minFoot = Mathf.Min(minFoot, leftToes.Value.y); hasFoot = true; }
            if (rightToes.HasValue) { minFoot = Mathf.Min(minFoot, rightToes.Value.y); hasFoot = true; }

            float soleY;
            if (hasFoot)
            {
                footY = minFoot;
                // 足首/つま先ボーンから靴底までの控えめな余白
                soleY = footY - headToHips * 0.12f;
            }
            else
            {
                footY = fallbackBounds.min.y;
                soleY = footY;
            }

            // 頭頂の推定（ケモミミ等が切れないよう Head 上方に十分な余裕を取り、帽子等には引っ張られないようボーンのみで推定）
            var headTopY = Mathf.Max(eyePos.y + headToHips * 0.50f, headY + headToHips * 0.65f);
            var unitHeight = headTopY - soleY;
            if (unitHeight < 0.20f || float.IsNaN(unitHeight) || float.IsInfinity(unitHeight))
                unitHeight = Mathf.Max(fallbackBounds.size.y, 1.40f);

            // 両肩（上腕左右）から正面ベクトルを算出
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

            // 正面全身ターゲット・距離（縦 FOV 18°、T ポーズ指先・ケモミミ・足元余白含め unitHeight * 1.32）
            var bodyCenterX = hips.HasValue ? hips.Value.x : eyePos.x;
            var bodyCenterZ = hips.HasValue ? hips.Value.z : eyePos.z;
            var fullBodyTarget = new Vector3(bodyCenterX, (soleY + headTopY) * 0.5f, bodyCenterZ);
            var fullBodyVisibleHeight = unitHeight * 1.32f;
            var fullBodyDistance = fullBodyVisibleHeight / (2f * Mathf.Tan(DefaultFullBodyFov * 0.5f * Mathf.Deg2Rad));

            // 顔アップターゲット・距離（両目中点基準、縦 FOV 16°、頭頂・前髪・横髪・目・口・顎にゆとりを持って収容）
            var faceTarget = eyePos + up * (headToHips * 0.02f);
            var faceVisibleHeight = Mathf.Max(headToHips * 0.92f, unitHeight * 0.31f);
            var faceDistance = faceVisibleHeight / (2f * Mathf.Tan(DefaultFaceFov * 0.5f * Mathf.Deg2Rad));

            return new CameraFramingAnchor
            {
                specVersion = CurrentSpecVersion,
                framingRevision = Math.Max(1, framingRevision),
                footY = footY,
                hipsY = hipsY,
                headY = headY,
                eyePos = eyePos,
                forward = forward,
                unitHeight = unitHeight,
                fullBodyTarget = fullBodyTarget,
                fullBodyDistance = fullBodyDistance,
                fullBodyFov = DefaultFullBodyFov,
                faceTarget = faceTarget,
                faceDistance = faceDistance,
                faceFov = DefaultFaceFov,
            };
        }

        /// アバター 1 体を隔離プレビュー環境で撮影し、全身・顔アップ PNG と基準構図・メタデータを返す。
        public static VisualCaptureResult Capture(GameObject original, VisualCaptureOptions options = null)
        {
            var sw = Stopwatch.StartNew();
            options = options ?? new VisualCaptureOptions();

            var backgroundPreset = NormalizeBackgroundPreset(options.backgroundPreset);
            var result = new VisualCaptureResult
            {
                unityVersion = Application.unityVersion ?? "",
                colorSpace = QualitySettings.activeColorSpace.ToString(),
                renderPipeline = DetectRenderPipeline(),
                pluginVersions = VisualHistorySnapshot.GetInstalledPluginVersions(),
                backgroundPreset = backgroundPreset,
                lightingPreset = LightingPresetStudio2Point,
                posePreset = PosePresetSceneSaved,
                evalMode = EvalModeUnknown,
            };

            if (!HasGraphicsDevice())
            {
                result.error = "グラフィックスデバイスが利用できないため撮影をスキップしました。";
                result.captureDurationMs = ElapsedMs(sw);
                return result;
            }

            if (!original || !IsHumanoidAvatar(original))
            {
                result.error = "有効な Humanoid アバターが見つかりませんでした。";
                result.captureDurationMs = ElapsedMs(sw);
                return result;
            }

            var fullW = options.fullBodyWidth > 0 ? options.fullBodyWidth : FullBodyPrimaryWidth;
            var fullH = options.fullBodyHeight > 0 ? options.fullBodyHeight : FullBodyPrimaryHeight;
            var faceW = options.faceWidth > 0 ? options.faceWidth : FacePrimaryWidth;
            var faceH = options.faceHeight > 0 ? options.faceHeight : FacePrimaryHeight;

            var cleanScenes = SnapshotCleanLoadedScenes();
            var ownedGameObjectIds = new HashSet<int>();
            var ownedClones = new List<GameObject>();
            var externallyModifiedScenes = new HashSet<int>();
            List<Object> postBuildTempAssets = null;
            PreviewRenderUtility preview = null;
            GameObject holder = null;

            ObjectChangeEvents.ObjectChangeEventsHandler onObjectChanges = (ref ObjectChangeEventStream stream) =>
            {
                RecordExternalSceneObjectChanges(
                    ref stream,
                    holder,
                    ownedGameObjectIds,
                    ownedClones,
                    externallyModifiedScenes);
            };
            ObjectChangeEvents.changesPublished += onObjectChanges;
            try
            {
                preview = new PreviewRenderUtility();
                preview.ambientColor = QualitySettings.activeColorSpace == ColorSpace.Linear
                    ? AmbientColorLinear
                    : AmbientColorGamma;

                // 非アクティブな親を先に PreviewRenderUtility へ登録してから複製することで
                // [ExecuteAlways] 等の Awake / OnEnable が一度も実行されないことを保証する。
                holder = new GameObject("VRCLibMan_VisualHistoryHolder");
                holder.hideFlags = HideFlags.HideAndDontSave;
                holder.SetActive(false);
                RegisterOwnedHierarchy(holder, ownedGameObjectIds, null);
                preview.AddSingleGO(holder);

                var clone = InstantiateIsolatedClone(original, holder.transform);
                RegisterOwnedHierarchy(clone, ownedGameObjectIds, ownedClones);

                HashSet<int> prePostBuildAssetIds = null;
                if (string.Equals(options.requestedEvalMode, EvalModePostBuild, StringComparison.OrdinalIgnoreCase))
                    prePostBuildAssetIds = SnapshotNonPersistentAssetIds();

                string evalMode;
                clone = ApplyRequestedEvalMode(original, holder.transform, clone, options.requestedEvalMode, out evalMode);
                if (clone != null)
                    RegisterOwnedHierarchy(clone, ownedGameObjectIds, ownedClones);
                if (prePostBuildAssetIds != null)
                    postBuildTempAssets = CollectNewNonPersistentAssets(prePostBuildAssetIds);
                result.evalMode = evalMode;

                if (clone == null)
                {
                    result.error = "隔離クローンの準備に失敗しました。";
                    return result;
                }

                // 撮影時間（captureDurationMs）にマテリアルスナップショット抽出も含め、
                // post_build 時は SanitizeClone / StripMonoBehaviours より前のビルド済みクローンから抽出する。
                var snapshotTarget = string.Equals(evalMode, EvalModePostBuild, StringComparison.Ordinal)
                    ? clone
                    : original;
                result.materialSnapshot = VisualHistorySnapshot.Capture(snapshotTarget, options.avatarId);
                if (result.materialSnapshot != null)
                    result.materialSnapshot.avatarName = original.name ?? "";

                SanitizeClone(clone);

                // ルートのみ有効化し、子の activeSelf（非表示トグル状態）はそのまま維持する。
                clone.SetActive(true);
                holder.SetActive(true);

                CameraFramingAnchor anchor;
                var hasValidExisting = options.existingAnchor != null && options.existingAnchor.IsValid();
                var isCreatingAnchor = !hasValidExisting || options.resetFraming;
                if (!isCreatingAnchor)
                {
                    // 初回固定基準構図をそのまま再利用する（帽子・羽追加で縮小させない）。
                    anchor = options.existingAnchor.Clone();
                }
                else
                {
                    var nextRevision = options.resetFraming && options.existingAnchor != null && options.existingAnchor.framingRevision > 0
                        ? options.existingAnchor.framingRevision + 1
                        : 1;
                    anchor = ComputeCloneAnchor(clone, nextRevision);
                }
                result.anchor = anchor;

                var fullBodyShot = BuildShot(anchor.fullBodyTarget, anchor.forward, anchor.fullBodyDistance, anchor.fullBodyFov);
                var faceShot = BuildShot(anchor.faceTarget, anchor.forward, anchor.faceDistance, anchor.faceFov);
                var isTransparent = string.Equals(backgroundPreset, BackgroundTransparent, StringComparison.Ordinal);

                var overflowDetected = false;
                var fullBlankRender = false;
                var fullPng = RenderShotWithFallback(
                    preview,
                    clone,
                    fullBodyShot,
                    fullW,
                    fullH,
                    FullBodyFallbackWidth,
                    FullBodyFallbackHeight,
                    isTransparent,
                    anchor,
                    recordBaseline: isCreatingAnchor,
                    checkOverflow: !isCreatingAnchor,
                    out overflowDetected,
                    out fullBlankRender);

                result.overflowDetected = overflowDetected;

                if (fullBlankRender)
                {
                    result.error = ErrorBlankRender;
                    return result;
                }

                if (fullPng == null || fullPng.Length == 0 || fullPng.Length > HardMaxPngBytes)
                {
                    result.error = "全身画像の生成に失敗したか、サイズ上限を超えました。";
                    return result;
                }

                bool _;
                var faceBlankRender = false;
                var facePng = RenderShotWithFallback(
                    preview,
                    clone,
                    faceShot,
                    faceW,
                    faceH,
                    FaceFallbackWidth,
                    FaceFallbackHeight,
                    isTransparent,
                    anchor,
                    recordBaseline: false,
                    checkOverflow: false,
                    out _,
                    out faceBlankRender);

                if (faceBlankRender)
                {
                    result.error = ErrorBlankRender;
                    return result;
                }

                if (facePng == null || facePng.Length == 0 || facePng.Length > HardMaxPngBytes)
                {
                    result.error = "顔アップ画像の生成に失敗したか、サイズ上限を超えました。";
                    return result;
                }

                result.fullBodyPng = fullPng;
                result.faceCloseupPng = facePng;
                return result;
            }
            catch (Exception ex)
            {
                result.error = "隔離撮影中にエラーが発生しました: " + ex.GetType().Name;
                return result;
            }
            finally
            {
                ObjectChangeEvents.changesPublished -= onObjectChanges;
                if (holder != null)
                {
                    try { Object.DestroyImmediate(holder); } catch (Exception) { }
                }
                for (var i = 0; i < ownedClones.Count; i++)
                {
                    var leakedClone = ownedClones[i];
                    if (leakedClone != null)
                    {
                        try { Object.DestroyImmediate(leakedClone); } catch (Exception) { }
                    }
                }
                if (preview != null)
                {
                    try { preview.Cleanup(); } catch (Exception) { }
                }
                DestroyTemporaryAssets(postBuildTempAssets);
                // ClosePreviewScene (preview.Cleanup) 自体が post_build 後に元シーンを
                // 再 dirty 化する場合があるため、必ず Cleanup の後で構造一致と外部変更なしを厳格検証した上で復元する。
                RestoreCleanLoadedScenes(cleanScenes, externallyModifiedScenes, holder, ownedGameObjectIds, ownedClones);
                result.captureDurationMs = ElapsedMs(sw);
            }
        }

        static int ElapsedMs(Stopwatch sw)
        {
            sw.Stop();
            var ms = sw.ElapsedMilliseconds;
            if (ms < 0) return 0;
            return ms > int.MaxValue ? int.MaxValue : (int)ms;
        }

        static string NormalizeBackgroundPreset(string preset)
        {
            if (string.Equals(preset, BackgroundTransparent, StringComparison.OrdinalIgnoreCase))
                return BackgroundTransparent;
            return BackgroundNeutralGray;
        }

        static GameObject InstantiateIsolatedClone(GameObject original, Transform holderTransform)
        {
            var clone = Object.Instantiate(original, holderTransform, false);
            clone.name = original.name;
            clone.hideFlags = HideFlags.HideAndDontSave;
            clone.transform.localPosition = Vector3.zero;
            clone.transform.localRotation = original.transform.rotation;
            clone.transform.localScale = original.transform.lossyScale;
            return clone;
        }

        static GameObject ApplyRequestedEvalMode(
            GameObject original,
            Transform holderTransform,
            GameObject clone,
            string requestedEvalMode,
            out string actualEvalMode)
        {
            if (string.IsNullOrEmpty(requestedEvalMode) ||
                string.Equals(requestedEvalMode, EvalModeSavedAssets, StringComparison.OrdinalIgnoreCase))
            {
                actualEvalMode = EvalModeSavedAssets;
                return clone;
            }

            if (!string.Equals(requestedEvalMode, EvalModePostBuild, StringComparison.OrdinalIgnoreCase))
            {
                actualEvalMode = EvalModeUnknown;
                return clone;
            }

            EnsureNdmfReflectionLookup();
            var processMethod = cachedNdmfProcessAvatar;
            var tempDirScopeCtor = cachedNdmfTempDirScopeCtor;
            // OverrideTemporaryDirectoryScope が取得できない環境では生成物漏洩を防ぐため saved_assets へフォールバックする。
            if (processMethod == null || tempDirScopeCtor == null)
            {
                actualEvalMode = EvalModeSavedAssets;
                return clone;
            }

            try
            {
                // NDMF が Packages/nadena.dev.ndmf/__Generated や Assets/ZZZ_GeneratedAssets を書き出さないよう
                // OverrideTemporaryDirectoryScope(null) の内側で実行する。
                // また PreviewRenderUtility の隔離シーンから外れてブランク描画にならないよう、
                // ProcessAvatar 前後で clone を holder 配下から絶対に切り離さない（SetParent(null) 禁止）。
                var scopeArgs = cachedNdmfTempDirScopeTakesString ? new object[] { null } : Array.Empty<object>();
                using (var tempDirScope = tempDirScopeCtor.Invoke(scopeArgs) as IDisposable)
                {
                    if (tempDirScope == null)
                    {
                        actualEvalMode = EvalModeSavedAssets;
                        return clone;
                    }
                    // NDMF はプラグイン例外をログに記録して正常復帰する場合がある。
                    // 一部だけ適用されたクローンを post_build として記録しない。
                    bool evaluationFailed = false;
                    void CheckEvaluation(string message, string stackTrace, LogType type)
                    {
                        if (type == LogType.Error || type == LogType.Exception || type == LogType.Assert)
                            evaluationFailed = true;
                    }

                    Application.logMessageReceived += CheckEvaluation;
                    try
                    {
                        processMethod.Invoke(null, new object[] { clone });
                    }
                    finally
                    {
                        Application.logMessageReceived -= CheckEvaluation;
                    }
                    if (evaluationFailed)
                        throw new InvalidOperationException("NDMF reported errors during preview evaluation.");
                }

                if (clone == null)
                    throw new InvalidOperationException("NDMF ProcessAvatar returned null clone.");

                if (clone.transform.parent != holderTransform)
                    clone.transform.SetParent(holderTransform, false);
                if (clone.transform.parent != holderTransform)
                    throw new InvalidOperationException("NDMF ProcessAvatar detached clone from preview holder.");

                MarkHierarchyHideAndDontSave(holderTransform);
                actualEvalMode = EvalModePostBuild;
                return clone;
            }
            catch (Exception)
            {
                // post_build に失敗した場合は隔離ホルダー配下を破棄して無加工クローンへフォールバックする。
                ClearHolderChildren(holderTransform);
                try
                {
                    var fallbackClone = InstantiateIsolatedClone(original, holderTransform);
                    actualEvalMode = EvalModeSavedAssets;
                    return fallbackClone;
                }
                catch (Exception)
                {
                    actualEvalMode = EvalModeUnknown;
                    return null;
                }
            }
        }

        sealed class CleanSceneSnapshot
        {
            public Scene Scene;
            public HashSet<int> RootInstanceIds;
            public int TotalTransformCount;
        }

        static List<CleanSceneSnapshot> SnapshotCleanLoadedScenes()
        {
            var list = new List<CleanSceneSnapshot>();
            var count = SceneManager.sceneCount;
            for (var i = 0; i < count; i++)
            {
                var scene = SceneManager.GetSceneAt(i);
                if (!scene.IsValid() || !scene.isLoaded || scene.isDirty)
                    continue;
                var roots = scene.GetRootGameObjects();
                var rootIds = new HashSet<int>();
                var transformCount = 0;
                for (var r = 0; r < roots.Length; r++)
                {
                    var root = roots[r];
                    if (root == null) continue;
                    rootIds.Add(root.GetInstanceID());
                    transformCount += CountTransformsRecursive(root.transform);
                }
                list.Add(new CleanSceneSnapshot
                {
                    Scene = scene,
                    RootInstanceIds = rootIds,
                    TotalTransformCount = transformCount,
                });
            }
            return list;
        }

        static int CountTransformsRecursive(Transform root)
        {
            if (root == null) return 0;
            var total = 1;
            var childCount = root.childCount;
            for (var i = 0; i < childCount; i++)
                total += CountTransformsRecursive(root.GetChild(i));
            return total;
        }

        static void RegisterOwnedHierarchy(GameObject root, HashSet<int> ownedGameObjectIds, List<GameObject> ownedClones)
        {
            if (root == null) return;
            if (ownedClones != null && !ownedClones.Contains(root))
                ownedClones.Add(root);
            var transforms = root.GetComponentsInChildren<Transform>(true);
            for (var i = 0; i < transforms.Length; i++)
            {
                if (transforms[i] != null)
                    ownedGameObjectIds.Add(transforms[i].gameObject.GetInstanceID());
            }
        }

        static bool IsOwnedByCapture(
            GameObject go,
            GameObject holder,
            HashSet<int> ownedGameObjectIds,
            List<GameObject> ownedClones)
        {
            if (go == null) return false;
            if (holder != null && ReferenceEquals(go, holder)) return true;
            if (ownedGameObjectIds != null && ownedGameObjectIds.Contains(go.GetInstanceID())) return true;
            if (!string.IsNullOrEmpty(go.name) && go.name.StartsWith("VRCLibMan_", StringComparison.Ordinal)) return true;
            if ((go.hideFlags & HideFlags.DontSave) != 0 && ownedClones != null)
            {
                for (var i = 0; i < ownedClones.Count; i++)
                {
                    var clone = ownedClones[i];
                    if (clone == null) continue;
                    if (ReferenceEquals(go, clone) || go.transform.IsChildOf(clone.transform))
                        return true;
                }
            }
            return false;
        }

        static void RecordExternalSceneObjectChanges(
            ref ObjectChangeEventStream stream,
            GameObject holder,
            HashSet<int> ownedGameObjectIds,
            List<GameObject> ownedClones,
            HashSet<int> externallyModifiedScenes)
        {
            var len = stream.length;
            for (var i = 0; i < len; i++)
            {
                switch (stream.GetEventType(i))
                {
                    case ObjectChangeKind.CreateGameObjectHierarchy:
                    {
                        stream.GetCreateGameObjectHierarchyEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.scene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.ChangeGameObjectStructureHierarchy:
                    {
                        stream.GetChangeGameObjectStructureHierarchyEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.scene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.ChangeGameObjectStructure:
                    {
                        stream.GetChangeGameObjectStructureEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.scene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.ChangeGameObjectParent:
                    {
                        stream.GetChangeGameObjectParentEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.newScene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        RecordIfExternalSceneObjectChange(data.previousScene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.ChangeGameObjectOrComponentProperties:
                    {
                        stream.GetChangeGameObjectOrComponentPropertiesEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.scene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.DestroyGameObjectHierarchy:
                    {
                        stream.GetDestroyGameObjectHierarchyEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.scene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.ChangeChildrenOrder:
                    {
                        stream.GetChangeChildrenOrderEvent(i, out var data);
                        RecordIfExternalSceneObjectChange(data.scene, data.instanceId, holder, ownedGameObjectIds, ownedClones, externallyModifiedScenes);
                        break;
                    }
                    case ObjectChangeKind.UpdatePrefabInstances:
                    {
                        stream.GetUpdatePrefabInstancesEvent(i, out var data);
                        if (data.scene.IsValid() && !EditorSceneManager.IsPreviewScene(data.scene))
                            externallyModifiedScenes.Add(data.scene.handle);
                        break;
                    }
                }
            }
        }

        static void RecordIfExternalSceneObjectChange(
            Scene scene,
            int instanceId,
            GameObject holder,
            HashSet<int> ownedGameObjectIds,
            List<GameObject> ownedClones,
            HashSet<int> externallyModifiedScenes)
        {
            if (!scene.IsValid() || EditorSceneManager.IsPreviewScene(scene))
                return;
            if (ownedGameObjectIds != null && ownedGameObjectIds.Contains(instanceId))
                return;

            var obj = EditorUtility.InstanceIDToObject(instanceId);
            if (obj is GameObject go && IsOwnedByCapture(go, holder, ownedGameObjectIds, ownedClones))
                return;
            if (obj is Component comp && comp != null && IsOwnedByCapture(comp.gameObject, holder, ownedGameObjectIds, ownedClones))
                return;

            externallyModifiedScenes.Add(scene.handle);
        }

        static HashSet<int> SnapshotNonPersistentAssetIds()
        {
            var ids = new HashSet<int>();
            AddNonPersistentAssetIds(Resources.FindObjectsOfTypeAll<Mesh>(), ids);
            AddNonPersistentAssetIds(Resources.FindObjectsOfTypeAll<Material>(), ids);
            AddNonPersistentAssetIds(Resources.FindObjectsOfTypeAll<Texture>(), ids);
            return ids;
        }

        static void AddNonPersistentAssetIds<T>(T[] objects, HashSet<int> ids) where T : Object
        {
            if (objects == null) return;
            for (var i = 0; i < objects.Length; i++)
            {
                var obj = objects[i];
                if (obj != null && !EditorUtility.IsPersistent(obj))
                    ids.Add(obj.GetInstanceID());
            }
        }

        static List<Object> CollectNewNonPersistentAssets(HashSet<int> baselineIds)
        {
            var created = new List<Object>();
            var seen = new HashSet<int>();
            CollectNewNonPersistentOfType(Resources.FindObjectsOfTypeAll<Mesh>(), baselineIds, seen, created);
            CollectNewNonPersistentOfType(Resources.FindObjectsOfTypeAll<Material>(), baselineIds, seen, created);
            CollectNewNonPersistentOfType(Resources.FindObjectsOfTypeAll<Texture>(), baselineIds, seen, created);
            return created;
        }

        static void CollectNewNonPersistentOfType<T>(
            T[] objects,
            HashSet<int> baselineIds,
            HashSet<int> seen,
            List<Object> created) where T : Object
        {
            if (objects == null) return;
            for (var i = 0; i < objects.Length; i++)
            {
                var obj = objects[i];
                if (obj == null || EditorUtility.IsPersistent(obj)) continue;
                var id = obj.GetInstanceID();
                if (baselineIds.Contains(id) || !seen.Add(id)) continue;
                if (!string.IsNullOrEmpty(AssetDatabase.GetAssetPath(obj))) continue;
                created.Add(obj);
            }
        }

        static void DestroyTemporaryAssets(List<Object> assets)
        {
            if (assets == null || assets.Count == 0)
                return;
            for (var i = 0; i < assets.Count; i++)
            {
                var obj = assets[i];
                if (obj == null) continue;
                try
                {
                    if (EditorUtility.IsPersistent(obj)) continue;
                    if (!string.IsNullOrEmpty(AssetDatabase.GetAssetPath(obj))) continue;
                    if (obj is RenderTexture rt)
                    {
                        if (ReferenceEquals(RenderTexture.active, rt)) continue;
                        if (rt.IsCreated()) rt.Release();
                    }
                    Object.DestroyImmediate(obj);
                }
                catch (Exception) { }
            }
        }

        static void RestoreCleanLoadedScenes(
            List<CleanSceneSnapshot> snapshots,
            HashSet<int> externallyModifiedScenes,
            GameObject holder,
            HashSet<int> ownedGameObjectIds,
            List<GameObject> ownedClones)
        {
            if (snapshots == null || snapshots.Count == 0)
                return;
            var clearDirty = typeof(EditorSceneManager).GetMethod(
                "ClearSceneDirtiness",
                BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic,
                null,
                new[] { typeof(Scene) },
                null);
            for (var i = 0; i < snapshots.Count; i++)
            {
                var snap = snapshots[i];
                if (!snap.Scene.IsValid() || !snap.Scene.isLoaded)
                    continue;
                try
                {
                    var currentRoots = snap.Scene.GetRootGameObjects();
                    for (var r = 0; r < currentRoots.Length; r++)
                    {
                        var root = currentRoots[r];
                        if (root == null || snap.RootInstanceIds.Contains(root.GetInstanceID()))
                            continue;
                        // 撮影処理が明示的に生成したオブジェクトのみ破棄し、ユーザーや外部ツールのオブジェクトは絶対に破棄しない。
                        if (IsOwnedByCapture(root, holder, ownedGameObjectIds, ownedClones))
                        {
                            try { Object.DestroyImmediate(root); } catch (Exception) { }
                        }
                    }

                    if (!snap.Scene.isDirty)
                        continue;

                    var finalRoots = snap.Scene.GetRootGameObjects();
                    var finalRootIds = new HashSet<int>();
                    var finalTransformCount = 0;
                    for (var r = 0; r < finalRoots.Length; r++)
                    {
                        var root = finalRoots[r];
                        if (root == null) continue;
                        finalRootIds.Add(root.GetInstanceID());
                        finalTransformCount += CountTransformsRecursive(root.transform);
                    }

                    var rootsIdentical = finalRootIds.Count == snap.RootInstanceIds.Count &&
                        finalRootIds.SetEquals(snap.RootInstanceIds);
                    var transformsIdentical = finalTransformCount == snap.TotalTransformCount;
                    var externallyModified = externallyModifiedScenes != null &&
                        externallyModifiedScenes.Contains(snap.Scene.handle);

                    if (rootsIdentical && transformsIdentical && !externallyModified)
                    {
                        if (clearDirty != null)
                            clearDirty.Invoke(null, new object[] { snap.Scene });
                    }
                    else
                    {
                        Debug.LogWarning(
                            Bridge.ProductName +
                            ": 撮影中にシーン '" + snap.Scene.path +
                            "' に変更が検出されたため、未保存状態（isDirty）を保護しました。");
                    }
                }
                catch (Exception) { }
            }
        }

        static void EnsureNdmfReflectionLookup()
        {
            if (ndmfLookupCompleted)
                return;

            ndmfLookupCompleted = true;
            try
            {
                var assemblies = AppDomain.CurrentDomain.GetAssemblies();
                for (var i = 0; i < assemblies.Length; i++)
                {
                    var asm = assemblies[i];
                    if (asm == null) continue;

                    if (cachedNdmfProcessAvatar == null)
                    {
                        Type processorType = null;
                        try { processorType = asm.GetType(NdmfAvatarProcessorTypeName, false); }
                        catch (Exception) { processorType = null; }

                        if (processorType != null)
                        {
                            cachedNdmfProcessAvatar = processorType.GetMethod(
                                "ProcessAvatar",
                                BindingFlags.Public | BindingFlags.Static,
                                null,
                                new[] { typeof(GameObject) },
                                null);
                        }
                    }

                    if (cachedNdmfTempDirScopeCtor == null)
                    {
                        Type scopeType = null;
                        try { scopeType = asm.GetType(NdmfOverrideTempDirScopeTypeName, false); }
                        catch (Exception) { scopeType = null; }

                        if (scopeType != null && typeof(IDisposable).IsAssignableFrom(scopeType))
                        {
                            const BindingFlags ctorFlags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;
                            var stringCtor = scopeType.GetConstructor(ctorFlags, null, new[] { typeof(string) }, null);
                            if (stringCtor != null)
                            {
                                cachedNdmfTempDirScopeCtor = stringCtor;
                                cachedNdmfTempDirScopeTakesString = true;
                            }
                            else
                            {
                                var emptyCtor = scopeType.GetConstructor(ctorFlags, null, Type.EmptyTypes, null);
                                if (emptyCtor != null)
                                {
                                    cachedNdmfTempDirScopeCtor = emptyCtor;
                                    cachedNdmfTempDirScopeTakesString = false;
                                }
                            }
                        }
                    }

                    if (cachedNdmfProcessAvatar != null && cachedNdmfTempDirScopeCtor != null)
                        break;
                }
            }
            catch (Exception)
            {
                cachedNdmfProcessAvatar = null;
                cachedNdmfTempDirScopeCtor = null;
                cachedNdmfTempDirScopeTakesString = false;
            }
        }

        static void MarkHierarchyHideAndDontSave(Transform root)
        {
            var transforms = root.GetComponentsInChildren<Transform>(true);
            for (var i = 0; i < transforms.Length; i++)
            {
                if (transforms[i] != null)
                    transforms[i].gameObject.hideFlags = HideFlags.HideAndDontSave;
            }
        }

        static void ClearHolderChildren(Transform holderTransform)
        {
            for (var i = holderTransform.childCount - 1; i >= 0; i--)
            {
                var child = holderTransform.GetChild(i);
                if (child != null)
                {
                    try { Object.DestroyImmediate(child.gameObject); } catch (Exception) { }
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
                    animator.runtimeAnimatorController = null;
                    animator.cullingMode = AnimatorCullingMode.AlwaysAnimate;
                    animator.enabled = ReferenceEquals(animator, rootAnimator);
                    continue;
                }

                if (c is SkinnedMeshRenderer smr)
                {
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

        static CameraFramingAnchor ComputeCloneAnchor(GameObject clone, int framingRevision)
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
            return ComputeAnchor(
                BonePos(HumanBodyBones.LeftFoot),
                BonePos(HumanBodyBones.RightFoot),
                BonePos(HumanBodyBones.LeftToes),
                BonePos(HumanBodyBones.RightToes),
                BonePos(HumanBodyBones.Hips),
                BonePos(HumanBodyBones.Head),
                BonePos(HumanBodyBones.LeftEye),
                BonePos(HumanBodyBones.RightEye),
                BonePos(HumanBodyBones.LeftUpperArm),
                BonePos(HumanBodyBones.RightUpperArm),
                clone.transform.forward,
                bounds,
                framingRevision);
        }

        static Dictionary<HumanBodyBones, Transform> BuildHumanBoneFallbackMap(GameObject clone, Avatar avatar)
        {
            if (avatar == null || !avatar.isValid || !avatar.isHuman) return null;
            var human = avatar.humanDescription.human;
            if (human == null || human.Length == 0) return null;

            var needed = new[]
            {
                HumanBodyBones.LeftFoot,
                HumanBodyBones.RightFoot,
                HumanBodyBones.LeftToes,
                HumanBodyBones.RightToes,
                HumanBodyBones.Hips,
                HumanBodyBones.Head,
                HumanBodyBones.LeftEye,
                HumanBodyBones.RightEye,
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

        static ViewShot BuildShot(Vector3 target, Vector3 forward, float distance, float fov)
        {
            var dir = forward;
            dir.y = 0f;
            if (dir.sqrMagnitude < 1e-6f) dir = Vector3.forward;
            dir.Normalize();

            var camPos = target + dir * distance;
            var camRot = Quaternion.LookRotation((target - camPos).normalized, Vector3.up);
            var nearClip = Mathf.Clamp(distance * 0.05f, 0.01f, 0.5f);
            var farClip = Mathf.Max(100f, distance * 12f);

            return new ViewShot
            {
                CameraPosition = camPos,
                CameraRotation = camRot,
                FieldOfView = fov,
                NearClip = nearClip,
                FarClip = farClip,
                Forward = dir,
            };
        }

        static void ConfigurePreviewScene(PreviewRenderUtility preview, ViewShot shot, bool isTransparent, bool enableMsaa)
        {
            var cam = preview.camera;
            cam.cameraType = CameraType.Preview;
            cam.clearFlags = CameraClearFlags.SolidColor;
            cam.backgroundColor = isTransparent ? TransparentBackground : NeutralGrayBackground;
            cam.orthographic = false;
            cam.fieldOfView = shot.FieldOfView;
            cam.nearClipPlane = shot.NearClip;
            cam.farClipPlane = shot.FarClip;
            cam.cullingMask = ~0;
            cam.allowHDR = false;
            cam.allowMSAA = enableMsaa;
            cam.transform.SetPositionAndRotation(shot.CameraPosition, shot.CameraRotation);

            var up = Vector3.up;
            var isLinear = QualitySettings.activeColorSpace == ColorSpace.Linear;
            var lights = preview.lights;
            if (lights != null && lights.Length > 0 && lights[0] != null)
            {
                var keyFrom = (Quaternion.AngleAxis(-25f, up) * shot.Forward * Mathf.Cos(28f * Mathf.Deg2Rad) +
                    up * Mathf.Sin(28f * Mathf.Deg2Rad)).normalized;
                lights[0].type = LightType.Directional;
                lights[0].transform.rotation = Quaternion.LookRotation(-keyFrom, up);
                lights[0].color = KeyLightColor;
                lights[0].intensity = isLinear ? 0.68f : 0.78f;
                lights[0].shadows = LightShadows.None;
                lights[0].cullingMask = ~0;
                lights[0].enabled = true;
            }
            if (lights != null && lights.Length > 1 && lights[1] != null)
            {
                var fillFrom = (Quaternion.AngleAxis(40f, up) * shot.Forward * Mathf.Cos(10f * Mathf.Deg2Rad) +
                    up * Mathf.Sin(10f * Mathf.Deg2Rad)).normalized;
                lights[1].type = LightType.Directional;
                lights[1].transform.rotation = Quaternion.LookRotation(-fillFrom, up);
                lights[1].color = FillLightColor;
                lights[1].intensity = isLinear ? 0.16f : 0.20f;
                lights[1].shadows = LightShadows.None;
                lights[1].cullingMask = ~0;
                lights[1].enabled = true;
            }
        }

        static bool TryComputeViewportBounds(
            Camera cam,
            GameObject clone,
            out float minX,
            out float maxX,
            out float minY,
            out float maxY,
            out bool anyBehindCamera)
        {
            minX = float.MaxValue;
            maxX = float.MinValue;
            minY = float.MaxValue;
            maxY = float.MinValue;
            anyBehindCamera = false;
            var measuredAny = false;

            var renderers = clone.GetComponentsInChildren<Renderer>(false);
            for (var i = 0; i < renderers.Length; i++)
            {
                var r = renderers[i];
                if (r == null || !r.enabled) continue;
                if (!(r is SkinnedMeshRenderer) && !(r is MeshRenderer)) continue;
                var b = r.bounds;
                if (b.size.sqrMagnitude <= 1e-8f) continue;

                var min = b.min;
                var max = b.max;
                for (var cx = 0; cx < 2; cx++)
                {
                    var x = cx == 0 ? min.x : max.x;
                    for (var cy = 0; cy < 2; cy++)
                    {
                        var y = cy == 0 ? min.y : max.y;
                        for (var cz = 0; cz < 2; cz++)
                        {
                            var z = cz == 0 ? min.z : max.z;
                            var vp = cam.WorldToViewportPoint(new Vector3(x, y, z));
                            if (vp.z <= 0f)
                                anyBehindCamera = true;
                            if (vp.x < minX) minX = vp.x;
                            if (vp.x > maxX) maxX = vp.x;
                            if (vp.y < minY) minY = vp.y;
                            if (vp.y > maxY) maxY = vp.y;
                            measuredAny = true;
                        }
                    }
                }
            }

            return measuredAny;
        }

        internal static bool EvaluateBaselineOverflow(
            CameraFramingAnchor anchor,
            float minX,
            float maxX,
            float minY,
            float maxY,
            bool anyBehindCamera)
        {
            if (anyBehindCamera) return true;
            var hasBaseline = anchor != null && anchor.HasValidBaselineBounds();
            var leftOverflow = minX < OverflowViewportMin &&
                (!hasBaseline || minX < anchor.baselineMinX - BaselineOverflowEpsilon);
            var rightOverflow = maxX > OverflowViewportMax &&
                (!hasBaseline || maxX > anchor.baselineMaxX + BaselineOverflowEpsilon);
            var bottomOverflow = minY < OverflowViewportMin &&
                (!hasBaseline || minY < anchor.baselineMinY - BaselineOverflowEpsilon);
            var topOverflow = maxY > OverflowViewportMax &&
                (!hasBaseline || maxY > anchor.baselineMaxY + BaselineOverflowEpsilon);
            return leftOverflow || rightOverflow || bottomOverflow || topOverflow;
        }

        internal static float ComputeSampledLuminanceStdDev(Texture2D tex)
        {
            if (tex == null || tex.width <= 0 || tex.height <= 0) return 0f;
            var pixels = tex.GetPixels32();
            if (pixels == null || pixels.Length == 0) return 0f;

            var width = tex.width;
            var height = tex.height;
            var stepX = Math.Max(1, width / 96);
            var stepY = Math.Max(1, height / 96);

            double sum = 0.0;
            double sumSq = 0.0;
            var count = 0;

            for (var y = 0; y < height; y += stepY)
            {
                var rowOffset = y * width;
                for (var x = 0; x < width; x += stepX)
                {
                    var p = pixels[rowOffset + x];
                    var luma = 0.2126 * p.r + 0.7152 * p.g + 0.0722 * p.b;
                    sum += luma;
                    sumSq += luma * luma;
                    count++;
                }
            }

            if (count <= 1) return 0f;
            var mean = sum / count;
            var variance = Math.Max(0.0, (sumSq / count) - (mean * mean));
            return (float)Math.Sqrt(variance);
        }

        static byte[] RenderShotWithFallback(
            PreviewRenderUtility preview,
            GameObject clone,
            ViewShot shot,
            int primaryWidth,
            int primaryHeight,
            int fallbackWidth,
            int fallbackHeight,
            bool isTransparent,
            CameraFramingAnchor anchor,
            bool recordBaseline,
            bool checkOverflow,
            out bool overflowDetected,
            out bool blankRender)
        {
            var png = RenderShotPng(
                preview,
                clone,
                shot,
                primaryWidth,
                primaryHeight,
                isTransparent,
                anchor,
                recordBaseline,
                checkOverflow,
                out overflowDetected,
                out blankRender);

            if (blankRender)
                return null;

            if (png != null && png.Length > SoftMaxPngBytes &&
                (primaryWidth > fallbackWidth || primaryHeight > fallbackHeight))
            {
                bool fallbackOverflow;
                bool fallbackBlank;
                png = RenderShotPng(
                    preview,
                    clone,
                    shot,
                    fallbackWidth,
                    fallbackHeight,
                    isTransparent,
                    anchor,
                    recordBaseline: false,
                    checkOverflow: false,
                    out fallbackOverflow,
                    out fallbackBlank);
                if (fallbackBlank)
                {
                    blankRender = true;
                    return null;
                }
            }
            return png;
        }

        static byte[] RenderShotPng(
            PreviewRenderUtility preview,
            GameObject clone,
            ViewShot shot,
            int width,
            int height,
            bool isTransparent,
            CameraFramingAnchor anchor,
            bool recordBaseline,
            bool checkOverflow,
            out bool overflowDetected,
            out bool blankRender)
        {
            overflowDetected = false;
            blankRender = false;
            var cam = preview.camera;
            var isLinear = QualitySettings.activeColorSpace == ColorSpace.Linear;
            var desiredMsaa = !isTransparent && SystemInfo.supportedRenderTargetCount > 0 ? 4 : 1;
            var desc = new RenderTextureDescriptor(width, height, RenderTextureFormat.ARGB32, 24)
            {
                sRGB = isLinear,
                msaaSamples = desiredMsaa,
                useMipMap = false,
                autoGenerateMips = false,
            };

            RenderTexture rt = null;
            RenderTexture resolveRt = null;
            Texture2D tex = null;
            Texture2D staticPreviewDummy = null;
            var prevActive = RenderTexture.active;
            var previewBegan = false;
            try
            {
                // BeginStaticPreview / EndStaticPreview により Fog / Ambient をアクティブシーンから隔離する。
                preview.BeginStaticPreview(new Rect(0, 0, 16, 16));
                previewBegan = true;

                var prevTarget = cam.targetTexture;
                var prevAspect = cam.aspect;
                var prevRect = cam.rect;
                try
                {
                    rt = AcquireRenderTextureWithMsaaFallback(desc);
                    var activeMsaa = rt != null && rt.antiAliasing > 1;
                    ConfigurePreviewScene(preview, shot, isTransparent, activeMsaa);
                    cam.targetTexture = rt;
                    cam.rect = new Rect(0f, 0f, 1f, 1f);
                    cam.aspect = (float)width / height;
                    cam.Render();

                    if (recordBaseline || checkOverflow)
                    {
                        if (TryComputeViewportBounds(cam, clone, out var minX, out var maxX, out var minY, out var maxY, out var anyBehindCamera))
                        {
                            if (recordBaseline && anchor != null)
                            {
                                anchor.hasBaselineBounds = true;
                                anchor.baselineMinX = minX;
                                anchor.baselineMaxX = maxX;
                                anchor.baselineMinY = minY;
                                anchor.baselineMaxY = maxY;
                                overflowDetected = false;
                            }
                            else if (checkOverflow)
                            {
                                overflowDetected = EvaluateBaselineOverflow(anchor, minX, maxX, minY, maxY, anyBehindCamera);
                            }
                        }
                    }

                    var readSource = rt;
                    if (activeMsaa)
                    {
                        var resolveDesc = new RenderTextureDescriptor(width, height, RenderTextureFormat.ARGB32, 0)
                        {
                            sRGB = isLinear,
                            msaaSamples = 1,
                            useMipMap = false,
                            autoGenerateMips = false,
                        };
                        resolveRt = RenderTexture.GetTemporary(resolveDesc);
                        Graphics.Blit(rt, resolveRt);
                        readSource = resolveRt;
                    }

                    RenderTexture.active = readSource;
                    var format = isTransparent ? TextureFormat.RGBA32 : TextureFormat.RGB24;
                    tex = new Texture2D(width, height, format, false, false);
                    tex.ReadPixels(new Rect(0, 0, width, height), 0, 0, false);
                    tex.Apply(false, false);

                    var stdDevLuma = ComputeSampledLuminanceStdDev(tex);
                    if (stdDevLuma <= BlankRenderMinLumaStdDev)
                    {
                        blankRender = true;
                        return null;
                    }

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
                if (resolveRt != null) RenderTexture.ReleaseTemporary(resolveRt);
                if (rt != null) RenderTexture.ReleaseTemporary(rt);
            }
        }

        static RenderTexture AcquireRenderTextureWithMsaaFallback(RenderTextureDescriptor desc)
        {
            if (desc.msaaSamples > 1)
            {
                try
                {
                    var msaaRt = RenderTexture.GetTemporary(desc);
                    if (msaaRt != null)
                    {
                        if (msaaRt.IsCreated() || msaaRt.Create())
                            return msaaRt;
                        RenderTexture.ReleaseTemporary(msaaRt);
                    }
                }
                catch (Exception)
                {
                    // MSAA RT の生成に対応しない環境では 1x へフォールバックする。
                }
                desc.msaaSamples = 1;
            }
            return RenderTexture.GetTemporary(desc);
        }
    }
}
