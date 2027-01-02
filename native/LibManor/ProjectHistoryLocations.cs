using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Parent is null for the current default, empty for the standard location.
    // Root is a preview for the user. Only the host decides which paths are safe.
    private sealed record HistoryLocation(string Root, string? Parent);
    private sealed record HistoryMove(string Id, string Name, string State, string Store, string Key);
    private static string HistoryPath(string path) => path.StartsWith(@"\\?\", StringComparison.Ordinal) ? path[4..] : path;
    private static string HistoryRootUnder(string parent) => Path.Combine(parent, "LibManor-Trial-History");
    private static bool SameHistoryPath(string a, string b)
    {
        static string Key(string path) => HistoryPath(path).Replace('/', '\\').TrimEnd('\\');
        return a != "" && b != "" && string.Equals(Key(a), Key(b), StringComparison.OrdinalIgnoreCase);
    }

    private static bool CanMoveHistory(JsonElement item) =>
        item.Text("state") is "active" or "paused" && item.Text("storePath") != "" && item.Text("locationKey") != "";

    private async Task<HistoryLocation?> ChooseHistoryLocation(string title, string current, string useDefault = "")
    {
        var form = new StackPanel { Spacing = 9, MinWidth = Math.Clamp(ActualWidth - 115, 260, 420) };
        if (current != "") form.Children.Add(Paragraph("現在のバックアップ先\n" + HistoryPath(current), 13));
        form.Children.Add(InspectorNote("Unity プロジェクトや他の履歴と重ならない、この PC の既存フォルダーを指定してください。その中に試用版専用のフォルダーを作ります。"));
        var input = new TextBox { Header = "親フォルダー", PlaceholderText = @"例　D:\バックアップ" };
        var browse = new Button { Content = "フォルダーを選択…" };
        var preview = Paragraph("", 13);
        form.Children.Add(input);
        form.Children.Add(browse);
        form.Children.Add(preview);
        var dialog = Prompt(title, new ScrollViewer
        {
            Content = form, MaxHeight = Math.Clamp(ActualHeight - 245, 165, 430)
        }, "この場所を選択", true);
        bool allowDefault = useDefault != "" && !SameHistoryPath(useDefault, current);
        if (allowDefault)
        {
            form.Children.Add(InspectorNote("既定のバックアップ先　" + HistoryPath(useDefault)));
            dialog.SecondaryButtonText = "既定先を使う";
        }
        HistoryLocation? selected = null;
        void Validate()
        {
            selected = null;
            dialog.IsPrimaryButtonEnabled = false;
            if (string.IsNullOrWhiteSpace(input.Text)) { preview.Text = ""; return; }
            try
            {
                string parent = LocalImportPath(input.Text).Replace('/', '\\');
                if (parent.Split('\\').Any(segment => segment is "." or ".."))
                    throw new InvalidOperationException("「.」や「..」を含まないフォルダーを指定してください。");
                string root = HistoryRootUnder(parent);
                if (SameHistoryPath(root, current)) throw new InvalidOperationException("現在と同じ保存先です。別のフォルダーを指定してください。");
                selected = new HistoryLocation(root, parent);
                preview.Text = "試用版のバックアップ先\n" + root;
                dialog.IsPrimaryButtonEnabled = true;
            }
            catch (InvalidOperationException error) { preview.Text = error.Message; }
        }
        input.TextChanged += (_, _) => Validate();
        browse.Click += async (_, _) =>
        {
            browse.IsEnabled = false;
            try
            {
                if (await PickImportPath(true) is { Length: > 0 } path) input.Text = path;
            }
            catch (Exception) { preview.Text = "フォルダーを選択できません。絶対パスを直接入力してください。"; }
            finally { browse.IsEnabled = true; }
        };
        Validate();
        var answer = await dialog.ShowAsync();
        if (answer == ContentDialogResult.Secondary && allowDefault) return new HistoryLocation(useDefault, null);
        return answer == ContentDialogResult.Primary ? selected : null;
    }

    private StackPanel HistoryLocationSettings(JsonElement info, Func<bool> current, Func<Task> read)
    {
        var panel = new StackPanel { Spacing = 6 };
        var host = Host;
        string root = info.Text("historyRoot"), standard = info.Text("standardRoot");
        bool enabled = info.Flag("enabled");
        panel.Children.Add(InspectorHeading("既定のバックアップ先"));
        panel.Children.Add(Paragraph(HistoryPath(root), 13));
        var offline = info.Rows("unavailableRoots").Select(path => HistoryPath(path.GetString() ?? "")).ToArray();
        if (offline.Length > 0)
        {
            panel.Children.Add(new InfoBar
            {
                IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Warning,
                Title = "確認できないバックアップ先があります",
                Message = "元のドライブを接続して、保存先を読み直してください。\n" + string.Join("\n", offline),
                ActionButton = LiveButton("読み直す", () => _ = read())
            });
        }
        panel.Children.Add(InspectorNote("新しく記録を始めるプロジェクトに使います。初回の記録前に個別の保存先も選べます。"));
        async Task Apply(HistoryLocation? location, bool changing)
        {
            if (!current() || host != client.Host || location == null || location.Root == "") return;
            try
            {
                var latest = await host.Send(new JsonObject { ["op"] = "historyWork", ["action"] = "settings" });
                if (!current() || host != client.Host) return;
                if (!latest.Flag("supported") || latest.Flag("enabled") != enabled || !SameHistoryPath(root, latest.Text("historyRoot")))
                    throw new InvalidOperationException("既定の保存先または記録設定が変更されました。もう一度選んでください。");
                var projects = enabled ? latest.Rows("projects") : Array.Empty<JsonElement>();
                var candidates = new List<HistoryMove>();
                int unavailable = 0;
                foreach (var item in projects)
                {
                    string id = item.Text("id");
                    if (!CanMoveHistory(item) || id == "") { unavailable++; continue; }
                    string store = HistoryPath(item.Text("storePath"));
                    if (!changing && item.Flag("atDefault") || SameHistoryPath(Path.GetDirectoryName(store) ?? "", location.Root)) continue;
                    candidates.Add(new HistoryMove(id, item.Text("name"), item.Text("state"), store, item.Text("locationKey")));
                }
                await MoveHistoryDialog(host, location, candidates, changing, false, current, unavailable, enabled);
            }
            finally { if (current()) await read(); }
        }
        var actions = new CommandStrip { Spacing = 6 };
        actions.Children.Add(Operation("既定の保存先を変更…", async () =>
            await Apply(await ChooseHistoryLocation("既定のバックアップ先を選択", root), true)));
        if (info.Text("defaultParent") != "" && standard != "")
            actions.Children.Add(Operation("標準に戻す", () => Apply(new HistoryLocation(standard, ""), true)));
        if (enabled && !offline.Any(path => SameHistoryPath(path, root)))
            actions.Children.Add(Operation("既存の履歴をまとめて移動…", () => Apply(new HistoryLocation(root, null), false)));
        panel.Children.Add(actions);
        if (!enabled) panel.Children.Add(InspectorNote("オフの間は既定先だけを変更できます。既存の履歴は移動しません。"));
        panel.Children.Add(ImportDivider());
        return panel;
    }

    private sealed partial class TrialHistoryView
    {
        private string? initialParent;
        private bool hasPendingExports;

        private void InitialLocation(JsonElement info)
        {
            string root = initialParent == null ? info.Text("historyRoot") : HistoryRootUnder(initialParent);
            var options = new CommandStrip { Spacing = 6 };
            options.Children.Add(Action("バックアップ先を変更…", async () =>
            {
                var selected = await page.ChooseHistoryLocation("このプロジェクトのバックアップ先を選択", root);
                if (Active && selected != null) initialParent = selected.Parent;
            }));
            if (initialParent != null)
                options.Children.Add(Action("既定に戻す", () => { initialParent = null; return Task.CompletedTask; }));
            var text = new StackPanel { Spacing = 4 };
            text.Children.Add(InspectorHeading(initialParent == null ? "既定のバックアップ先" : "このプロジェクトのバックアップ先"));
            text.Children.Add(Paragraph(HistoryPath(root), 13));
            // Keep this control available even if the preview's drive is offline.
            body.Children.Add(LibraryPages.Band(text, options, 615));
        }

        private string MoveRestriction(JsonElement info)
        {
            if (hasPendingExports) return "中断した復元があります。先に復元を再開するか、履歴の救出画面から取り消してください。";
            return CanMoveHistory(info) ? "" : "現在の保存先を確認できません。履歴を読み直してください。";
        }

        private async Task<bool> MoveProjectHistory(JsonElement info)
        {
            if (!Active || MoveRestriction(info) != "") return false;
            string store = HistoryPath(info.Text("storePath"));
            var place = await page.ChooseHistoryLocation("バックアップ先を選択", Path.GetDirectoryName(store) ?? "",
                info.Flag("atDefault") ? "" : info.Text("historyRoot"));
            if (!Active || place == null) return false;
            var target = new HistoryMove(project.Id, project.Name, info.Text("state"), store, info.Text("locationKey"));
            bool attempted = await page.MoveHistoryDialog(host, place, new[] { target }, false, true, () => Active);
            if (attempted && Active) await Read();
            return attempted;
        }
    }
}
