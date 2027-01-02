using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private static string HistoryTime(string value) =>
        DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
            ? date.ToLocalTime().ToString("yyyy/MM/dd HH:mm", CultureInfo.InvariantCulture) : "日時不明";

    private static string HistoryReason(JsonElement point) => HistoryReason(point.Text("reason"));
    private static string HistoryReason(string reason) => reason switch
    {
        "initial" => "初回保存", "on_exit" => "Unity 終了時", "on_resume" => "再開時",
        "before_import" => "導入前", "working_backup" => "作業中バックアップ",
        "saved_backup" => "作業内容を保存", "unsaved_material" => "未保存のマテリアル",
        "manual" => "手動保存", _ => "その他"
    };

    private string? trialHistoryProject;

    private FrameworkElement ProjectHistory(UnityProject project)
    {
        var panel = new StackPanel { Spacing = 12 };
        var body = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
        int selected = trialHistoryProject == project.Id ? 1 : 0;
        SelectorBar? tabs = null;
        bool initial = true;
        void Show(int choice)
        {
            if (!initial && panel.IsLoaded) RememberProjectStep();
            trialHistoryProject = choice == 1 ? project.Id : null;
            body.Content = choice == 1
                ? new TrialHistoryView(this, project, Host, tabs!).Build()
                : StandardHistory(project, initial ? () => tabs!.SelectedItem = tabs.Items[1] : null);
            initial = false;
        }
        tabs = LibraryPages.Choices("改変履歴の保存先", ["通常版の履歴", "試用版の履歴"], selected, Show);
        panel.Children.Add(tabs);
        panel.Children.Add(body);
        Show(selected);
        return panel;
    }

    private FrameworkElement StandardHistory(UnityProject project, Action? showTrial)
    {
        var owner = client;
        var panel = new StackPanel { Spacing = 12 };
        var summary = new StackPanel { Spacing = 5 };
        var entries = new StackPanel { Spacing = 8 };
        var reload = new Button { Content = "読み直す" };
        panel.Children.Add(LibraryPages.Band(Paragraph("改変履歴", 17), reload, 240));
        panel.Children.Add(InspectorNote("通常版で保存した履歴は閲覧と比較のみできます。この履歴の復元・保護・設定変更は通常版で行ってください。"));
        panel.Children.Add(summary);
        var status = InspectorNote("");
        panel.Children.Add(status);
        panel.Children.Add(entries);
        bool backups = false;
        string snapshot = "";
        var loaded = new List<JsonElement>();
        var expansion = new HistoryExpansion();
        int shown = 0;
        int revision = 0;
        reload.Click += async (_, _) => await Read(false);

        void Overview(JsonElement info)
        {
            var label = info.Text("state") switch
            {
                "active" => "通常版で記録対象に登録済み",
                "paused" => "通常版で記録を一時停止中",
                "initializing" => "初回の履歴を作成中です。通常版で完了を確認してください。",
                "needs_relink" => "再紐付け待ちです。通常版でプロジェクトと保存先を確認してください。",
                _ => "このプロジェクトの記録はまだ始まっていません。通常版の「設定」→「Unity」で改変履歴を有効にして、このプロジェクトで記録を開始できます。"
            };
            summary.Children.Add(Paragraph(label));
            var dates = new List<string>();
            if (info.Text("lastCapturedAt") is { Length: > 0 } capture) dates.Add("最終記録　" + HistoryTime(capture));
            if (info.Text("lastBackupAt") is { Length: > 0 } backup) dates.Add("最終バックアップ　" + HistoryTime(backup));
            if (dates.Count > 0) summary.Children.Add(InspectorNote(string.Join("　　", dates)));
            if (info.Flag("recoveryPending")) summary.Children.Add(Paragraph("前回の作業中バックアップを通常版で確認してください。"));
            if (info.Flag("captureWarning")) summary.Children.Add(Paragraph("記録に関する注意があります。通常版で詳細を確認してください。"));
            if (info.Number("unresolved") > 0)
                summary.Children.Add(Paragraph($"結果が未確認のパッケージ導入が {info.Number("unresolved")} 件あります。通常版で確認してください。"));
            if (info.TryGetProperty("unresolved", out var pending) && pending.ValueKind == JsonValueKind.Null)
                summary.Children.Add(InspectorNote("パッケージ導入の記録を確認できません。"));
            if (info.Text("warning") is { Length: > 0 } note) summary.Children.Add(Paragraph(note));
        }

        async Task Read(bool append)
        {
            int ticket = ++revision;
            bool Active() => panel.IsLoaded && owner == client && ticket == revision;
            if (!Active()) return;
            reload.IsEnabled = false;
            if (!append)
            {
                summary.Children.Clear();
                entries.Children.Clear();
                loaded.Clear();
                expansion = new HistoryExpansion();
                shown = 0;
            }
            else entries.Children.RemoveAt(entries.Children.Count - 1);
            status.Text = "履歴を確認しています…";
            status.Visibility = Visibility.Visible;
            try
            {
                var info = await Host.Send(new JsonObject
                {
                    ["op"] = "projectHistory", ["id"] = project.Id, ["backups"] = backups, ["offset"] = shown
                });
                if (!Active()) return;
                status.Visibility = Visibility.Collapsed;
                if (!info.TryGetProperty("timeline", out var timeline))
                {
                    summary.Children.Clear();
                    entries.Children.Clear();
                    Overview(info);
                    // On first entry only, prefer the existing trial history over
                    // an empty tab. Never override a manual switch or a registry error.
                    if (showTrial != null && ticket == 1 && info.Text("state") == "untracked" &&
                        info.Text("warning") == "" && DesktopHost.IsTrial)
                    {
                        try
                        {
                            var trial = await Host.Send(new JsonObject
                            {
                                ["op"] = "projectHistory", ["trialHistory"] = true, ["id"] = project.Id,
                                ["backups"] = false, ["offset"] = 0
                            });
                            if (Active() && trial.Flag("trialHistory") && trial.TryGetProperty("timeline", out _) &&
                                trial.Text("state") is "active" or "paused") showTrial();
                        }
                        catch (InvalidOperationException) { /* The trial tab reports its own error when opened. */ }
                    }
                    return;
                }
                if (append && snapshot != timeline.Text("revision"))
                {
                    await Read(false);
                    return;
                }
                if (!append)
                {
                    snapshot = timeline.Text("revision");
                    Overview(info);
                    string[] labels = [$"改変履歴　{timeline.Number("history")}", $"作業中のバックアップ　{timeline.Number("backups")}"];
                    summary.Children.Add(LibraryPages.Choices("履歴の種類", labels, backups ? 1 : 0, choice =>
                    {
                        backups = choice == 1;
                        _ = Read(false);
                    }));
                    summary.Children.Add(InspectorNote("新しい世代から表示しています。ファイルの有無と復元可否は未検証です。"));
                }
                foreach (var point in timeline.Rows("points"))
                {
                    loaded.Add(point);
                    var detail = $"世代 {point.Number("generation")}　{HistoryReason(point)}" + (point.Flag("protected") ? "　保護中" : "");
                    entries.Children.Add(ImportDivider());
                    var text = new StackPanel { Spacing = 3 };
                    text.Children.Add(Paragraph(HistoryTime(point.Text("at"))));
                    text.Children.Add(InspectorNote(detail));
                    if (point.Flag("older"))
                    {
                        var row = new StackPanel();
                        var compare = expansion.Attach(row, point, details =>
                            CompareHistory(project, snapshot, backups, point, loaded.ToArray(), inline: details));
                        row.Children.Add(LibraryPages.Band(text, compare, 360));
                        entries.Children.Add(row);
                    }
                    else entries.Children.Add(text);
                    shown++;
                }
                if (shown == 0)
                    entries.Children.Add(InspectorNote(backups ? "作業中のバックアップはありません。" : "改変履歴はありません。"));
                else if (shown < timeline.Number(backups ? "backups" : "history"))
                    entries.Children.Add(LiveButton("もっと読む", () => _ = Read(true)));
            }
            catch (Exception error)
            {
                if (Active()) status.Text = error is InvalidOperationException ? error.Message : "改変履歴を確認できません。読み直してください。";
            }
            finally { if (Active()) reload.IsEnabled = true; }
        }

        panel.Loaded += async (_, _) =>
        {
            await Read(false);
            RestoreLoadedPageOffset(panel);
        };
        panel.Unloaded += (_, _) => revision++;
        return panel;
    }
}
