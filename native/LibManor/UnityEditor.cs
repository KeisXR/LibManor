using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task ReviewEditorDrafts(JsonElement[] drafts)
    {
        if (drafts.Length == 0) return;
        int index = drafts.Length == 1 ? 0 : await PickOne("Unity から届いた候補を選ぶ",
            drafts.Select(d => d.Text("name") + "　" + d.Text("projectName")).ToArray(), "商品を確認");
        if (index < 0) return;
        var draft = drafts[index];
        var project = LibraryClient.ReadProjects(await Request("projects"))
            .FirstOrDefault(p => p.Id == draft.Text("projectId") && p.State == "ok" && p.Kind != "world");
        if (project == null)
        {
            if (await ConfirmLive("プロジェクトを確認できません",
                "元のプロジェクトが見つからないか、アバターを利用できません。この候補を破棄しますか？", "破棄"))
                await Request("editorDismiss", draft.Text("id"));
            return;
        }
        // This review can open from a normal (non-compact) LiveWork operation.
        // The saved-scene picker usually owns the progress indicator cleanup.
        try { await ReviewSavedAvatar(project, draft, fromEditor: true); }
        finally { FileProgress.Visibility = Visibility.Collapsed; }
    }

    private static void AddEditorPermission(StackPanel root)
    {
        root.Children.Add(Paragraph("2.x をトレイからも終了してください。オンにすると、この PC 内で Unity からのライブラリ検索、パッケージの受け渡し、画像やマイセット候補の受信ができます。"));
        root.Children.Add(InspectorNote("試用版専用の拡張では、シーンを開いたときや保存したときにアバターの画像を撮影し、この PC に保存します。プロジェクトへの追加は別に確認します。アプリを終了するとオフになります。"));
    }

    private async Task EditorSettings(UnityProject? project = null, string? shortcut = null)
    {
        var status = await Request("editorStatus");
        while (true)
        {
            bool enabled = status.Flag("enabled"), auto = status.Flag("autoThumb");
            JsonElement[] drafts = enabled ? (await Request("editorDrafts")).Rows("drafts") : [];
            var root = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(ActualWidth - 120, 300, 420) };
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot, Title = "Unity の中から使う",
                Content = new ScrollViewer { Content = root, MaxHeight = Math.Clamp(ActualHeight - 220, 180, 460) },
                PrimaryButtonText = enabled ? "連携をオフにする" : "この起動中だけオンにする", CloseButtonText = "閉じる"
            };
            string choice = "";
            Button Command(string label, string id) => LiveButton(label, () => { choice = id; dialog.Hide(); });
            Control? destination = null;
            root.Children.Add(Paragraph((enabled ? "連携中" : "オフ") + "　試用版のエディタ拡張 " + status.Text("version"), 16));
            if (!enabled)
            {
                if (shortcut != null) root.Children.Add(InspectorNote("「Unity の中から使う」をオンにすると表示されます。"));
                AddEditorPermission(root);
            }
            else
            {
                if (drafts.Length > 0)
                {
                    root.Children.Add(Command($"届いた候補を確認　{drafts.Length} 件", "review"));
                    root.Children.Add(InspectorNote("候補は受信から 15 分間有効です。オフにすると未保存の候補が消えます。"));
                }
                const string how = "Unity でアバターを右クリックし、LibManor →「このアバターからマイセットを作る…」を選びます。";
                if (shortcut == "unity-bridge-about")
                {
                    var about = SavedDetails("Unity の窓でできること", Paragraph(how), true);
                    root.Children.Add(about);
                    destination = about;
                }
                else root.Children.Add(Paragraph(how, 14));
                if (project != null) root.Children.Add(Paragraph(project.Name, 16));
                root.Children.Add(Command(project == null ? "プロジェクトを選んで追加・修復…"
                    : project.BridgeInstalled ? "拡張の参照先を確認・修復…" : "このプロジェクトに拡張を追加…", "install"));
                root.Children.Add(InspectorNote("試用版専用の拡張を、未導入のプロジェクトにまとめて追加できます。別の OS で設定した参照の修復は 1 件ずつ確認します。"));
                if (status.Text("folder") is { Length: > 0 } path)
                {
                    var details = new StackPanel { Spacing = 6 };
                    details.Children.Add(Paragraph(path, 13));
                    details.Children.Add(Command("フォルダーのパスをコピー", "copy"));
                    var folder = SavedDetails("エディタ拡張のフォルダー", details, shortcut == "unity-bridge-folder");
                    root.Children.Add(folder);
                    if (shortcut == "unity-bridge-folder") destination = folder;
                }
                var thumbnail = Command(auto ? "サムネイルの自動取得を止める" : "サムネイルの自動取得をオンにする", "auto");
                var renew = Command("接続コードを作り直す…", "renew");
                root.Children.Add(thumbnail);
                root.Children.Add(renew);
                if (shortcut == "unity-bridge-auto-thumb") destination = thumbnail;
                if (shortcut == "unity-bridge-code") destination = renew;
                if (destination != null) FocusSettingsDialog(dialog, destination);
                shortcut = null;
            }
            var result = await dialog.ShowAsync();
            if (result == ContentDialogResult.Primary)
            {
                if (enabled && drafts.Length > 0 && !await ConfirmLive("連携をオフにしますか？",
                    $"Unity から届いた未保存の候補 {drafts.Length} 件を破棄します。", "破棄してオフにする")) continue;
                status = await Host.Send(new JsonObject { ["op"] = "editorEnable", ["confirmed"] = true, ["enabled"] = !enabled });
                if (!status.Flag("enabled")) { LiveMessage("Unity エディタ拡張との連携をオフにしました。"); return; }
                continue;
            }
            switch (choice)
            {
                case "review":
                    await ReviewEditorDrafts(drafts);
                    return;
                case "copy":
                    CopyLibraryText("エディタ拡張のパス", status.Text("folder"));
                    return;
                case "auto":
                    status = await Host.Send(new JsonObject { ["op"] = "editorAutoThumb", ["confirmed"] = true, ["enabled"] = !auto });
                    break;
                case "renew":
                    if (await ConfirmLive("接続コードを作り直しますか？",
                        "現在のコードを無効にします。Unity は次の通信から新しいコードを使います。", "作り直す"))
                    {
                        await Host.Send(new JsonObject { ["op"] = "editorRenew", ["confirmed"] = true });
                        LiveMessage("Unity の接続コードを作り直しました。");
                        return;
                    }
                    break;
                case "install":
                    if (await InstallEditor(project?.Id)) return;
                    break;
                default:
                    return;
            }
        }
    }

}
