using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private static string ReviewLimit(long until) =>
        $"検査結果の有効期限　{DateTimeOffset.FromUnixTimeMilliseconds(until).ToLocalTime():HH:mm:ss}";

    private static void FocusReviewCancel(ContentDialog dialog)
    {
        // ContentDialog can host its template in a popup. Start from this
        // review's body and only consider its own native command buttons.
        // If the template differs, leave the platform's initial focus alone.
        if (dialog.Content is not FrameworkElement body) return;
        for (var node = VisualTreeHelper.GetParent(body); node != null && node != dialog;
             node = VisualTreeHelper.GetParent(node))
        {
            if (node is not Grid { Name: "DialogSpace" } space) continue;
            var commands = space.Children.OfType<Grid>().FirstOrDefault(g => g.Name == "CommandSpace");
            var cancel = commands?.Children.OfType<Button>().FirstOrDefault(b => b.Name == "CloseButton");
            if (cancel is { IsEnabled: true, Visibility: Visibility.Visible, IsTabStop: true })
                cancel.Focus(FocusState.Keyboard);
            break;
        }
    }

    private async Task<ContentDialogResult> ShowReviewDialog(ContentDialog dialog, long until)
    {
        // Keep the action on the left prominent without making Enter launch
        // a package or abandon the rest of the queue by default.
        dialog.DefaultButton = ContentDialogButton.None;
        dialog.PrimaryButtonStyle = (Style)Application.Current.Resources["PrimaryButtonStyle"];
        // Rust owns the deadline and checks it again for every send.
        if (until <= 0) return await dialog.ShowAsync();
        const string expired = "検査結果の有効期限が切れました。まだ渡していないファイルを選び直して検査してください。";
        long left = until - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (left <= 0) throw new InvalidOperationException(expired);
        var timer = DispatcherQueue.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(left);
        timer.IsRepeating = false;
        bool timedOut = false;
        timer.Tick += (_, _) => { timedOut = true; dialog.Hide(); };
        dialog.Closing += (_, _) => timer.Stop();
        timer.Start();
        try
        {
            var result = await dialog.ShowAsync();
            if (timedOut || (result == ContentDialogResult.Primary && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= until))
                throw new InvalidOperationException(expired);
            return result;
        }
        finally { timer.Stop(); }
    }

    private sealed record SetReviewSelection(UnitySelection.Package[] Packages, bool[] Chosen)
    {
        internal Action? Refresh;
    }

    private void AppendDependencies(StackPanel panel, JsonElement check, Action<string> choose, bool reviewing = false,
        SetReviewSelection? selection = null)
    {
        var links = new List<HyperlinkButton>();
        TextBlock? warning = null;
        foreach (var line in ProjectTransfer.DependencyLines(check))
        {
            var label = Paragraph(InspectionDisplay.Label(line.Text));
            if (line.Product is not { } id)
            {
                panel.Children.Add(label);
                continue;
            }
            FrameworkElement original = label;
            if (workspace.State.Items.Concat(workspace.State.Worlds).Any(a => a.Id == id))
            {
                if (reviewing && warning == null)
                {
                    warning = InspectorNote("商品を開くとこの画面を閉じます。選択したファイルは Unity に渡しません。");
                    panel.Children.Add(warning);
                }
                label.IsTextSelectionEnabled = false;
                var link = new HyperlinkButton
                {
                    Content = label, Padding = new(0), HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Left
                };
                AutomationProperties.SetName(link, label.Text + " をライブラリで開く");
                ToolTipService.SetToolTip(link, "ライブラリで商品を開く");
                link.Click += (_, _) => choose(id);
                links.Add(link);
                original = link;
            }
            panel.Children.Add(original);
            if (selection == null) continue;
            // Match only the host's product ID. The displayed numbers are the
            // original inspection indices, even after sorting rows by risk.
            var setPackages = selection.Packages;
            var matches = Enumerable.Range(0, setPackages.Length).Where(i => setPackages[i].Product == id)
                .Select(i =>
                {
                    var title = UnityArchiveSelection.DisplayEntry(setPackages[i].Title).Trim();
                    if (title.Length == 0) title = "BOOTH " + id;
                    return (Index: i, Name: $"#{i + 1}　{title} ／ " + UnityArchiveSelection.DisplayEntry(setPackages[i].Label));
                }).ToArray();
            if (matches.Length == 0) continue;
            var included = Paragraph("");
            AutomationProperties.SetLiveSetting(included, AutomationLiveSetting.Polite);
            panel.Children.Add(included);
            selection.Refresh += () =>
            {
                var selected = matches.Where(m => selection.Chosen[m.Index]).Select(m => m.Name).ToArray();
                original.Visibility = If(selected.Length == 0);
                included.Visibility = If(selected.Length > 0);
                included.Text = selected.Length == 0 ? "" :
                    label.Text + "\nこのセットの選択に含まれています。\n" + string.Join("\n", selected);
            };
        }
        if (selection == null) return;
        if (warning != null)
            selection.Refresh += () => warning.Visibility = If(links.Any(link => link.Visibility == Visibility.Visible));
        selection.Refresh?.Invoke();
    }

    private async Task<(ImportNavigation? Navigation, int[] Selected, string? Product)> ChooseInspectedPackages(JsonElement review, int expected,
        string description, string importPath, Dictionary<int, string> bundled, UnityFileReview? fileReview, bool canBack,
        UnitySelection.Package[]? setPackages = null, bool useAssociation = false,
        Dictionary<int, string>? includedBundles = null)
    {
        var reports = review.Rows("packages");
        if (reports.Length != expected || expected is < 1 or > 256)
            throw new InvalidOperationException("選んだ件数と検査結果が一致しません。ファイルを選び直してください。");

        var destination = InspectionDisplay.Label(review.Text("destinationLabel"));
        var panel = new StackPanel { Spacing = 10, Padding = new(0, 0, 12, 0) };
        int stopped = reports.Count(item => !ProjectTransfer.CanSend(item));
        int needsReview = reports.Count(item => ProjectTransfer.CanSend(item) && item.Text("action") == "review");
        if (reports.Any(item => item.Text("avScan") is "detected" or "blocked"))
            panel.Children.Add(Paragraph("Windows の追加検査で停止した項目は開けません。"));
        if (destination != "") panel.Children.Add(Paragraph("渡す先　" + destination, 16));
        if (useAssociation)
            panel.Children.Add(InspectorNote("関連付けられたアプリで開きます。Unity のプロジェクトは指定できません。"));
        if (description != "")
        {
            var lines = description.Split('\n').Select(InspectionDisplay.Label).ToArray();
            panel.Children.Add(InspectorNote(lines[0]));
            if (lines.Length > 1) panel.Children.Add(new Expander { Header = $"選んだファイル　{lines.Length - 1} 件",
                Content = InspectorNote(string.Join("\n", lines.Skip(1))), HorizontalAlignment = HorizontalAlignment.Stretch });
        }
        if (importPath != "") panel.Children.Add(InspectorNote("配置先　" + InspectionDisplay.Label(importPath)));
        if (reports.Any(r => r.Text("level") == "high" && ProjectTransfer.CanSend(r)))
            panel.Children.Add(Paragraph("高リスクの項目は選択していません。所見を確認し、渡すものだけを選んでください。"));
        if (reports.Any(r => !ProjectTransfer.CanSend(r)))
            panel.Children.Add(Paragraph("渡せない項目は選択できません。"));

        // Keep the selection count beside the actions, even with expanded findings.
        var body = new Grid { RowSpacing = 8, MaxHeight = Math.Clamp(ActualHeight - 244, 180, 525) };
        body.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var details = new ScrollViewer { Content = panel, IsTabStop = true, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(details, "検査の詳細");
        body.Children.Add(details);
        var summary = Paragraph("");
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        // Set labels describe the original request. Never pair by a package's
        // basename, which can occur under several products or ZIP directories.
        if (setPackages?.Length != expected) setPackages = null;
        if (setPackages != null && expected > 1)
            panel.Children.Add(InspectorNote("注意が必要なものから表示しています。選んだパッケージを番号順に Unity に渡します。"));
        bool ExplicitlyIncluded(int index) => includedBundles != null &&
            includedBundles.TryGetValue(index, out var priorOwner) && bundled.GetValueOrDefault(index) == priorOwner;
        var chosen = reports.Select((item, i) => ProjectTransfer.InitiallyChecked(item) &&
            (!bundled.ContainsKey(i) || ExplicitlyIncluded(i))).ToArray();
        var dialog = Prompt(useAssociation ? "関連付けで開く前に" : "Unity に渡す前に", body, "Unity で開く", true);
        dialog.CloseButtonText = "中止";
        if (canBack) dialog.SecondaryButtonText = "戻る";
        // Back still visits the last picker. When both pickers were shown,
        // allow a direct return to the files even if every report is blocked.
        bool reselect = false;
        FrameworkElement footer = summary;
        if (fileReview?.OfferFileShortcut == true)
        {
            var files = new Button { Content = "ファイルを選び直す" };
            files.Click += (_, _) =>
            {
                reselect = true;
                dialog.IsPrimaryButtonEnabled = false;
                dialog.Hide();
            };
            footer = InspectorLine(summary, files);
        }
        Grid.SetRow(footer, 1);
        body.Children.Add(footer);
        ImportNavigation? Navigation(ContentDialogResult result) => reselect ? ImportNavigation.ReselectFiles :
            result == ContentDialogResult.Secondary ? ImportNavigation.Back : null;
        bool selectedInstalled = review.TryGetProperty("dependencies", out var dependencies) &&
            ProjectTransfer.SelectedPackageInstalled(dependencies, expected);
        int[] Selected() => Enumerable.Range(0, chosen.Length).Where(i => chosen[i]).ToArray();
        var setSelection = setPackages == null ? null : new SetReviewSelection(setPackages, chosen);
        void RefreshChecks()
        {
            var selected = Selected();
            setSelection?.Refresh?.Invoke();
            summary.Text = $"選択 {selected.Length:N0} / {expected:N0} 件" + (stopped > 0 || needsReview > 0
                ? $"　停止 {stopped:N0} 件　要確認 {needsReview:N0} 件" : "");
            dialog.IsPrimaryButtonEnabled = ProjectTransfer.CanConfirm(review, expected, selected);
            bool confirm = selected.Any(i => reports[i].Text("action") == "review");
            if (useAssociation) dialog.PrimaryButtonText = confirm ? "確認して開く" : "関連付けで開く";
            else if (expected > 1 && selected.Length > 0)
            {
                var action = confirm ? "確認して渡す" : selected.Length > 1 ? "順に渡す" : "Unity に渡す";
                dialog.PrimaryButtonText = $"{action} {selected.Length:N0} 件";
            }
            else dialog.PrimaryButtonText = confirm ? "内容を確認して渡す" :
                selected.Length == 1 && selectedInstalled ? "もう一度渡す" : "Unity で開く";
        }

        // Severity only affects display. Preserve the original indices used by
        // the host, the dependency check and the Unity import acknowledgements.
        foreach (int i in Enumerable.Range(0, expected).OrderBy(i => InspectionDisplay.Order(reports[i])))
        {
            var item = reports[i];
            var source = setPackages?[i];
            var archivePath = fileReview?.Entry(i, expected);
            var label = source == null ? InspectionDisplay.Label(item.Text("name")) :
                UnityArchiveSelection.DisplayEntry(item.Text("name"));
            var number = source != null || (archivePath != null && expected > 1) ? $"#{i + 1}　" : "";
            var heading = Paragraph($"{number}{label}　{FormatSize(item.Number("size"))}", 15);
            heading.IsTextSelectionEnabled = false;
            var check = new CheckBox { Content = heading, IsChecked = chosen[i], IsEnabled = ProjectTransfer.CanSend(item),
                HorizontalAlignment = HorizontalAlignment.Stretch };
            var context = "";
            if (source != null)
            {
                var title = UnityArchiveSelection.DisplayEntry(source.Title).Trim();
                var file = UnityArchiveSelection.DisplayEntry(source.File);
                var entry = UnityArchiveSelection.DisplayEntry(source.Entry);
                context = title.Length > 0 ? title : "BOOTH " + UnityArchiveSelection.DisplayEntry(source.Product);
                if (file.Length > 0 && (entry.Length > 0 || file != label)) context += "\n配布ファイル　" + file;
                if (entry.Length > 0 && entry != label) context += "\n書庫内　" + entry;
            }
            else if (archivePath != null && archivePath != label) context = "書庫内　" + archivePath;
            var accessibleName = number + (archivePath ?? label);
            AutomationProperties.SetName(check, useAssociation ? accessibleName + " を関連付けで開く" : source == null ? accessibleName + " を Unity に渡す" :
                $"送信順 {i + 1} 番目　{context}　{label} を Unity に渡す");
            var outcome = check.IsEnabled ? InspectionDisplay.Outcome(item) : "渡せません";
            var risk = InspectionDisplay.RiskAndCoverage(item);
            var antivirus = $"Windows の追加検査　{ProjectTransfer.Antivirus(item.Text("avScan"))}";
            AutomationProperties.SetHelpText(check, $"{outcome}　{risk}　{antivirus}");
            check.Click += (_, _) =>
            {
                chosen[i] = check.IsChecked == true && ProjectTransfer.CanSend(item);
                RefreshChecks();
            };
            panel.Children.Add(ImportDivider());
            var badge = CardBadge(outcome);
            badge.VerticalAlignment = VerticalAlignment.Center;
            var color = !check.IsEnabled ? "SystemFillColorCriticalBrush" :
                item.Text("action") == "review" ? "SystemFillColorCautionBrush" : null;
            if (color != null && badge.Child is TextBlock text &&
                Application.Current.Resources.TryGetValue(color, out var resource) && resource is Brush brush)
                text.Foreground = brush;
            panel.Children.Add(InspectorLine(check, badge));
            if (context.Length > 0)
            {
                var note = InspectorNote(context);
                note.Margin = new Thickness(32, -6, 0, 0);
                panel.Children.Add(note);
            }
            if (bundled.TryGetValue(i, out var owner))
                panel.Children.Add(InspectorNote($"「{InspectionDisplay.Label(owner)}」は導入済みです。" +
                    (ExplicitlyIncluded(i) ? "検査前に選び直した同梱版です。" : "重複を避けるため、同梱版の初期選択を外しました。")));
            panel.Children.Add(Paragraph(risk));
            panel.Children.Add(InspectorNote(antivirus));
            InspectionFindings(panel, item);
        }
        if (reports.Any(item => item.Text("avScan") == "disabled"))
            panel.Children.Add(InspectorNote("Windows の追加検査はオフです。設定の「セキュリティ」で変更できます。"));
        panel.Children.Add(InspectorNote("配置先、C# のソースや関連設定を実行せずに調べます。DLL・ネイティブプラグインの内部は静的解析の対象外です。検査で安全は保証されません。"));
        RefreshChecks();
        if (!reports.Any(ProjectTransfer.CanSend) || string.IsNullOrWhiteSpace(destination) ||
            string.IsNullOrWhiteSpace(review.Text("operationId")))
        {
            if (reports.Any(ProjectTransfer.CanSend))
                panel.Children.Add(Paragraph("検査結果と渡す先を確認できません。もう一度選択してください。"));
            dialog.Title = useAssociation ? "関連付けで開けません" : "Unity に渡せません";
            dialog.PrimaryButtonText = "";
            dialog.CloseButtonText = "閉じる";
            return (Navigation(await dialog.ShowAsync()), [], null);
        }
        string? product = null;
        if (!useAssociation && dependencies.ValueKind == JsonValueKind.Object)
        {
            panel.Children.Add(Paragraph("渡す先に必要なもの", 16));
            if (reports.Length > 1) panel.Children.Add(InspectorNote("検査した全件に対する照合結果です。"));
            AppendDependencies(panel, dependencies, id =>
            {
                product ??= id;
                dialog.IsPrimaryButtonEnabled = false;
                dialog.Hide();
            }, reviewing: true, selection: setSelection);
        }
        panel.Children.Add(InspectorNote(useAssociation
            ? "Unity で開いた場合は、Import 画面で取り込む項目を確認してください。"
            : "選択したものを元の順番で Unity に渡します。導入する項目は Unity の Import 画面で確認してください。"));
        long until = review.Number("expiresAtMs");
        if (until > 0 && reports.Length > 1) panel.Children.Add(InspectorNote(ReviewLimit(until)));
        // Single files and sets share the inspection screen. Initial focus
        // must not set an Enter default or affect the later Import queue.
        dialog.Opened += (sender, _) => FocusReviewCancel(sender);
        var result = await ShowReviewDialog(dialog, until);
        if (product != null) return (ImportNavigation.End, [], product);
        return (Navigation(result), result == ContentDialogResult.Primary ? Selected() : [], null);
    }
}
