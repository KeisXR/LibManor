using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private void UpdateHistoryEntry(bool enabled)
    {
        if (!IsTrial || client.Host == null || workspace.State.TrialHistoryEnabled == enabled) return;
        workspace.State.TrialHistoryEnabled = enabled;
        shownLibrary = null;
        Navigation();
    }

    private FrameworkElement HistoryOverview()
    {
        var owner = client;
        var host = Host;
        var state = workspace.State;
        var page = new Grid { RowSpacing = 12 };
        page.RowDefinitions.Add(new() { Height = GridLength.Auto });
        page.RowDefinitions.Add(new() { Height = new GridLength(1, GridUnitType.Star) });
        var actions = new CommandStrip { Spacing = 6 };
        var reload = Operation("読み直す", () => DetectProjects(announce: false));
        var choose = new Button { Content = "別のフォルダを選ぶ…", IsEnabled = false };
        choose.Click += (_, _) => LiveWork("別のフォルダを選ぶ…", async () =>
        {
            if (await PickImportPath(true) is { Length: > 0 } path && Current()) await OpenFolder(path);
        });
        actions.Children.Add(choose);
        actions.Children.Add(reload);
        actions.Children.Add(LiveButton("バックアップ先と設定", () => Navigate(new(Screen.Settings, "unity-history"))));
        page.Children.Add(LibraryPages.Band(Heading("改変履歴", 28), actions, 760));
        var body = new StackPanel { Spacing = 10 };
        var status = Paragraph("プロジェクトの記録状態を確認しています…");
        AutomationProperties.SetLiveSetting(status, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        body.Children.Add(status);
        var outside = new StackPanel { Spacing = 6, Visibility = Visibility.Collapsed };
        body.Children.Add(outside);
        var rows = new StackPanel { Spacing = 6 };
        body.Children.Add(rows);
        var folder = new TextBox { PlaceholderText = @"例: D:\Projects\MyAvatar" };
        AutomationProperties.SetName(folder, "履歴を開始するプロジェクトのフォルダパス");
        var openFolder = Operation("このフォルダの履歴画面を開く", () => OpenFolder(folder.Text));
        var root = InspectorNote("");
        var manual = new StackPanel { Spacing = 6 };
        manual.Children.Add(root);
        manual.Children.Add(InspectorNote("Assets と ProjectSettings を含む Unity プロジェクトの絶対パスを入力してください。"));
        manual.Children.Add(LibraryPages.Band(folder, openFolder, 510));
        var paths = new Expander { Header = "フォルダをパスで指定・保存先を確認", Content = manual,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            Visibility = Visibility.Collapsed };
        body.Children.Add(paths);
        var scroll = new ScrollViewer { Content = body, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        Grid.SetRow(scroll, 1);
        page.Children.Add(scroll);
        int generation = 0, notification = 0;
        void Rescue(HistoryStoreTarget? target) => OpenRecovery(target, async () => await Read());
        actions.Children.Add(LiveButton("保存済み履歴を救出…", () => Rescue(null)));
        bool Current() => page.IsLoaded && client == owner && owner.Host == host &&
            workspace.State == state && route.Kind == Screen.History;
        async Task OpenFolder(string input)
        {
            if (!Current() || !choose.IsEnabled) return;
            var path = LocalImportPath(input);
            if (path.Replace('/', '\\').Split('\\').Any(segment => segment is "." or ".."))
                throw new InvalidOperationException("「.」「..」を含まない絶対パスを入力してください。");
            var existing = ProjectBrowseModel.HistoryFolder(state.Projects, path);
            if (existing != null)
            {
                await OpenTrialHistory(existing.Id);
                return;
            }
            if (!await ConfirmLive("試用版のプロジェクト一覧に追加しますか？",
                HistoryPath(path) + "\n\n非表示の場合は一覧に戻します。プロジェクト内のファイルは変更しません。" +
                "記録方法と保存先は次の画面で確認できます。", "追加して履歴を開く") || !Current() || !choose.IsEnabled) return;
            var listing = ProjectListing.Read(await host.Send(new JsonObject { ["op"] = "projectAdd", ["path"] = path }));
            if (client != owner || owner.Host != host) return;
            var source = route;
            bool resume = Current();
            await UpdateProjects(listing);
            if (!resume || route != source || client != owner || owner.Host != host || !workspace.State.TrialHistoryEnabled) return;
            var added = ProjectBrowseModel.HistoryFolder(workspace.State.Projects, path)
                ?? throw new InvalidOperationException("追加したプロジェクトを一覧で確認してください。");
            await OpenTrialHistory(added.Id);
        }
        async Task Toggle(ProjectBrowseModel.HistoryRow row, Func<bool> active)
        {
            if (!active() || row.Summary is not { } summary) return;
            bool pause = row.Rank == 2;
            string label = pause ? "一時停止" : "再開";
            string effect = pause ? "保存済みの記録はそのまま残ります。" :
                summary.Automatic ? "このプロジェクトの自動記録も再開します。" : "手動での記録を再開します。";
            if (!await ConfirmLive($"「{row.Project.Name}」の記録を{label}しますか？",
                HistoryPath(row.Project.ProjectFolder) + "\n\n" + effect, label)) return;
            if (!active()) return;
            try
            {
                var latest = await host.Send(new JsonObject { ["op"] = "historyWork", ["id"] = row.Project.Id, ["action"] = "status" });
                if (!active()) return;
                if (!summary.Matches(latest, pause))
                    throw new InvalidOperationException("記録状態が変わりました。一覧で確認してください。");
                await host.Send(new JsonObject { ["op"] = "historyWork", ["id"] = row.Project.Id,
                    ["action"] = pause ? "pause" : "resumeRecording", ["confirmed"] = true });
                if (Current()) LiveMessage($"「{row.Project.Name}」の記録を{label}しました。");
            }
            finally { if (active()) await Read(); }
        }
        async Task ReadOutside(System.Text.Json.JsonElement[] registrations, Func<bool> active)
        {
            if (!active()) return;
            var progress = InspectorNote("一覧外の履歴を確認しています…");
            outside.Children.Add(progress);
            outside.Visibility = Visibility.Visible;
            var dispatcher = page.DispatcherQueue;
            void Report(string job, int done, int total, string phase)
            {
                if (job != "local-history-recovery-stores" || phase != "running" || total <= 0) return;
                dispatcher.TryEnqueue(() =>
                {
                    if (active()) progress.Text = $"一覧外の履歴を確認しています…　{done:N0} / {total:N0}";
                });
            }
            host.Progress += Report;
            try
            {
                var reply = await host.Send(new JsonObject { ["op"] = "historyRecovery", ["action"] = "stores" });
                if (!active()) return;
                outside.Children.Clear();
                var extras = HistoryStoreTarget.Outside(registrations, reply.Rows("stores")).ToArray();
                if (extras.Length > 0)
                {
                    outside.Children.Add(Heading($"移動済み・一覧外の履歴　{extras.Length:N0} 件", 17));
                    foreach (var (target, store) in extras)
                    {
                        var name = InspectionDisplay.Label(store.Text("displayName"));
                        var label = new StackPanel { Spacing = 3 };
                        label.Children.Add(Paragraph(name, 16));
                        label.Children.Add(InspectorNote($"履歴 {store.Number("livePoints"):N0} 件　作業中バックアップ {store.Number("workingBackups"):N0} 件"));
                        if (store.Text("sourcePath") is { Length: > 0 } source)
                            label.Children.Add(InspectorNote("記録時　" + HistoryPath(source)));
                        label.Children.Add(InspectorNote("保存先　" + HistoryPath(target.StorePath)));
                        var open = LiveButton("履歴を開く・救出", () => { if (active()) Rescue(target); });
                        AutomationProperties.SetName(open, name + "　履歴を開く・救出");
                        outside.Children.Add(Card(label, open));
                    }
                }
                if (reply.Rows("unreadableStores") is { Length: > 0 } failures)
                {
                    var details = new StackPanel { Spacing = 6 };
                    foreach (var failed in failures)
                        details.Children.Add(Paragraph(HistoryPath(failed.Text("storePath")) + "\n" + failed.Text("error"), 13));
                    outside.Children.Add(new Expander { Header = $"読み込めない履歴　{failures.Length:N0} 件", Content = details,
                        HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch });
                }
                if (outside.Children.Count == 0) outside.Visibility = Visibility.Collapsed;
                else outside.Children.Add(Heading("プロジェクト一覧", 17));
            }
            catch (Exception ex)
            {
                if (!active()) return;
                outside.Children.Clear();
                outside.Children.Add(InspectorNote("一覧外の履歴を確認できません。" +
                    (ex is InvalidOperationException ? ex.Message : "「保存済み履歴を救出…」から保存先を確認してください。")));
            }
            finally { host.Progress -= Report; }
        }
        static Border Card(FrameworkElement label, FrameworkElement commands) =>
            new() { Child = LibraryPages.Band(label, commands, 540),
                Padding = new Thickness(14, 10, 14, 10), CornerRadius = new CornerRadius(8),
                BorderThickness = new Thickness(1),
                BorderBrush = (Microsoft.UI.Xaml.Media.Brush)Application.Current.Resources["RuleBrush"] };
        async Task Read()
        {
            if (!Current() || InRecovery) return;
            int ticket = ++generation;
            bool Active() => Current() && !InRecovery && ticket == generation;
            outside.Visibility = Visibility.Collapsed;
            outside.Children.Clear();
            reload.IsEnabled = choose.IsEnabled = openFolder.IsEnabled = false;
            try
            {
                var info = await host.Send(new JsonObject { ["op"] = "historyWork", ["action"] = "overview" });
                if (!Active()) return;
                rows.Children.Clear();
                paths.Visibility = Visibility.Collapsed;
                bool enabled = info.Flag("supported") && info.Flag("enabled");
                UpdateHistoryEntry(enabled);
                if (!enabled)
                {
                    status.Text = "試用版の改変履歴はオフです。「バックアップ先と設定」で確認できます。";
                    return;
                }
                if (info.Text("locationError") is { Length: > 0 } error)
                {
                    status.Text = error;
                    return;
                }
                if (info.Text("registryError") is { Length: > 0 } issue)
                {
                    status.Text = RegistryMessage(issue);
                    return;
                }
                if (!info.TryGetProperty("projects", out var list) || list.ValueKind != System.Text.Json.JsonValueKind.Array)
                {
                    status.Text = "記録状態を取得できません。読み直してください。";
                    return;
                }
                root.Text = "既定の保存先　" + HistoryPath(info.Text("historyRoot"));
                paths.Visibility = Visibility.Visible;
                choose.IsEnabled = openFolder.IsEnabled = true;
                if (info.Rows("unavailableRoots").Length > 0)
                    rows.Children.Add(InspectorNote("接続できない保存先があります。「バックアップ先と設定」で確認してください。"));
                if (info.Rows("movedProjects") is { Length: > 0 } moved)
                    rows.Children.Add(MovedProjectHistory(moved, Active, Read));
                var projects = ProjectBrowseModel.HistoryRows(state.Projects, info);
                var counts = projects.GroupBy(row => row.Status).Select(group => $"{group.Key} {group.Count():N0} 件");
                status.Text = $"プロジェクト {projects.Length:N0} 件　" + string.Join("　", counts);
                if (projects.Length == 0)
                {
                    rows.Children.Add(InspectorNote("「別のフォルダを選ぶ…」から Unity プロジェクトを追加して記録を始められます。"));
                    rows.Children.Add(LiveButton("プロジェクト一覧を開く", () => Navigate(new(Screen.Projects))));
                }
                foreach (var row in projects)
                {
                    var project = row.Project;
                    var label = new StackPanel { Spacing = 3 };
                    label.Children.Add(Paragraph(InspectionDisplay.Label(project.Name), 16));
                    label.Children.Add(InspectorNote(row.Status + (row.Mode == "" ? "" : "　" + row.Mode) +
                        (project.Version == "" ? "" : "　Unity " + project.Version) +
                        (project.Running == "open" ? "　Unity 起動中" : "")));
                    var commands = new CommandStrip { Spacing = 6 };
                    if (row.Summary is { } summary)
                    {
                        string detail = summary.History is uint history && summary.Backups is uint backups
                            ? $"履歴 {history:N0} 件　作業中バックアップ {backups:N0} 件" : "履歴件数を確認できません";
                        if (summary.Captured.Length > 0)
                            detail += "　最終記録　" + HistoryTime(summary.Captured) +
                                (summary.Reason.Length > 0 ? "（" + HistoryReason(summary.Reason) + "）" : "");
                        label.Children.Add(InspectorNote(detail));
                        if (summary.Unresolved is > 0)
                            label.Children.Add(Paragraph($"導入の完了を確認できない記録が {summary.Unresolved:N0} 件あります。履歴で導入前の状態を確認してください。"));
                        else if (summary.Unresolved == null)
                            label.Children.Add(InspectorNote("導入の記録を照合できません。改変履歴で確認してください。"));
                        if (summary.Warning)
                            label.Children.Add(InspectorNote("記録またはバックアップに注意事項があります。改変履歴で確認してください。"));
                        if (summary.LocationKey.Length > 0)
                        {
                            var toggle = Operation(row.Rank == 2 ? "一時停止" : "再開", () => Toggle(row, Active));
                            AutomationProperties.SetName(toggle, project.Name + "　" + toggle.Content);
                            commands.Children.Add(toggle);
                        }
                    }
                    if (project.ProjectFolder.Length > 0) label.Children.Add(InspectorNote(HistoryPath(project.ProjectFolder)));
                    if (row.Store.Length > 0) label.Children.Add(InspectorNote("保存先　" + HistoryPath(row.Store)));
                    var open = row.CanOpen
                        ? Operation(row.Rank == 4 ? "記録方法を確認" : "改変履歴を開く",
                            () => Active() ? OpenTrialHistory(project.Id) : Task.CompletedTask)
                        : LiveButton("プロジェクト一覧", () => Navigate(new(Screen.Projects)));
                    AutomationProperties.SetName(open, project.Name + "　" + open.Content);
                    commands.Children.Add(open);
                    rows.Children.Add(Card(label, commands));
                }
                await ReadOutside(info.Rows("projects"), Active);
            }
            catch (Exception ex)
            {
                if (!Active()) return;
                rows.Children.Clear();
                status.Text = ex is InvalidOperationException ? ex.Message : "改変履歴を確認できません。読み直してください。";
            }
            finally
            {
                if (Active()) { reload.IsEnabled = true; RestoreLoadedPageOffset(page); }
            }
        }
        var queue = DispatcherQueue;
        void Changed() => queue.TryEnqueue(async () =>
        {
            if (!Current()) return;
            int ticket = ++notification;
            await Task.Delay(450);
            if (Current() && ticket == notification) await Read();
        });
        page.Loaded += async (_, _) =>
        {
            if (!state.TrialHistoryEnabled)
            {
                status.Text = "試用版の改変履歴はオフです。「バックアップ先と設定」で確認できます。";
                return;
            }
            if (projectSource != owner)
            {
                status.Text = "プロジェクトを検出しています。一覧が表示されない場合は「読み直す」を押してください。";
                return;
            }
            host.HistoryChanged += Changed;
            await Read();
        };
        page.Unloaded += (_, _) => { host.HistoryChanged -= Changed; generation++; notification++; };
        return state.TrialHistoryEnabled && projectSource != owner ? DetectOnArrival(page) : page;
    }
}
