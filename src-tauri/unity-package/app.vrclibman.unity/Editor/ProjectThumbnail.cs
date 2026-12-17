// Unity のシーン撮影（1200x900 / 4:3）と、VRChat SDK のアップロード時の自動サムネイル送信。
// - VRChat SDK へのコンパイル依存は持たず、リフレクションでイベントとサムネイルを安全に参照する。
// - プロジェクトのフォルダには一切書き込まない（メモリ上の PNG をアプリへ送るだけ）。
// - 自動取得はアプリ側の設定（既定オフ）で制御され、手動設定のサムネイルは上書きしない。
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;

namespace VRCLibMan.Editor
{
    [InitializeOnLoad]
    internal static class ProjectThumbnail
    {
        public const int Width = 1200;
        public const int Height = 900;

        static readonly HashSet<int> HookedBuilders = new HashSet<int>();
        static readonly object UploadLock = new object();
        static object queuedBuilder;
        static bool uploadQueued;
        static Task<string> pendingCheck;
        static Task pendingSend;
        static object activeBuilder;
        static string activeProject;
        static bool panelEventHooked;
        static double nextHookScan;

        static ProjectThumbnail()
        {
            EditorApplication.delayCall += TryHookVrcSdk;
            EditorApplication.update += OnEditorUpdate;
        }

        /// すべての Unity API 呼び出しと状態遷移をメインスレッドにまとめる。
        static void OnEditorUpdate()
        {
            if (pendingCheck != null && pendingCheck.IsCompleted)
            {
                var task = pendingCheck;
                var builder = activeBuilder;
                var project = activeProject;
                pendingCheck = null;
                var accept = false;
                if (!task.IsFaulted && !task.IsCanceled && !string.IsNullOrEmpty(task.Result))
                {
                    try
                    {
                        var reply = JsonUtility.FromJson<ProjectThumbReply>(task.Result);
                        accept = reply != null && reply.accept;
                    }
                    catch
                    {
                        accept = false;
                    }
                }
                if (accept)
                {
                    StartAutoSendOnMainThread(builder, project);
                }
                else
                {
                    activeBuilder = null;
                    activeProject = null;
                }
            }

            if (pendingSend != null && pendingSend.IsCompleted)
            {
                pendingSend = null;
                activeBuilder = null;
                activeProject = null;
            }

            if (pendingCheck == null && pendingSend == null)
            {
                object builder = null;
                var hasUpload = false;
                lock (UploadLock)
                {
                    if (uploadQueued)
                    {
                        builder = queuedBuilder;
                        queuedBuilder = null;
                        uploadQueued = false;
                        hasUpload = true;
                    }
                }
                if (hasUpload) StartAutoCheckOnMainThread(builder);
            }

            var now = EditorApplication.timeSinceStartup;
            if (now < nextHookScan) return;
            nextHookScan = now + 5.0;
            TryHookVrcSdk();
        }

        static string ProjectFolder()
        {
            return Directory.GetParent(Application.dataPath)?.FullName ?? "";
        }

        /// いまの SceneView（無ければ Main Camera）を 1200x900 の PNG に撮る。プロジェクトへは書かない。
        public static byte[] CaptureScenePng(int width = Width, int height = Height)
        {
            var camera = PickCamera();
            if (camera == null)
            {
                throw new InvalidOperationException("撮影できるカメラが見つかりません。Scene ビューを開くか、シーンにカメラを置いてください。");
            }
            return RenderCameraPng(camera, width, height);
        }

        static Camera PickCamera()
        {
            var sceneView = SceneView.lastActiveSceneView;
            if (sceneView != null && sceneView.camera != null) return sceneView.camera;
            foreach (SceneView view in SceneView.sceneViews)
            {
                if (view != null && view.camera != null) return view.camera;
            }
            if (Camera.main != null) return Camera.main;
            foreach (var cam in UnityEngine.Object.FindObjectsOfType<Camera>())
            {
                if (cam != null && cam.isActiveAndEnabled) return cam;
            }
            return null;
        }

        static byte[] RenderCameraPng(Camera camera, int width, int height)
        {
            var rt = new RenderTexture(width, height, 24, RenderTextureFormat.ARGB32);
            var previousTarget = camera.targetTexture;
            var previousActive = RenderTexture.active;
            var previousAspect = camera.aspect;
            Texture2D tex = null;
            try
            {
                camera.targetTexture = rt;
                camera.aspect = (float)width / height;
                camera.Render();
                RenderTexture.active = rt;
                tex = new Texture2D(width, height, TextureFormat.RGB24, false);
                tex.ReadPixels(new Rect(0, 0, width, height), 0, 0);
                tex.Apply(false, false);
                return tex.EncodeToPNG();
            }
            finally
            {
                camera.targetTexture = previousTarget;
                camera.aspect = previousAspect;
                RenderTexture.active = previousActive;
                if (tex != null) UnityEngine.Object.DestroyImmediate(tex);
                UnityEngine.Object.DestroyImmediate(rt);
            }
        }

        /// 任意の Texture2D（読み取り不可な GPU テクスチャを含む）を 1200x900 以内の 4:3 PNG にする。
        static byte[] TextureToPng(Texture texture)
        {
            if (texture == null || texture.width <= 0 || texture.height <= 0) return null;
            var targetWidth = Math.Min(Width, texture.width);
            var targetHeight = Math.Max(1, (int)Math.Round(targetWidth * (double)texture.height / texture.width));
            var rt = RenderTexture.GetTemporary(targetWidth, targetHeight, 0, RenderTextureFormat.ARGB32);
            var previous = RenderTexture.active;
            Texture2D copy = null;
            try
            {
                Graphics.Blit(texture, rt);
                RenderTexture.active = rt;
                copy = new Texture2D(targetWidth, targetHeight, TextureFormat.RGB24, false);
                copy.ReadPixels(new Rect(0, 0, targetWidth, targetHeight), 0, 0);
                copy.Apply(false, false);
                return copy.EncodeToPNG();
            }
            catch
            {
                return null;
            }
            finally
            {
                RenderTexture.active = previous;
                RenderTexture.ReleaseTemporary(rt);
                if (copy != null) UnityEngine.Object.DestroyImmediate(copy);
            }
        }

        // ---- VRChat SDK アップロードイベントの安全フック（リフレクション） ----

        static Type FindType(string fullName)
        {
            foreach (var assembly in AppDomain.CurrentDomain.GetAssemblies())
            {
                var found = assembly.GetType(fullName, false);
                if (found != null) return found;
            }
            return null;
        }

        static void TryHookVrcSdk()
        {
            try
            {
                var panelType = FindType("VRCSdkControlPanel");
                if (panelType == null) return;

                if (!panelEventHooked)
                {
                    var panelEnable = panelType.GetEvent("OnSdkPanelEnable", BindingFlags.Public | BindingFlags.Static);
                    if (panelEnable != null)
                    {
                        panelEnable.AddEventHandler(null, (EventHandler)((_, __) => EditorApplication.delayCall += TryHookActiveBuilders));
                        panelEventHooked = true;
                    }
                }
                TryHookActiveBuilders();
            }
            catch
            {
                // VRChat SDK の版の違いなどで接続できなくても、エディタを止めない。
            }
        }

        // SDK 3.10 の TryGetBuilder はパネルが閉じていると例外ではなく
        // Debug.LogError を出す。遅延コールの直前に閉じられた場合もここで止める。
        internal static bool HasSdkWindow(Type panelType)
        {
            var field = panelType.GetField("window", BindingFlags.Public | BindingFlags.Static);
            if (field != null)
                return (field.GetValue(null) as UnityEngine.Object) != null;
            return typeof(EditorWindow).IsAssignableFrom(panelType)
                && Resources.FindObjectsOfTypeAll(panelType).Length != 0;
        }

        static void TryHookActiveBuilders()
        {
            try
            {
                var panelType = FindType("VRCSdkControlPanel");
                if (panelType == null || !HasSdkWindow(panelType)) return;
                var baseBuilderType = FindType("VRC.SDKBase.Editor.IVRCSdkBuilderApi");
                if (baseBuilderType == null) return;

                var tryGet = panelType.GetMethod("TryGetBuilder", BindingFlags.Public | BindingFlags.Static);
                if (tryGet == null || !tryGet.IsGenericMethodDefinition) return;

                var builderNames = new[]
                {
                    "VRC.SDK3A.Editor.IVRCSdkAvatarBuilderApi",
                    "VRC.SDK3.Editor.IVRCSdkWorldBuilderApi",
                    "VRC.SDKBase.Editor.IVRCSdkBuilderApi",
                };
                foreach (var ifaceName in builderNames)
                {
                    var iface = FindType(ifaceName);
                    if (iface == null) continue;
                    var method = tryGet.MakeGenericMethod(iface);
                    var args = new object[] { null };
                    var ok = method.Invoke(null, args);
                    if (ok is bool matched && matched && args[0] != null)
                    {
                        HookBuilder(args[0]);
                    }
                }
            }
            catch
            {
                // 静かに無視する。
            }
        }

        static void HookBuilder(object builder)
        {
            var id = builder.GetHashCode();
            if (!HookedBuilders.Add(id)) return;

            var eventInfo = builder.GetType().GetEvent("OnSdkUploadSuccess", BindingFlags.Public | BindingFlags.Instance);
            if (eventInfo == null || eventInfo.EventHandlerType == null) return;

            // EventHandler<string>（VRChat SDK 3.x のアップロード成功イベント）へ動的に接続する。
            var handlerMethod = typeof(ProjectThumbnail).GetMethod(
                nameof(OnUploadSuccessGeneric),
                BindingFlags.NonPublic | BindingFlags.Static);
            if (handlerMethod == null) return;

            var invokeParams = eventInfo.EventHandlerType.GetMethod("Invoke")?.GetParameters();
            if (invokeParams == null || invokeParams.Length != 2) return;

            var argType = invokeParams[1].ParameterType;
            var closed = handlerMethod.MakeGenericMethod(argType);
            var del = Delegate.CreateDelegate(eventInfo.EventHandlerType, closed);
            eventInfo.AddEventHandler(builder, del);
        }

        static void OnUploadSuccessGeneric<T>(object sender, T _)
        {
            // どのスレッドから通知されても安全なようにキューへ積むだけにし、
            // 以降の処理は EditorApplication.update（メインスレッド）で進める。
            lock (UploadLock)
            {
                queuedBuilder = sender;
                uploadQueued = true;
            }
        }

        static void StartAutoCheckOnMainThread(object builder)
        {
            if (!Bridge.HasToken()) return;
            var project = ProjectFolder();
            if (string.IsNullOrEmpty(project)) return;
            activeBuilder = builder;
            activeProject = project;

            // まずアプリ側の設定（自動取得がオンか、手動サムネが無いか）だけ軽く確かめる。
            var checkJson = JsonUtility.ToJson(new ProjectThumbRequest
            {
                project = project,
                mode = "auto",
                checkOnly = true,
                imageBase64 = "",
            });
            pendingCheck = Task.Run(() =>
            {
                try
                {
                    return Bridge.Post("project-thumb", checkJson);
                }
                catch
                {
                    return "";
                }
            });
        }

        static void StartAutoSendOnMainThread(object builder, string project)
        {
            byte[] png = null;
            try
            {
                png = TryExtractSdkThumbnailPng(builder);
                if (png == null || png.Length == 0)
                {
                    png = CaptureScenePng(Width, Height);
                }
            }
            catch
            {
                png = null;
            }
            if (png == null || png.Length == 0)
            {
                activeBuilder = null;
                activeProject = null;
                return;
            }
            var json = JsonUtility.ToJson(new ProjectThumbRequest
            {
                project = project,
                mode = "auto",
                checkOnly = false,
                imageBase64 = Convert.ToBase64String(png),
            });
            pendingSend = Task.Run(() =>
            {
                try
                {
                    Bridge.Post("project-thumb", json);
                }
                catch
                {
                    // 自動送信の失敗はアップロードの邪魔をしないよう静かに終える。
                }
            });
        }

        /// VRChat SDK ビルダーが保持しているアップロード用サムネイルを拾えれば PNG にして返す。
        static byte[] TryExtractSdkThumbnailPng(object builder)
        {
            if (builder == null) return null;
            try
            {
                var flags = BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance;
                var type = builder.GetType();

                // 1. パスを保持するフィールド/プロパティ（SDK の内部実装が変わっても拾えるよう候補を確認）
                foreach (var name in new[] { "_newThumbnailImagePath", "newThumbnailImagePath", "_thumbnailPath", "thumbnailPath" })
                {
                    var path = ReadMember(builder, type, name, flags) as string;
                    if (!string.IsNullOrEmpty(path) && File.Exists(path))
                    {
                        var bytes = File.ReadAllBytes(path);
                        if (bytes.Length > 0) return bytes;
                    }
                }

                // 2. Thumbnail コントロール / オブジェクト内の Texture2D
                foreach (var holderName in new[] { "_thumbnail", "thumbnail", "Thumbnail", "_thumbnailBlock", "_avatarThumbnail" })
                {
                    var holder = ReadMember(builder, type, holderName, flags);
                    if (holder == null) continue;
                    if (holder is Texture directTex)
                    {
                        var bytes = TextureToPng(directTex);
                        if (bytes != null) return bytes;
                    }
                    var holderType = holder.GetType();
                    foreach (var texName in new[] { "Image", "image", "_image", "Texture", "texture", "_texture", "CurrentImage" })
                    {
                        var tex = ReadMember(holder, holderType, texName, flags) as Texture;
                        if (tex != null)
                        {
                            var bytes = TextureToPng(tex);
                            if (bytes != null) return bytes;
                        }
                    }
                }
            }
            catch
            {
                // 拾えなければ SceneView キャプチャへフォールバックする。
            }
            return null;
        }

        static object ReadMember(object target, Type type, string name, BindingFlags flags)
        {
            var cur = type;
            while (cur != null)
            {
                var prop = cur.GetProperty(name, flags | BindingFlags.DeclaredOnly);
                if (prop != null && prop.GetIndexParameters().Length == 0) return prop.GetValue(target);
                var field = cur.GetField(name, flags | BindingFlags.DeclaredOnly);
                if (field != null) return field.GetValue(target);
                cur = cur.BaseType;
            }
            return null;
        }
    }
}
