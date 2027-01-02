using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // One open comparison per list, just like the timeline's diffId. Each
    // opening owns a fresh panel so a late response cannot refill a new row.
    private sealed class HistoryExpansion
    {
        private Action? close;

        internal Button Attach(StackPanel row, JsonElement point, Func<StackPanel, Task> load)
        {
            var button = new Button();
            StackPanel? current = null;
            void Label(string label)
            {
                button.Content = label;
                AutomationProperties.SetName(button, $"世代 {point.Number("generation")} の{label}");
            }
            void Close()
            {
                if (current == null) return;
                row.Children.Remove(current);
                current = null;
                close = null;
                Label("変更点を見る");
            }
            Label("変更点を見る");
            button.Click += (_, _) =>
            {
                bool collapse = current != null;
                close?.Invoke();
                if (collapse) return;
                var details = new StackPanel { Spacing = 8, Margin = new Thickness(0, 8, 0, 0) };
                close = Close;
                current = details;
                Label("変更点を閉じる");
                details.Children.Add(InspectorNote("前回からの変更を確認中…"));
                async void Open(object sender, RoutedEventArgs args)
                {
                    details.Loaded -= Open;
                    if (current != details || !row.IsLoaded) return;
                    try { await load(details); }
                    catch (Exception error)
                    {
                        if (current != details || !row.IsLoaded) return;
                        details.Children.Clear();
                        details.Children.Add(InspectorNote(error is InvalidOperationException ? error.Message : "変更点を確認できませんでした。"));
                    }
                    // A row near the bottom otherwise opens entirely below the viewport.
                    row.DispatcherQueue.TryEnqueue(() =>
                    {
                        if (current != details || !row.IsLoaded) return;
                        row.UpdateLayout();
                        row.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
                    });
                }
                details.Loaded += Open;
                row.Children.Add(details);
            };
            return button;
        }
    }

    private async Task CompareHistory(UnityProject project, string snapshot, bool backups,
        JsonElement point, JsonElement[] loaded, bool trialHistory = false, StackPanel? inline = null,
        TrialHistoryView? trial = null)
    {
        var owner = client;
        long current = point.Number("generation");
        var others = loaded.Where(p => p.Number("generation") != current).ToArray();
        var picker = new ComboBox
        {
            Header = $"世代 {current} と比較する時点", HorizontalAlignment = HorizontalAlignment.Stretch
        };
        picker.Items.Add(backups ? "直前の世代（通常の履歴を含む）" : "直前の改変履歴");
        foreach (var item in others)
            picker.Items.Add($"世代 {item.Number("generation")}　{HistoryTime(item.Text(trialHistory ? "capturedAt" : "at"))}");
        picker.SelectedIndex = 0;
        var content = new StackPanel { Spacing = 10 };
        var message = InspectorNote("変更点を確認しています…");
        ScrollViewer? scroll = null;
        var body = inline ?? new StackPanel { Spacing = 10, MinWidth = Math.Clamp(ActualWidth - 120, 280, 410) };
        body.Children.Clear();
        body.Children.Add(picker);
        body.Children.Add(message);
        int revision = 0;
        async Task Load()
        {
            int choice = picker.SelectedIndex;
            if (choice < 0) return;
            int ticket = ++revision;
            bool Active() => ticket == revision && client == owner && (inline == null || inline.IsLoaded);
            picker.IsEnabled = false;
            content.Children.Clear();
            scroll?.ChangeView(null, 0, null, true);
            message.Text = "変更点を確認しています…";
            var request = new JsonObject { ["revision"] = snapshot, ["to"] = current };
            if (choice > 0)
            {
                long other = others[choice - 1].Number("generation");
                request["from"] = Math.Min(other, current);
                request["to"] = Math.Max(other, current);
            }
            try
            {
                var info = await Host.Send(new JsonObject
                {
                    ["op"] = "projectHistory", ["id"] = project.Id, ["backups"] = backups, ["compare"] = request,
                    ["trialHistory"] = trialHistory
                });
                if (!Active()) return;
                if (info.Flag("trialHistory") != trialHistory)
                {
                    message.Text = "履歴の保存先を確認できません。履歴を読み直してください。";
                    return;
                }
                if (!info.TryGetProperty("timeline", out var timeline) || !timeline.TryGetProperty("comparison", out var data))
                {
                    message.Text = info.Text("warning") is { Length: > 0 } reason
                        ? reason : "履歴を読み直してから、比較する世代を選び直してください。";
                    return;
                }
                message.Text = $"世代 {data.Number("from")}　{HistoryTime(data.Text("fromAt"))} から\n" +
                    $"世代 {data.Number("to")}　{HistoryTime(data.Text("toAt"))} まで";
                HistoryChanges(content, data);
                if (trialHistory && trial != null)
                    await trial.ShowSummary(content, snapshot, backups, data, loaded, inline != null, Active);
            }
            catch (Exception ex)
            {
                if (Active()) message.Text = ex is InvalidOperationException ? ex.Message : "変更点を確認できませんでした。";
            }
            finally { if (Active()) picker.IsEnabled = true; }
        }
        picker.SelectionChanged += async (_, _) => await Load();
        if (inline != null)
        {
            body.Children.Add(content);
            inline.Unloaded += (_, _) => revision++;
            await Load();
            return;
        }
        // Photo actions have no list row to expand.
        scroll = new ScrollViewer { Content = content, MaxHeight = Math.Clamp(ActualHeight - 350, 160, 490) };
        body.Children.Add(scroll);
        var dialog = new ContentDialog
        {
            Title = "変更点を見る", Content = body, XamlRoot = XamlRoot, CloseButtonText = "閉じる"
        };
        dialog.Opened += async (_, _) => await Load();
        try { await dialog.ShowAsync(); }
        finally { revision++; }
    }

    private sealed record HistoryFile(string Path, string Kind);
    private void HistoryChanges(StackPanel content, JsonElement diff)
    {
        long added = diff.Number("added"), changed = diff.Number("changed"), deleted = diff.Number("deleted");
        long total = added + changed + deleted;
        content.Children.Add(InspectorHeading($"追加 {added:N0}　変更 {changed:N0}　削除 {deleted:N0}", 16));
        content.Children.Add(InspectorNote("保存時のファイルの索引を比較しています。復元できるかどうかは未検証です。"));
        if (total == 0)
        {
            content.Children.Add(Paragraph("ファイルの変更はありません。"));
            return;
        }
        content.Children.Add(Paragraph($"Assets {diff.Number("assets"):N0}　Packages {diff.Number("packages"):N0}　ProjectSettings {diff.Number("settings"):N0}", 13));
        var details = new StackPanel { Spacing = 8 };
        var files = SavedDetails($"ファイルの詳細（{total:N0} 件）", details);
        content.Children.Add(files);
        files.Expanding += (_, _) =>
        {
            if (details.Children.Count == 0) HistoryFileDetails(details, diff, total);
            // Reveal the filters and first result, even for a hundred-file page.
            files.DispatcherQueue.TryEnqueue(() =>
            {
                if (!files.IsLoaded || !files.IsExpanded) return;
                files.UpdateLayout();
                files.StartBringIntoView(new BringIntoViewOptions
                {
                    AnimationDesired = false,
                    TargetRect = new Windows.Foundation.Rect(0, 0, files.ActualWidth, Math.Min(275, files.ActualHeight))
                });
            });
        };
    }

    private void HistoryFileDetails(StackPanel content, JsonElement diff, long total)
    {
        var rows = diff.Rows("entries").Select(e => new HistoryFile(e.Text("path"), e.Text("change")))
            .OrderBy(e => e.Path, StringComparer.OrdinalIgnoreCase).ToArray();
        if (rows.Length < total)
            content.Children.Add(Paragraph($"変更が多いため、明細と絞り込みは全 {total:N0} 件のうち {rows.Length:N0} 件が対象です。"));
        var search = new TextBox { PlaceholderText = "ファイル名・フォルダー名で絞り込み" };
        AutomationProperties.SetName(search, "変更したファイルを絞り込み");
        var kind = new ComboBox { ItemsSource = new[] { "すべて", "追加", "変更", "削除" }, SelectedIndex = 0, MinWidth = 100 };
        AutomationProperties.SetName(kind, "変更の種類");
        var exclude = new CheckBox { Content = ".meta を除く" };
        var count = InspectorNote("");
        var list = new StackPanel { Spacing = 6 };
        bool folders = false;
        void Render()
        {
            string query = search.Text.Trim();
            string type = kind.SelectedIndex switch { 1 => "added", 2 => "changed", 3 => "deleted", _ => "" };
            var filtered = rows.Where(e => (type == "" || e.Kind == type)
                && (exclude.IsChecked != true || !e.Path.EndsWith(".meta", StringComparison.OrdinalIgnoreCase))
                && e.Path.Contains(query, StringComparison.OrdinalIgnoreCase)).ToArray();
            count.Text = filtered.Length == 0 ? "該当するファイルはありません。" : $"ファイルの詳細　{filtered.Length:N0} 件";
            list.Children.Clear();
            HistoryFiles(list, filtered, folders, 0);
        }
        content.Children.Add(LibraryPages.Band(search, kind, 325));
        var modes = LibraryPages.Choices("ファイルの表示", ["一覧", "ツリー"], 0, i => { folders = i == 1; Render(); });
        content.Children.Add(LibraryPages.Band(modes, exclude, 330));
        content.Children.Add(count);
        content.Children.Add(list);
        kind.SelectionChanged += (_, _) => Render();
        exclude.Click += (_, _) => Render();
        int revision = 0;
        search.TextChanged += async (_, _) =>
        {
            int ticket = ++revision;
            await Task.Delay(160);
            if (ticket == revision && search.IsLoaded) Render();
        };
        Render();
    }

    private void HistoryFiles(StackPanel list, HistoryFile[] rows, bool folders, int start)
    {
        // Use lazy folder expansion, with paging even in a single large folder.
        // Deep paths remain readable as a relative path after the third level.
        var groups = rows.GroupBy(e =>
        {
            int slash = folders ? e.Path.IndexOf('/', start) : -1;
            return slash < 0 ? e.Path[start..] : e.Path[start..(slash + 1)];
        }).ToArray();
        int shown = 0;
        void More()
        {
            int end = Math.Min(groups.Length, shown + 100);
            for (; shown < end; shown++)
            {
                var group = groups[shown];
                if (group.Key.EndsWith("/", StringComparison.Ordinal))
                {
                    var children = new StackPanel { Spacing = 5 };
                    var branch = SavedDetails($"{group.Key}　{group.Count():N0} 件", children);
                    branch.Expanding += (_, _) =>
                    {
                        if (children.Children.Count == 0)
                            HistoryFiles(children, group.ToArray(), group.First().Path[..(start + group.Key.Length)].Count(c => c == '/') < 3, start + group.Key.Length);
                    };
                    list.Children.Add(branch);
                    continue;
                }
                var file = group.First();
                var label = file.Kind switch { "added" => "追加", "deleted" => "削除", _ => "変更" };
                var text = Paragraph($"{label}　{group.Key}", 13);
                text.IsTextSelectionEnabled = true;
                ToolTipService.SetToolTip(text, file.Path);
                list.Children.Add(text);
            }
            if (shown == groups.Length) return;
            var more = new Button { Content = $"さらに表示（残り {groups.Length - shown:N0} 件）" };
            more.Click += (_, _) => { list.Children.Remove(more); More(); };
            list.Children.Add(more);
        }
        More();
    }
}
