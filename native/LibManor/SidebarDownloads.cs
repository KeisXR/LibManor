using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed class DownloadEntry(DownloadIdentity target, string title, DownloadOutcome outcome)
    {
        public readonly DownloadIdentity Target = target;
        public string Id => Target.Id;
        public readonly string Title = title;
        public bool Previous, LibraryReread;
        public string File = "", Variation = "", Progress = "", Warning = "";
        public long Received, Total;
        public DownloadOutcome Outcome = outcome;
        public bool? Succeeded => Outcome switch
        {
            DownloadOutcome.Receiving or DownloadOutcome.Moving => null,
            DownloadOutcome.Done => true,
            _ => false
        };
        public string Status => Outcome switch
        {
            DownloadOutcome.Receiving => Progress == "" ? "ダウンロード中" : Progress,
            DownloadOutcome.Moving => "保存先に整理しています…",
            DownloadOutcome.Done => "完了",
            DownloadOutcome.Interrupted => "前回の受け取りが中断されました。ブラウザと整理待ちを確認してください。",
            DownloadOutcome.Placement => "整理の完了を確認できません。整理待ちと保存先を確認してください。",
            DownloadOutcome.Folder => "ライブラリの保存先を確認してください。",
            DownloadOutcome.Routing => "ダウンロードの自動整理をオンにしてください。",
            DownloadOutcome.Login => "ブラウザで BOOTH のログイン状態を確認してください。",
            DownloadOutcome.Age => "ブラウザで BOOTH の年齢確認を済ませてください。",
            DownloadOutcome.Gone => "BOOTH にこのファイルがありません。配布情報を読み直してください。",
            DownloadOutcome.Connection => "拡張機能との通信が中断されました。ブラウザで受け取り状況を確認してください。",
            DownloadOutcome.Changed => "配布情報が変わりました。ファイルを選び直してください。",
            DownloadOutcome.Cancelled => "ダウンロードを中止しました。",
            _ => "完了を確認できません。ブラウザと整理待ちを確認してください。"
        };

        public string DisplayStatus(bool listening) =>
            Outcome == DownloadOutcome.Interrupted && !listening
                ? "前回の受け取りが中断されました。ブラウザのダウンロード履歴と拡張機能の接続を確認してください。"
                : Status;

        public void Bind(JsonElement file)
        {
            File = file.Text("file");
            Variation = file.Text("variation");
        }
    }

    private readonly List<DownloadEntry> downloads = [];
    private FooterCommand? downloadCommand;
    private Flyout? downloadsFlyout;
    private Action? refreshDownloads;
    private Action<DownloadIdentity>? locateDownload;
    private Action? redrawDownloads;
    private TextBlock? activeDownloadStatus;
    private ProgressBar? activeDownloadProgress;
    private Action<AgentTransferSummary>? showAgentTransfers;

    private void UpdateDownloadCount()
    {
        RetireDownloadWarnings();
        CardDownloadsChanged?.Invoke();
        UpdateDownloadRail();
    }

    private void UpdateDownloadRail()
    {
        if (downloadCommand == null) return;
        var (downloadsButton, label, counter, downloadRailProgress) = downloadCommand;
        if (downloadsButton.ContextFlyout == null) downloadsButton.ContextFlyout = DownloadMenu();
        int failed = downloads.Count(e => e.Succeeded == false);
        var active = downloads.FirstOrDefault(e => e.Succeeded == null);
        var agents = client.Host?.AgentTransfers ?? default;
        showAgentTransfers?.Invoke(agents);
        int count = agents.Count + (active != null ? 1 : 0);
        var summary = count > 0 ? $"ダウンロード中 {count}件" : failed > 0 ? $"ダウンロード {failed}件失敗" :
            downloads.Count > 0 ? $"ダウンロード {downloads.Count}件完了" : "ダウンロード";
        // Progress can arrive several times a second. Don't replace the rail
        // content or its badge under the pointer for each byte count.
        if (label.Text != summary) label.Text = summary;
        var badge = compactGraphics == true ? (count > 0 ? count : failed) : 0;
        if (counter.Value != badge) counter.Value = badge;
        counter.Visibility = If(badge > 0);
        // Like overallDownload, only show a percentage if every size is known.
        bool known = (agents.Count == 0 || agents.Total > 0) && active is not { Total: 0 };
        downloadRailProgress.Visibility = If(count > 0);
        downloadRailProgress.IsIndeterminate = count > 0 && !known;
        downloadRailProgress.Maximum = known ? Math.Max(1, (double)agents.Total + (active?.Total ?? 0)) : 1;
        downloadRailProgress.Value = known ? (double)agents.Received + (active?.Received ?? 0) : 0;
        if (AutomationProperties.GetName(downloadsButton) != summary) AutomationProperties.SetName(downloadsButton, summary);
        var hint = compactGraphics == true ? summary : "ダウンロードの一覧を開く";
        if (ToolTipService.GetToolTip(downloadsButton) as string != hint) ToolTipService.SetToolTip(downloadsButton, hint);
    }

    private void SetDownloadProgress(DownloadEntry entry, string phase, string message, long received, long total)
    {
        if (phase == "moving" && entry.Outcome != DownloadOutcome.Moving)
        {
            entry.Outcome = DownloadOutcome.Moving;
            SaveDownloads();
        }
        entry.Total = phase == "moving" ? 0 : Math.Max(0, total);
        entry.Received = entry.Total > 0 ? Math.Clamp(received, 0, entry.Total) : Math.Max(0, received);
        entry.Progress = phase == "queued" ? "順番待ち" : entry.Received == 0 ? message :
            entry.Total > 0
                ? $"{FormatSize(entry.Received)} / {FormatSize(entry.Total)}（{Math.Floor(100d * entry.Received / entry.Total)}%）"
                : $"{FormatSize(entry.Received)} 受信";
        if (activeDownloadStatus != null) activeDownloadStatus.Text = entry.Status;
        if (activeDownloadProgress != null)
        {
            activeDownloadProgress.IsIndeterminate = entry.Total == 0;
            activeDownloadProgress.Maximum = Math.Max(entry.Total, 1);
            activeDownloadProgress.Value = entry.Total > 0 ? entry.Received : 0;
            AutomationProperties.SetName(activeDownloadProgress, entry.File + "　" + entry.Status);
        }
        UpdateDownloadCount();
    }

    private MenuFlyout DownloadMenu()
    {
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            var owner = client;
            if (downloadsFlyout is { } opened) ActionItem(menu, "ダウンロード一覧を閉じる", opened.Hide);
            else ActionItem(menu, "ダウンロード一覧を開く", ShowDownloads);
            menu.Items.Add(new MenuFlyoutSeparator());
            void Clear(bool succeeded)
            {
                if (owner != client) return;
                if (!ClearDownloadEntries(succeeded) && downloadsFlyout == null) ShowDownloads();
            }
            ActionItem(menu, "完了した項目を消す", () => Clear(true), downloads.Any(e => e.Succeeded == true));
            ActionItem(menu, "失敗した項目を消す", () => Clear(false), downloads.Any(e => e.Succeeded == false));
        };
        return menu;
    }

    // Only the journal changes. Never clear a receiving or moving entry, even
    // if the row's outcome changed while a context menu was showing.
    private bool ClearDownloadEntries(bool succeeded, DownloadEntry? single = null)
    {
        var previous = downloads.ToArray();
        if (downloads.RemoveAll(entry => entry.Succeeded == succeeded && (single == null || entry == single)) == 0)
            return true;
        bool written = SaveDownloads();
        if (!written)
        {
            downloads.Clear();
            downloads.AddRange(previous);
        }
        UpdateDownloadCount();
        if (downloads.Count == 0) downloadsFlyout?.Hide();
        else redrawDownloads?.Invoke();
        return written;
    }

    private async Task OpenSavedDownload(DownloadEntry entry, SavedDownload saved, bool unity)
    {
        var owner = Host;
        var files = await Request("files", entry.Id);
        if (owner != client.Host || !downloads.Contains(entry) || entry.Succeeded != true || entry.Target != saved.Target)
            throw new InvalidOperationException("ダウンロード履歴が変わりました。もう一度選び直してください。");
        JsonElement file;
        try { file = saved.Recheck(files.EnumerateArray(), unity); }
        catch (InvalidOperationException)
        {
            // The journal can still identify an edition after its local file
            // changes. Reopen that row, never replay the stale command.
            LiveMessage("版または保存状況が変わりました。履歴で現在のファイルを確認してください。",
                InfoBarSeverity.Warning, actions: [new("履歴で保存状況を確認", ReturnToDownload(entry.Target))]);
            return;
        }
        if (unity)
            await UnityImport(entry.Id, saved.Path, saved.Stamp, sourceLabel: entry.Title + "　" + SourceName(file),
                edition: FileEdition.From(entry.Title, file));
        else
            await owner.Send(new JsonObject { ["op"] = "local", ["id"] = entry.Id,
                ["path"] = saved.Path, ["stamp"] = saved.Stamp, ["reveal"] = true });
    }

    // A desktop notification can outlive its row or the active library.
    // Keep only the identity and owner, not a file path or permission to open it.
    private Action ReturnToDownload(DownloadIdentity target)
    {
        var owner = client.Host;
        return () =>
        {
            if (owner == null || owner != client.Host || !IsLoaded) return;
            if (!downloads.Any(d => d.Target == target))
            {
                LiveMessage("この項目はダウンロード履歴にありません。", InfoBarSeverity.Warning);
                return;
            }
            if (downloadsFlyout != null) locateDownload?.Invoke(target);
            else ShowDownloads(target);
        };
    }

    private void ShowDownloads() => ShowDownloads(null);

    private void ShowDownloads(DownloadIdentity? returnTo)
    {
        if (downloadCommand == null || downloadsFlyout != null) return;
        if (returnTo != null && !downloads.Any(d => d.Target == returnTo)) return;
        var downloadsButton = downloadCommand.Button;
        var host = client.Host;
        var saved = new Dictionary<DownloadEntry, SavedDownload>();
        var checkedRows = new HashSet<DownloadEntry>();
        int revision = 0;
        bool checking = false;
        var body = new StackPanel { Spacing = 6, Width = 318 };
        var flyout = new Flyout { Content = body, Placement = FlyoutPlacementMode.TopEdgeAlignedLeft };
        bool CurrentFlyout() => host != null && host == client.Host && downloadsFlyout == flyout && refreshDownloads == Refresh;
        AutomationProperties.SetName(body, "ダウンロード");
        var actions = new StackPanel { Spacing = 2 };
        var list = new StackPanel { Spacing = 2 };
        var finished = FileLink("完了した項目を消す", () => ClearEntries(true));
        var failed = FileLink("失敗した項目を消す", () => ClearEntries(false));
        void Compact(Button button)
        {
            button.FontSize = 12;
            button.MinHeight = 24;
            button.Padding = new(4, 2, 4, 2);
        }
        Compact(finished);
        Compact(failed);
        actions.Children.Add(finished);
        actions.Children.Add(failed);
        body.Children.Add(SearchLine(Heading("ダウンロード", 14), actions));
        var agentStatus = Paragraph("", 12);
        body.Children.Add(agentStatus);
        void ShowAgents(AgentTransferSummary summary)
        {
            agentStatus.Visibility = If(summary.Count > 0);
            if (summary.Count == 0) return;
            var parts = new List<string>();
            if (summary.Queued > 0) parts.Add($"順番待ち {summary.Queued}件");
            int receiving = summary.Count - summary.Queued - summary.Moving;
            if (receiving > 0)
            {
                string amount = summary.Total > 0 ? $"{FormatSize(summary.Received)} / {FormatSize(summary.Total)}" :
                    summary.Received > 0 ? FormatSize(summary.Received) : "";
                parts.Add($"受信中 {receiving}件 {amount}".TrimEnd());
            }
            if (summary.Moving > 0) parts.Add($"整理中 {summary.Moving}件");
            agentStatus.Text = "AI エージェント　" + string.Join("　", parts);
        }
        ShowAgents(host?.AgentTransfers ?? default);
        var scroll = new ScrollViewer
        {
            Content = list, MaxHeight = Math.Clamp(ActualHeight * 0.6 - 120, 140, 360),
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        body.Children.Add(scroll);
        var result = InspectorNote("");
        result.Visibility = Visibility.Collapsed;
        body.Children.Add(result);
        var links = new CommandStrip { Spacing = 4 };
        var check = FileLink("保存状況を再確認");
        check.Click += async (_, _) =>
        {
            if (!CurrentFlyout() || checking || busy) return;
            await CheckSaved(true);
        };
        ToolTipService.SetToolTip(check, "一覧のファイルが保存されているか確認します。再ダウンロードはしません。");
        links.Children.Add(check);
        links.Children.Add(FileLink("ファイルの保存状況", () =>
        {
            flyout.Hide();
            Navigate(new(Screen.Downloads));
        }));
        if (ExtensionEnabled)
            links.Children.Add(FileLink("整理待ちのダウンロード", () =>
            {
                flyout.Hide();
                LiveWork("整理待ちのダウンロード", StagedDownloads);
            }));
        else if (client.Host != null)
            links.Children.Add(FileLink("受信設定を開く", () =>
            {
                if (!CurrentFlyout()) return;
                flyout.Hide();
                ShowConnectionSettings();
            }));
        body.Children.Add(new Border { BorderBrush = SettingsBrush("RuleBrush"), BorderThickness = new(0, 1, 0, 0),
            Padding = new(0, 5, 0, 0), Child = links });

        void ClearEntries(bool succeeded, DownloadEntry? single = null)
        {
            if (host != client.Host || downloadsFlyout != flyout) return;
            ClearDownloadEntries(succeeded, single);
        }
        void DrawHeader()
        {
            check.Visibility = If(host != null && downloads.Any(e => e.Succeeded.HasValue));
            check.IsEnabled = !busy && !checking;
            result.Visibility = Visibility.Collapsed;
            finished.IsEnabled = downloads.Any(entry => entry.Succeeded == true);
            failed.Visibility = If(downloads.Any(entry => entry.Succeeded == false));
        }
        // A recheck replaces the row while the user can already Tab through
        // it. Match the command on that exact entry, never its button index.
        Action? RememberKeyboardAction(StackPanel? replaced)
        {
            if (returnTo != null || !scroll.IsLoaded || scroll.XamlRoot == null ||
                FocusManager.GetFocusedElement(scroll.XamlRoot) is not Button
                    { FocusState: FocusState.Keyboard, Content: string command, Parent: CommandStrip strip } button ||
                strip.Parent is not StackPanel { Tag: DownloadEntry entry } line ||
                line.Parent != list || replaced != null && line != replaced || !downloads.Contains(entry)) return null;
            var y = button.TransformToVisual(scroll).TransformPoint(default).Y;
            if (y >= scroll.ViewportHeight || y + button.ActualHeight <= 0) return null;
            return () =>
            {
                if (!CurrentFlyout() || returnTo != null || line.Parent == list) return;
                var current = list.Children.OfType<StackPanel>().FirstOrDefault(p => p.Tag == entry);
                var actions = current?.Children.OfType<CommandStrip>().FirstOrDefault();
                var next = actions?.Children.OfType<Button>().FirstOrDefault(b => b.Content as string == command);
                if (next is not { IsEnabled: true, Visibility: Visibility.Visible }) return;
                scroll.UpdateLayout();
                if (next.IsLoaded) next.Focus(FocusState.Keyboard);
            };
        }
        // A saved edition may gain or lose a whole line of shortcuts. Keep the
        // first surviving visible edition in place, not the old pixel offset.
        // Capture immediately before each change so scrolling during a slow
        // check wins over the position at which that check started.
        void KeepVisibleRow(Action change, StackPanel? replaced = null)
        {
            double Top(StackPanel panel) => panel.TransformToVisual(scroll).TransformPoint(default).Y;
            DownloadEntry? anchor = null;
            double y = 0;
            if (scroll.IsLoaded && scroll.VerticalOffset > 0 && returnTo == null &&
                (replaced == null || replaced.IsLoaded && Top(replaced) < 0))
            {
                foreach (var panel in list.Children.OfType<StackPanel>())
                {
                    if (!panel.IsLoaded || panel.Tag is not DownloadEntry entry || !downloads.Contains(entry)) continue;
                    y = Top(panel);
                    if (y >= scroll.ViewportHeight) break;
                    if (y + panel.ActualHeight <= 0) continue;
                    anchor = entry;
                    break;
                }
            }
            var restoreAction = RememberKeyboardAction(replaced);
            change();
            restoreAction?.Invoke();
            if (anchor == null) return;
            scroll.UpdateLayout();
            var current = list.Children.OfType<StackPanel>().FirstOrDefault(p => p.Tag == anchor);
            if (current is not { IsLoaded: true }) return;
            double delta = Top(current) - y;
            if (Math.Abs(delta) > 0.5)
                scroll.ChangeView(null, Math.Clamp(scroll.VerticalOffset + delta, 0, scroll.ScrollableHeight), null, true);
        }
        void RemoveClearedRows()
        {
            // A failed journal write restores the old entries and adds an error.
            if (downloadHistoryError || list.Children.FirstOrDefault() is not StackPanel { Tag: DownloadEntry })
            {
                Draw();
                return;
            }
            for (int i = list.Children.Count - 1; i >= 0; i--)
            {
                if (list.Children[i] is not StackPanel { Tag: DownloadEntry entry } || downloads.Contains(entry)) continue;
                checkedRows.Remove(entry);
                saved.Remove(entry);
                list.Children.RemoveAt(i);
            }
            if (list.Children.FirstOrDefault() is StackPanel first) first.BorderThickness = new(0);
            DrawHeader();
        }
        void Draw()
        {
            DrawHeader();
            list.Children.Clear();
            activeDownloadStatus = null;
            activeDownloadProgress = null;
            if (downloadHistoryError) list.Children.Add(Paragraph("履歴を読み書きできません。空き容量と権限を確認してください。", 13));
            if (downloads.Count == 0) list.Children.Add(Label("ダウンロード履歴はありません。"));
            foreach (var entry in downloads) list.Children.Add(BuildRow(entry, list.Children.Count == 0));
        }
        StackPanel BuildRow(DownloadEntry entry, bool first)
        {
            var line = new StackPanel { Tag = entry, Spacing = 3, Padding = new(0, 7, 4, 7),
                BorderBrush = SettingsBrush("RuleBrush"), BorderThickness = new(0, first ? 0 : 1, 0, 0),
                Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent) };
            var menu = new MenuFlyout();
            var name = entry.File == "" ? $"配布 ID　{entry.Target.DownloadId}" : entry.File;
            var label = Heading(name, 13);
            ToolTipService.SetToolTip(label, name + "　" + entry.Title);
            line.Children.Add(label);
            // A long product title must not push the distinguishing edition off the row.
            var product = Label(entry.Variation == "" ? entry.Title : entry.Variation + "　" + entry.Title, 12);
            product.Foreground = SettingsBrush("TextFillColorSecondaryBrush");
            ToolTipService.SetToolTip(product, product.Text);
            line.Children.Add(product);
            var statusText = (entry.Previous && entry.Outcome != DownloadOutcome.Interrupted ? "前回まで　" : "") +
                entry.DisplayStatus(ExtensionEnabled);
            var status = Paragraph(statusText, 12);
            if (entry.Succeeded == false && Application.Current.Resources.TryGetValue("SystemFillColorCriticalBrush", out var brush)
                && brush is Microsoft.UI.Xaml.Media.Brush warning) status.Foreground = warning;
            line.Children.Add(status);
            if (entry.Warning != "") line.Children.Add(InspectorNote(entry.Warning));
            if (!entry.Succeeded.HasValue)
            {
                activeDownloadProgress = new ProgressBar { IsIndeterminate = entry.Total == 0,
                    Maximum = Math.Max(1, entry.Total), Value = entry.Total > 0 ? entry.Received : 0 };
                AutomationProperties.SetName(activeDownloadProgress, name + "　" + entry.Status);
                line.Children.Add(activeDownloadProgress);
                activeDownloadStatus = status;
            }
            var row = new CommandStrip { Spacing = 3 };
            if (entry.Succeeded == true && saved.TryGetValue(entry, out var local))
            {
                void AddLocal(string label, bool unity)
                {
                    void Open()
                    {
                        if (busy || host != client.Host || refreshDownloads != Refresh ||
                            !saved.TryGetValue(entry, out var current) || local != current) return;
                        if (unity) flyout.Hide();
                        LiveWork(label, () => OpenSavedDownload(entry, local, unity), compact: true);
                    }
                    var button = FileLink(label, Open);
                    if (unity) button.Style = (Style)Resources["FileShortcutStyle"];
                    AutomationProperties.SetName(button, $"{name}　{entry.Variation}　{label}");
                    row.Children.Add(button);
                    if (unity) ActionItem(menu, label, Open);
                    else ActionItem(menu, "保存先フォルダを開く", Open);
                }
                if (local.CanUnityOpen) AddLocal("Unityで開く", true);
                AddLocal("保存先を開く", false);
            }
            else if (entry.Succeeded == true && checkedRows.Contains(entry) && entry.Warning.Length > 0)
            {
                void Review()
                {
                    if (!CurrentFlyout() || busy || !line.IsLoaded || !downloads.Contains(entry)) return;
                    flyout.Hide();
                    LiveWork("配布ファイルを確認", () => ReviewDownloadFiles(entry), compact: true);
                }
                var review = FileLink("配布ファイルを確認", Review);
                AutomationProperties.SetName(review, $"{name}　{entry.Variation}　配布ファイルを確認");
                row.Children.Add(review);
                ActionItem(menu, "配布ファイルを確認", Review);
            }
            Button? filesLink = null;
            var item = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == entry.Id);
            if (item != null || entry.Target.Valid)
            {
                void ShowProduct()
                {
                    if (host != client.Host || downloadsFlyout != flyout) return;
                    flyout.Hide();
                    OpenProduct(entry.Id);
                }
                var productLink = FileLink("商品を開く", ShowProduct);
                AutomationProperties.SetName(productLink, $"{name}　{entry.Title}　商品を開く");
                row.Children.Add(productLink);
                ActionItem(menu, "アプリ内で商品を開く", ShowProduct);
            }
            if (item != null)
            {
                void ShowFiles()
                {
                    if (host != client.Host || downloadsFlyout != flyout) return;
                    flyout.Hide();
                    var query = entry.File == "" ? entry.Target.DownloadId :
                        string.Join(" ", new[] { entry.File, entry.Variation }.Where(s => s.Length > 0));
                    ShowPanelProduct(item, Panel.Files, target: new(item.Id, query, Download: entry.Target));
                }
                filesLink = FileLink("ファイルタブで見る", ShowFiles);
                AutomationProperties.SetName(filesLink, $"{name}　{entry.Variation}　ファイルタブで見る");
                ActionItem(menu, "ファイルタブで見る", ShowFiles);
            }
            // Only a validated numeric ID may be used for an external link.
            if (entry.Target.Valid)
                ActionItem(menu, "BOOTH の商品ページを開く", () => OpenBoothProduct(item ?? new Asset { Id = entry.Id }));
            if (entry.Succeeded == false)
            {
                bool CanRecover() => CurrentFlyout() && !busy && (!checking || checkedRows.Contains(entry)) && entry.Succeeded == false &&
                    downloads.Contains(entry) && downloads.All(e => e.Succeeded.HasValue);
                void Retry()
                {
                    if (!line.IsLoaded || !CanRecover()) return;
                    flyout.Hide();
                    LiveWork("保存状況を確認", () => RecoverDownload(entry));
                }
                var caption = entry.Outcome == DownloadOutcome.Gone && entry.LibraryReread ? "更新後のファイルを見る" :
                    entry.Warning != "" || entry.Outcome == DownloadOutcome.Gone ? "配布情報を確認" : "再試行";
                var retry = FileLink(caption, Retry);
                retry.Style = (Style)Resources["FileShortcutStyle"];
                retry.IsEnabled = CanRecover();
                AutomationProperties.SetName(retry, $"{name} の{retry.Content}");
                row.Children.Insert(0, retry);
                ActionItem(menu, caption, Retry, retry.IsEnabled);
                // The browser may already have saved the file. Let the user
                // inspect that product's staging area without starting a retry.
                void RecoveryLink(string text, Action open)
                {
                    void Run()
                    {
                        if (!line.IsLoaded || !CanRecover()) return;
                        flyout.Hide();
                        open();
                    }
                    var link = FileLink(text, Run);
                    link.IsEnabled = retry.IsEnabled;
                    AutomationProperties.SetName(link, $"{name}　{entry.Variation}　{text}");
                    row.Children.Insert(1, link);
                    ActionItem(menu, text, Run, link.IsEnabled);
                }
                bool uncertain = entry.Outcome is DownloadOutcome.Connection or DownloadOutcome.Interrupted
                    or DownloadOutcome.Placement or DownloadOutcome.Unknown;
                if (uncertain && ExtensionEnabled)
                    RecoveryLink("この商品の整理待ち", () =>
                    {
                        if (ExtensionEnabled) LiveWork("整理待ちを確認", () => StagedDownloadsFor(entry.Id));
                        else OpenDownloadSetup(entry.Target, new(Screen.Import, "import-pairing-code"));
                    });
                // A running receiver does not mean Chrome / Edge has reconnected.
                if (entry.Outcome is DownloadOutcome.Connection or DownloadOutcome.Interrupted ||
                    !ExtensionEnabled && (uncertain || entry.Outcome == DownloadOutcome.Routing))
                    RecoveryLink("接続を確認", () => OpenDownloadSetup(entry.Target, new(Screen.Import, "import-pairing-code")));
                if (entry.Outcome == DownloadOutcome.Routing && ExtensionEnabled)
                    RecoveryLink("自動整理の設定", () => OpenDownloadSetup(entry.Target, new(Screen.Settings, "routing")));
                if (entry.Outcome == DownloadOutcome.Folder)
                    RecoveryLink("保存先の設定", () => OpenDownloadSetup(entry.Target, new(Screen.Settings, "library")));
            }
            if (menu.Items.Count > 0 && (entry.File != "" || entry.Succeeded == false))
                menu.Items.Add(new MenuFlyoutSeparator());
            if (entry.File != "") ActionItem(menu, "ファイル名をコピー", () => CopyLibraryText("ファイル名", name));
            if (entry.Succeeded == false)
            {
                var dismiss = FileLink("消す", () => ClearEntries(false, entry));
                AutomationProperties.SetName(dismiss, $"{name} を一覧から消す");
                ToolTipService.SetToolTip(dismiss, "この項目だけを一覧から消す");
                row.Children.Add(dismiss);
                ActionItem(menu, "エラー内容をコピー", () => CopyLibraryText("エラー内容", statusText));
            }
            if (entry.Succeeded.HasValue && menu.Items.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
            if (entry.Succeeded is bool done)
                ActionItem(menu, "一覧から消す", () => ClearEntries(done, entry));
            if (menu.Items.Count > 0)
            {
                line.ContextFlyout = menu;
                AutomationProperties.SetName(menu, $"{name}　{entry.Variation} の操作");
                line.KeyDown += (_, e) =>
                {
                    if (e.Handled || !ProductMenuKey(e) || e.OriginalSource is not DependencyObject source ||
                        ChildOwnsContext(source, line) || !line.IsLoaded || downloadsFlyout != flyout ||
                        host != client.Host || !downloads.Contains(entry)) return;
                    e.Handled = true;
                    menu.ShowAt(source as FrameworkElement ?? line);
                };
            }
            if (filesLink != null) row.Children.Add(filesLink);
            foreach (Button button in row.Children) Compact(button);
            if (row.Children.Count > 0) line.Children.Add(row);
            return line;
        }
        void RowChecked(DownloadEntry entry)
        {
            // Keep the other rows clickable while a slow drive is being checked.
            checkedRows.Add(entry);
            for (int i = 0; i < list.Children.Count; i++)
            {
                if (list.Children[i] is not StackPanel line || line.Tag != entry) continue;
                KeepVisibleRow(() => list.Children[i] = BuildRow(entry, i == 0), line);
                if (returnTo == entry.Target)
                {
                    // Wait for the replacement row, including the latest actions,
                    // to be measured. Never focus or invoke a retry on return.
                    var restored = (StackPanel)list.Children[i];
                    returnTo = null;
                    DispatcherQueue.TryEnqueue(() =>
                    {
                        if (CurrentFlyout() && restored.IsLoaded && downloads.Contains(entry))
                            restored.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
                    });
                }
                break;
            }
            DrawHeader();
        }
        async void Refresh() => await CheckSaved(false);
        async Task CheckSaved(bool manual)
        {
            if (!CurrentFlyout()) return;
            int ticket = ++revision;
            bool Current() => ticket == revision && CurrentFlyout();
            saved.Clear();
            checkedRows.Clear();
            checking = !busy;
            check.Content = checking ? "保存状況を確認中…" : "保存状況を再確認";
            KeepVisibleRow(Draw);
            if (checking)
            {
#if LIBMANOR_TRIAL_SMOKE
                if (holdDownloadReview != null) await holdDownloadReview.Task;
                if (!Current()) return;
#endif
                await ResolveDownloads(Current, saved: saved, rowChecked: RowChecked, priority: returnTo);
                if (!Current()) return;
            }
            checking = false;
            check.Content = "保存状況を再確認";
            UpdateDownloadCount();
            DrawHeader();
            if (!manual || busy) return;
            double offset = scroll.VerticalOffset;
            int count = downloads.Count(e => e.Succeeded.HasValue);
            int found = downloads.Count(saved.ContainsKey);
            result.Text = $"保存済みを確認できたファイル　{found:N0} / {count:N0} 件";
            result.Visibility = Visibility.Visible;
            scroll.UpdateLayout();
            scroll.ChangeView(null, offset, null, true);
        }
        Draw();
        downloadsFlyout = flyout;
        showAgentTransfers = ShowAgents;
        refreshDownloads = Refresh;
        locateDownload = target =>
        {
            if (!CurrentFlyout()) return;
            returnTo = target;
            Refresh();
        };
        redrawDownloads = () => KeepVisibleRow(RemoveClearedRows);
        flyout.Opened += (_, _) => Refresh();
        flyout.Closed += (_, _) =>
        {
            saved.Clear();
            if (downloadsFlyout == flyout)
            {
                downloadsFlyout = null;
                showAgentTransfers = null;
                locateDownload = null;
            }
            if (refreshDownloads != Refresh) return;
            refreshDownloads = null;
            redrawDownloads = null;
            activeDownloadStatus = null;
            activeDownloadProgress = null;
            // Closing the flyout invalidates its pending response. Hand the
            // remaining failures back to the local checker, never to the browser.
            if (checking && host == client.Host) ScheduleDownloadCheck();
            else if (refreshRecoveredFiles && !downloadChecksStopped) downloadCheckTimer.Start();
#if LIBMANOR_TRIAL_SMOKE
            holdDownloadReview?.TrySetResult();
            holdDownloadReview = null;
#endif
        };
        flyout.ShowAt(downloadsButton);
    }

    private void FinishDownload(DownloadEntry entry, DownloadOutcome outcome)
    {
        entry.Outcome = outcome;
        activeDownloadStatus = null;
        activeDownloadProgress = null;
        SaveDownloads();
        UpdateDownloadCount();
        refreshDownloads?.Invoke();
        NotifyDesktop(entry.Succeeded == true ? "ダウンロードが完了しました" : "ダウンロードを完了できませんでした",
            "LibManor のダウンロード履歴から保存状況を確認できます。", ReturnToDownload(entry.Target));
    }
}
