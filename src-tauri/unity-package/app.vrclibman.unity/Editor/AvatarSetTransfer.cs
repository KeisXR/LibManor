using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEngine;
using Stopwatch = System.Diagnostics.Stopwatch;

namespace VRCLibMan.Editor
{
    internal sealed class AvatarSetTransfer
    {
        [Serializable]
        internal sealed class Chunk
        {
            public string requestId;
            public int sequence;
            public bool last;
            public string project;
            public string name;
            public AvatarSetReference[] refs;
            public AvatarSetTool[] tools;
        }

        [Serializable]
        sealed class Cancel
        {
            public string requestId;
            public bool cancel = true;
        }

        [Serializable]
        sealed class Reply
        {
            public bool ok = false;
        }

        const string Menu = "GameObject/" + Bridge.ProductName + "/このアバターからマイセットを作る…";
        const string Title = Bridge.ProductName + " でマイセットを作成";
        const string Route = "avatar-set";
        static AvatarSetTransfer running;

        readonly AvatarSetCollector collector;
        readonly IEnumerator<int> scan;
        readonly string name;
        readonly string project;
        readonly CancellationTokenSource cancellation = new CancellationTokenSource();
        readonly Stopwatch elapsed = Stopwatch.StartNew();
        Task pending;
        volatile int sent;
        volatile int total;
        long refreshAt = 150;

        [MenuItem(Menu, true)]
        static bool Available() => running == null && !EditorApplication.isPlayingOrWillChangePlaymode &&
            !EditorApplication.isCompiling && Selection.gameObjects.Length == 1;

        // Priority 10 also registers GameObject commands in the Hierarchy context menu.
        [MenuItem(Menu, false, 10)]
        static void Start(MenuCommand command)
        {
            if (!Available()) return;
            var selected = command.context as GameObject;
            if (!selected) selected = Selection.activeGameObject;
            var root = AvatarSetCollector.ResolveRoot(selected);
            if (!root)
            {
                EditorUtility.DisplayDialog(Title, "アバターを特定できません。Hierarchy で Avatar Descriptor または Animator のあるルートを 1 体選んでください。", "閉じる");
                return;
            }
            if (!Bridge.HasToken())
            {
                EditorUtility.DisplayDialog(Title, Bridge.ProductName + " を起動し、設定の「Unity の中から使う」をオンにしてください。", "閉じる");
                return;
            }
            if (selected != root && !EditorUtility.DisplayDialog(Title,
                "「" + ShortName(root.name) + "」のアセットをスキャンします。保存する商品は " + Bridge.ProductName + " で確認できます。", "スキャン", "キャンセル")) return;
            running = new AvatarSetTransfer(root);
            EditorApplication.update += running.Tick;
            EditorApplication.hierarchyChanged += running.Abort;
            AssemblyReloadEvents.beforeAssemblyReload += running.Abort;
        }

        AvatarSetTransfer(GameObject root)
        {
            collector = new AvatarSetCollector(root);
            scan = collector.Collect().GetEnumerator();
            name = ShortName(root.name);
            project = Directory.GetParent(Application.dataPath).FullName;
        }

        internal static string ShortName(string value)
        {
            var text = new StringBuilder();
            for (int i = 0, n = 0; i < value.Length && n < 100; i++)
            {
                if (char.IsControl(value[i])) continue;
                if (char.IsSurrogatePair(value, i)) { text.Append(value[i++]); text.Append(value[i]); }
                else if (!char.IsSurrogate(value[i])) text.Append(value[i]);
                n++;
            }
            var result = text.ToString().Trim();
            return result.Length == 0 ? "マイセット" : result;
        }

        void Tick()
        {
            try
            {
                if (!collector.Root || EditorApplication.isPlayingOrWillChangePlaymode || EditorApplication.isCompiling)
                {
                    Abort();
                    return;
                }
                if (pending == null)
                {
                    var timer = Stopwatch.StartNew();
                    while (timer.ElapsedMilliseconds < 5)
                    {
                        if (scan.MoveNext()) continue;
                        var token = cancellation.Token;
                        pending = Task.Run(() => Send(project, name, collector.References, collector.Tools, token,
                            Bridge.Post, (done, count) => { sent = done; total = count; }));
                        break;
                    }
                }
                if (pending != null && pending.IsCompleted)
                {
                    pending.GetAwaiter().GetResult();
                    Abort();
                    return;
                }
                if (elapsed.ElapsedMilliseconds < refreshAt) return;
                refreshAt = elapsed.ElapsedMilliseconds + 100;
                bool sending = pending != null;
                var done = sending ? sent : collector.Current;
                var count = sending ? total : collector.Total;
                var progress = count == 0 ? "" : "  " + done + " / " + count;
                var action = sending ? Bridge.ProductName + " に確認画面を用意しています" : collector.Status;
                if (EditorUtility.DisplayCancelableProgressBar(Title + " ・ " + name, action + progress,
                    count == 0 ? 0 : (float)done / count)) Abort();
            }
            catch (Exception e)
            {
                Abort();
                var reason = e is BridgeException ? e.Message :
                    "アバターの構成を確認できませんでした。編集やコンパイルが終わってから、もう一度お試しください。";
                EditorUtility.DisplayDialog(Title, reason, "閉じる");
            }
        }

        void Abort()
        {
            if (running != this) return;
            running = null;
            EditorApplication.update -= Tick;
            EditorApplication.hierarchyChanged -= Abort;
            AssemblyReloadEvents.beforeAssemblyReload -= Abort;
            cancellation.Cancel();
            cancellation.Dispose();
            scan.Dispose();
            EditorUtility.ClearProgressBar();
        }

        // ひとつの要求は /unity/* の通常上限 16 KiB 以内。日本語やエスケープ後の実バイト数を確認する。
        internal static List<string> Encode(string requestId, string project, string name,
            List<AvatarSetReference> references, List<AvatarSetTool> tools, CancellationToken token)
        {
            const string tooLarge = "アバターの参照が多すぎるため、確認画面を開けません。";
            if (references.Count > AvatarSetCollector.MaxReferences || tools.Count > AvatarSetCollector.MaxTools)
                throw new BridgeException(tooLarge);
            var chunks = new List<string>();
            int offset = 0;
            do
            {
                token.ThrowIfCancellationRequested();
                if (chunks.Count >= 256) throw new BridgeException(tooLarge);
                var chunk = new Chunk
                {
                    requestId = requestId,
                    sequence = chunks.Count,
                    project = chunks.Count == 0 ? project : "",
                    name = chunks.Count == 0 ? name : "",
                    tools = chunks.Count == 0 ? tools.ToArray() : Array.Empty<AvatarSetTool>(),
                };
                int count = Math.Min(128, references.Count - offset);
                while (true)
                {
                    chunk.refs = references.GetRange(offset, count).ToArray();
                    chunk.last = offset + count == references.Count;
                    var json = JsonUtility.ToJson(chunk);
                    if (Encoding.UTF8.GetByteCount(json) <= 16 * 1024) { chunks.Add(json); break; }
                    if (count <= 1) throw new BridgeException(tooLarge);
                    count /= 2;
                }
                offset += count;
            } while (offset < references.Count);
            return chunks;
        }

        // Unity のオブジェクトはここから参照しない。途中で止まったデータは保存できない。
        internal static void Send(string project, string name, List<AvatarSetReference> references,
            List<AvatarSetTool> tools, CancellationToken token, Func<string, string, string> post, Action<int, int> progress)
        {
            var id = Guid.NewGuid().ToString("N");
            var chunks = Encode(id, project, name, references, tools, token);
            bool started = false;
            try
            {
                for (int i = 0; i < chunks.Count; i++)
                {
                    progress(i, chunks.Count);
                    token.ThrowIfCancellationRequested();
                    started = true;
                    if (JsonUtility.FromJson<Reply>(post(Route, chunks[i]))?.ok != true)
                        throw new BridgeException(Bridge.ProductName + " の応答を確認できません。アプリとエディタ拡張のバージョンを確認してください。");
                    token.ThrowIfCancellationRequested();
                }
            }
            catch
            {
                if (started)
                {
                    try { post(Route, JsonUtility.ToJson(new Cancel { requestId = id })); }
                    catch (Exception) { /* アプリ側の期限でも破棄される。最初のエラーを伝える。 */ }
                }
                throw;
            }
        }
    }
}
