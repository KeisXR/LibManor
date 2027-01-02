#if LIBMANOR_TRIAL_SMOKE
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// Compiled only into the non-publishable smoke build. Exercise the actual
// dialogs with deterministic rows without enabling the hub or accepting writes.
public sealed partial class MainPage
{
    private const string SampleNoticeSession = "abcdabcdabcdabcdabcdabcdabcdabcd";

    private Task OpenSampleSyncAlert(SyncAlert alert)
    {
        if (alert.TargetIndex != 2 || !alert.Conflict) throw new InvalidOperationException("通知の対象が違います。");
        return ShowSyncConflict(new SyncReview("海辺のワールド", "", SampleSyncRead), fromNotice: true);
    }

    private void SyncSamples(MenuFlyout menu)
    {
#if WINDOWS
        ActionItem(menu, "トレイの同期表示の見本（送受信なし）", () => LiveWork("同期表示の見本", async () =>
        {
            // No host, preference or network operation. Only the explicit
            // check below briefly adds an icon to the isolated test window.
            var state = new SyncNoticeBatch();
            var labels = new List<string?>();
            var panel = new StackPanel { Spacing = 8 };
            panel.Children.Add(InspectorNote("常駐中のアイコンに表示する内容の見本です。設定や同期状態は変わりません。"));
            void Show(string caption)
            {
                labels.Add(state.TrayLabel);
                panel.Children.Add(InspectorNote(caption));
                panel.Children.Add(Paragraph(PresenceRules.SyncTooltip("LibManor  ·  " + DesktopHost.TrialTitle, state.TrayLabel), 13));
            }
            state.Receive(JsonElement.Parse($$"""{"phase":"start","session":"{{SampleNoticeSession}}"}"""));
            state.ReceiveTray(JsonElement.Parse($$"""{"session":"{{SampleNoticeSession}}","label":"同期済み 2 件"}"""));
            Show("自動同期中");
            state.ReceiveProgress(JsonElement.Parse("""{"background":false,"done":false,"label":"復元中","percent":60}"""));
            state.ReceiveTray(JsonElement.Parse($$"""{"session":"{{SampleNoticeSession}}","label":"要対応 1 件"}"""));
            Show("手動操作を優先");
            state.EndProgress();
            Show("手動操作の完了後");
            state.Receive(JsonElement.Parse($$"""{"phase":"stop","session":"{{SampleNoticeSession}}"}"""));
            Show("同期の停止後");
            var result = new TextBlock();
            panel.Children.Add(LiveButton("通知領域の表示を一時確認", () =>
                result.Text = Presence?.CheckTrialTray(labels) == true
                    ? $"Windows が表示の更新を {labels.Count} 件受理しました" : "通知領域の更新を確認できませんでした"));
            panel.Children.Add(result);
            var dialog = new ContentDialog { XamlRoot = XamlRoot, Title = "トレイの同期表示の見本",
                CloseButtonText = "閉じる", Content = new ScrollViewer { Content = panel, MaxHeight = 400 } };
            bool settings = false;
            panel.Children.Add(InspectorNote("常駐がオフのときの案内"));
            panel.Children.Add(SyncCloseNote(() => { settings = true; dialog.Hide(); }));
            await dialog.ShowAsync();
            if (settings && IsLoaded) OpenSyncStartupSettings();
        }, compact: true));
#endif
        ActionItem(menu, "同期のお知らせの見本（送受信なし）", () =>
        {
            using var events = JsonDocument.Parse($$"""
                [
                  {"phase":"stop","session":"{{SampleNoticeSession}}"},
                  {"phase":"start","session":"{{SampleNoticeSession}}"},
                  {"phase":"notice","session":"{{SampleNoticeSession}}","id":1,"kind":"error","title":"[確認] 海辺のワールド","headline":"送信内容を確認してください","targetIndex":2},
                  {"phase":"notice","session":"{{SampleNoticeSession}}","id":1,"kind":"error","title":"重複","targetIndex":2},
                  {"phase":"notice","session":"{{SampleNoticeSession}}","id":2,"kind":"conflict","title":"[競合] 海辺のワールド","headline":"競合しました","targetIndex":2}
                ]
                """);
            Host.SampleSyncNotices(events.RootElement);
        });
        ActionItem(menu, "同期の操作見本", () => LiveWork("同期の操作見本", async () =>
        {
            while (true)
            {
                var panel = new StackPanel { Spacing = 6 };
                var dialog = new ContentDialog { XamlRoot = XamlRoot, Title = "プロジェクト同期", CloseButtonText = "閉じる",
                    Content = new ScrollViewer { Content = panel, MaxHeight = Math.Clamp(ActualHeight - 240, 190, 530) } };
                Func<Task>? inspect = null;
                panel.Children.Add(InspectorNote("画面確認用データです。送受信やファイルの変更は行いません。"));
                panel.Children.Add(LiveButton("初回送信の確認見本", () =>
                {
                    inspect = async () =>
                    {
                        using var preview = JsonDocument.Parse("""
                        {"id":"sample","source":"D:\\Sample\\Studio","server":"https://sync.example.invalid/","username":"sample",
                         "revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","choices":[],"choicesTruncated":false,"nameTaken":false,
                         "repoName":"Winter","suggestedDest":"D:\\Sample\\Winter","mode":"copy","files":1024,"bytes":268435456,"lfsFiles":14,"lfsBytes":201326592,
                         "serverOk":true,"canRun":false,"blockCount":2,"warningCount":1,
                         "issues":[{"blocking":true,"title":"ファイル名が重複しています","count":2},
                                   {"blocking":false,"title":"パッケージ構成を確認してください","count":1}]}
                        """);
                        await ShowSyncIntake(new UnityProject { Id = "sample", Name = "冬のアトリエ",
                            ProjectFolder = @"D:\Sample\Studio" }, preview.RootElement, true);
                    };
                    dialog.Hide();
                }));
                using var rows = JsonDocument.Parse("""
                    [
                      {"name":"海辺の部屋","syncing":true,"progress":[{"background":true,"label":"変更を送信中","detail":"転送中 · 48 MB / 80 MB · 60%","percent":60}]},
                      {"name":"水色の衣装","syncing":true,"progress":[{"background":true,"label":"同期中","detail":"変更を確認中","total":null}]},
                      {"name":"冬のアトリエ","state":"同期済み","history":true},
                      {"name":"海辺のワールド","state":"競合を解決してください","conflict":true},
                      {"name":"衣装テスト","state":"同期前に Unity が開かれました","recover":true},
                      {"name":"アバター調整","state":"ファイル名が重複しています","repairNames":true}
                    ]
                    """);
                foreach (var row in rows.RootElement.EnumerateArray())
                    panel.Children.Add(SyncStatusRow(row, new SyncReview(row.Text("name"), "", SampleSyncRead), true, true,
                        action => { inspect = action; dialog.Hide(); }));
                await dialog.ShowAsync();
                if (inspect == null) break;
                await inspect();
            }
        }, compact: true));
    }

    private static Task<JsonElement> SampleSyncRead(string action, string? review, JsonObject? args)
    {
        if (review != null) throw new InvalidOperationException("画面確認用のため適用できません。");
        const string head = "a05619798cfdb5e2fdac41839c359bec73e2ff00";
        var entry = JsonNode.Parse("""
            {"id":"810aa2cf1e70c10f51764f5494c32244dcc6e263","short_id":"810aa2c","time":"2026-12-25 21:06",
             "host":"ノートPC","kind":"auto","message":"衣装の色を調整","modified":1,"sent":true,
             "files":[{"path":"Assets/Costumes/Cape.mat","kind":"変更"}]}
            """)!;
        var data = JsonNode.Parse(action switch
        {
            "history" => """
                {"skip":0,"limit":20,"unsent":0,"behind":0,"messages":[],"entries":[
                  {"short_id":"a056197","time":"2026-12-26 19:20","host":"制作PC","kind":"auto","sent":true,"current":true,
                   "modified":2,"message":"マントの質感と照明を変更","files":[{"path":"Assets/Costumes/Cape.mat","kind":"変更"},{"path":"Assets/Studio.unity","kind":"変更"}]}
                ]}
                """,
            "restoreView" => """
                {"review":"sample","changes":[{"change":"変わる","path":"Assets/Costumes/Cape.mat"},{"change":"変わる","path":"Assets/Studio.unity"}],
                 "paths":[],"selected":[],"change":2,"uncommitted":[],"blocking":[],"notes":[]}
                """,
            "conflictView" => """
                {"review":"sample","phase":"paused-conflict","branch":"backup/atelier","conflict_count":1,"files":[
                  {"path":"Assets/Shore/Sunset.unity","conflict":true,"local":{"host":"制作PC","kind":"変更","size":1826900,"commit":"df17121e","committed_at":"2026-12-25T10:57:00Z"},
                  "remote":{"host":"ノートPC","kind":"変更","size":1908540,"commit":"4d589684","committed_at":"2026-12-25T11:16:00Z"}}]}
                """,
            "recoverView" => """
                {"review":"sample","open_unsynced":true,"unity_open":false,"changes":[" M Assets/Costumes/Cape.mat","?? Assets/Costumes/Collar.png"],
                 "preview":"同期が終わる前に Unity が開かれました。","more_changes":0}
                """,
            "nameRepairView" => """
                {"review":"sample","fingerprint":"test","blocking":[],"notes":[],"renames":[],"groups":[
                  {"path":"Assets/Hair.mat","id":"Assets/Hair.mat","kind":"case","needs_choice":true,
                   "candidates":[{"path":"Assets/Hair.mat","form":"NFC","size":3150,"on_disk":true,"in_head":true,"content":"141bee320d51"},
                   {"path":"Assets/hair.mat","form":"NFC","size":3360,"on_disk":true,"in_head":true,"content":"24bb61c03efe"}]}]}
                """,
            _ => throw new InvalidOperationException("見本にない操作です。")
        })!;
        if (action == "history")
        {
            data["head"] = head;
            data["entries"]![0]!["id"] = head;
            data["entries"]!.AsArray().Add(entry);
        }
        if (action == "restoreView")
        {
            data["head"] = head;
            data["target"] = entry;
            var selected = args!["paths"]!.AsArray();
            data["whole"] = selected.Count == 0;
            if (selected.Count > 0)
            {
                data["paths"] = selected.DeepClone();
                data["selected"] = selected.DeepClone();
                var changes = data["changes"]!.AsArray();
                foreach (var change in changes.ToArray())
                    if (!selected.Any(p => p!.ToString() == change!["path"]!.ToString())) changes.Remove(change);
                data["change"] = changes.Count;
            }
        }
        using var doc = JsonDocument.Parse(data.ToJsonString());
        return Task.FromResult(doc.RootElement.Clone());
    }
}
#endif
