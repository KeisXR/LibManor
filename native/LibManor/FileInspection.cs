using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Only buttons currently in the visual tree receive hints. Read the cache
    // once per group, never stat each path (a share may be disconnected).
    private readonly Dictionary<Button, string> inspectionRows = new();
    private bool summaryQueued;
    private int summaryRevision;
    private Action<int, int>? inspectionProgress;
    private readonly InspectionIndexRefresh inspectionIndex = new();
    private UnityIndexRefresh? inspectionDetails;
    private int detailRevision;

    private void ScheduleInspectionRefresh(DesktopHost host)
    {
        if (inspectionRows.Count == 0 && inspectionDetails == null) return;
        int summaries = summaryRevision, details = detailRevision;
        _ = inspectionIndex.Changed(() =>
        {
            if (!IsLoaded || client.Host != host) return;
            // A new batch of controls or a foreground scan may have already
            // read these results while the notifications were settling.
            if (summaries == summaryRevision) QueueInspectionSummaries();
            if (details == detailRevision && inspectionProgress == null) _ = inspectionDetails?.Changed();
        });
    }

    private static bool CanInspectFile(string path) =>
        FilePlace.IsArchive(path) || path.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase);

    private static bool WithinInspectionRoots(string path, JsonElement location)
    {
        // A presentation hint only. Rust checks the real path again at scan time.
        return InspectionDisplay.Inside(path, location.Text("folder")) || InspectionDisplay.Inside(path, location.Text("library")) ||
            InspectionDisplay.Inside(path, location.Text("remote"));
    }

    private Button InspectionButton(string path, Action<string, Func<Task>>? execute = null,
        Action<Button>? returnToFiles = null, string? edition = null)
    {
        var button = FileLink("静的検査");
        AutomationProperties.SetName(button, (edition ?? Path.GetFileName(path)) + "の静的検査");
        button.Loaded += (_, _) =>
        {
            inspectionRows[button] = path;
            QueueInspectionSummaries();
        };
        button.Unloaded += (_, _) => inspectionRows.Remove(button);
        button.Click += (_, _) =>
        {
            if (execute == null) LiveWork("静的検査", () => InspectSavedFile(path), compact:true);
            else execute("静的検査", async () =>
            {
                await InspectSavedFile(path, returnToFiles != null, edition);
                returnToFiles?.Invoke(button);
            });
        };
        return button;
    }

    private void QueueInspectionSummaries()
    {
        if (summaryQueued || inspectionRows.Count == 0) return;
        summaryQueued = true;
        DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, async () =>
        {
            summaryQueued = false;
            if (client.Host is not { } host) return;
            int revision = ++summaryRevision;
            var groups = inspectionRows.ToLookup(p => p.Value, p => p.Key);
            try
            {
                foreach (var batch in groups.Chunk(512))
                {
                    var result = await host.Send(new JsonObject { ["op"] = "inspectionSummaries",
                        ["paths"] = ProjectTransfer.Values(batch.Select(g => g.Key)) });
                    if (revision != summaryRevision || host != client.Host || result.GetArrayLength() != batch.Length) return;
                    for (int i = 0; i < batch.Length; i++)
                    {
                        string label = result[i].GetString() ?? "";
                        foreach (var button in batch[i])
                        {
                            if (!inspectionRows.TryGetValue(button, out var path) || path != batch[i].Key) continue;
                            var caption = label == "" ? "静的検査" : "静的検査　" + label;
                            if (button.Content is string previous && previous == caption) continue;
                            button.Content = caption;
                            AutomationProperties.SetHelpText(button, label);
                        }
                    }
                }
            }
            catch (Exception) { /* A missing summary must not prevent an explicit scan. */ }
        });
    }

    private static void InspectionFindings(StackPanel body, JsonElement report)
    {
        if (report.Text("reason") is { Length: > 0 } reason) body.Children.Add(Paragraph(InspectionDisplay.Label(reason)));
        var groups = InspectionDisplay.Findings(report);
        foreach (var finding in groups[InspectionDisplay.FindingGroup.Urgent]) AddFinding(body, finding);
        AddGroup(InspectionDisplay.FindingGroup.Editor, "要確認 ・ 編集・ビルド時のコード");
        AddGroup(InspectionDisplay.FindingGroup.Info, "参考情報");

        void AddGroup(InspectionDisplay.FindingGroup group, string label)
        {
            var items = groups[group];
            var count = items.Count();
            if (count == 0) return;
            body.Children.Add(Fold($"{label}　{count:N0} 種類", content =>
            {
                foreach (var finding in items) AddFinding(content, finding);
            }));
        }

        static void AddFinding(StackPanel panel, InspectionDisplay.Finding finding)
        {
            var item = new StackPanel { Spacing = 4 };
            var prefix = finding.Group == InspectionDisplay.FindingGroup.Info ? "情報" : "要確認";
            item.Children.Add(InspectorHeading($"{prefix} ・ {finding.Label}　{finding.Count:N0} 件"));
            foreach (var path in finding.InlinePaths) item.Children.Add(Paragraph(path, 12));
            if (finding.RemainingPaths.Length > 0)
                item.Children.Add(Fold($"残りのパスを表示　{finding.RemainingPaths.Length:N0} 件", content =>
                {
                    foreach (var path in finding.RemainingPaths) content.Children.Add(Paragraph(path, 12));
                }));
            if (finding.Omitted > 0) item.Children.Add(InspectorNote($"ほか {finding.Omitted:N0} 件"));
            panel.Children.Add(item);
        }

        static Expander Fold(string label, Action<StackPanel> fill)
        {
            var content = new StackPanel { Spacing = 6 };
            var section = new Expander
            {
                Header = new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap },
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                Content = content
            };
            AutomationProperties.SetName(section, label);
            section.Expanding += (_, _) => { if (content.Children.Count == 0) fill(content); };
            return section;
        }
    }

    private async Task InspectSavedFile(string path, bool nested = false, string? edition = null)
    {
        var host = Host;
        var session = FileSession;
        var file = Path.GetFileName(path);
        var body = new StackPanel { Spacing = 10 };
        string heading = edition ?? InspectionDisplay.Label(file);
        body.Children.Add(Paragraph(heading, 16));
        body.Children.Add(InspectorNote("パッケージ内を端末で調べます。セキュリティ製品の追加検査は含みません。"));
        if (FilePlace.IsArchive(file))
            body.Children.Add(InspectorNote("書庫内のパッケージ以外の同梱物は対象外です。"));
        var status = Paragraph("記録を読み込んでいます…");
        var actions = new CommandStrip { Spacing = 6 };
        var details = new StackPanel { Spacing = 9 };
        body.Children.Add(status);
        body.Children.Add(actions);
        body.Children.Add(details);
        var scroll = new ScrollViewer { Content = body, MaxHeight = Math.Clamp(ActualHeight - 238, 190, 530) };
        string close = nested ? "配布ファイルに戻る" : "閉じる";
        var dialog = new ContentDialog { Title = "静的検査", Content = scroll, XamlRoot = XamlRoot, CloseButtonText = close };
        string? active = null;
        bool closed = false, loading = false;
        bool? local = null;
        JsonElement? displayed = null;
        var scan = new Button();
        Task pending = Task.CompletedTask;
        // The global inspection event has already settled for 500 ms.
        UnityIndexRefresh? watcher = null;
        watcher = new UnityIndexRefresh(() => loading, RefreshStored, () => Task.CompletedTask);
        scan.Click += (_, _) => Start(true);
        void Start(bool run)
        {
            if (!closed && !loading) pending = Read(run);
        }
        void Cancel()
        {
            if (active == null) return;
            host.CancelInspection(active);
            status.Text = "検査を中止しています…";
            actions.Children.Clear();
        }
        void Draw(JsonElement page)
        {
            var notes = new List<string>();
            if (page.Number("checked") > 0) notes.Add("前回の検査　" + InspectionDisplay.Date(page.Number("checked")));
            if (page.Text("freshness") == "offline") notes.Add("現在のファイルにアクセスできません。");
            if (page.Text("freshness") == "changed") notes.Add("前回からファイルが変わっています。検査し直してください。");
            var message = InspectionDisplay.Explanation(page.Text("state"));
            if (message != "") notes.Add(message);
            if (page.Number("total") > 0)
            {
                var counts = new InspectionDisplay.Counts();
                counts.Add(page);
                notes.Add(counts.Summary);
            }
            status.Text = string.Join("\n", notes);
            scan.Content = page.Number("checked") > 0 ? "もう一度検査" : "今すぐ検査";
            scan.IsEnabled = page.Text("freshness") != "offline";
            if (!actions.Children.Contains(scan))
            {
                actions.Children.Clear();
                actions.Children.Add(scan);
                actions.Children.Add(FileLink("記録を再読込", () => Start(false)));
            }
            var previousPage = displayed;
            displayed = page;
            // Keep expanded findings and keyboard focus if only the date or
            // freshness changed. A manual comparison always rebuilds the cards.
            if (previousPage is { } old && JsonElement.DeepEquals(old.GetProperty("items"), page.GetProperty("items")) &&
                JsonElement.DeepEquals(old.GetProperty("previous"), page.GetProperty("previous"))) return;
            details.Children.Clear();
            if (session.Baseline is { } baseline)
            {
                details.Children.Add(Paragraph("比較元 ・ " + baseline.Label));
                details.Children.Add(FileLink("比較を解除", () => { session.Baseline = null; Start(false); }));
            }
            FrameworkElement Card(JsonElement item, bool previous)
            {
                var card = new StackPanel { Spacing = 6 };
                var report = item.GetProperty("report");
                var name = InspectionDisplay.Label(report.Text("name"));
                var id = item.Text("id");
                string date = InspectionDisplay.Date(item.Number("checked"));
                if (name.Length > 0) card.Children.Add(Paragraph(name, 15));
                card.Children.Add(Paragraph(InspectionDisplay.Verdict(report)));
                if (previous) card.Children.Add(InspectorNote(date));
                if (item.Flag("comparable") && id.Length == 64)
                {
                    bool current = id == session.Baseline?.Id;
                    var compare = FileLink(current ? "比較元と同じ内容" : "比較元にする", () =>
                    {
                        var label = heading + (name == "" || name == file ? "" : " ／ " + name);
                        session.Baseline = (id, $"{label} ・ {date} ・ {id[..10]}");
                        Start(false);
                    });
                    compare.IsEnabled = !current;
                    card.Children.Add(compare);
                }
                if (!previous && session.Baseline != null)
                {
                    card.Children.Add(Paragraph("比較元からの変更", 15));
                    if (!item.TryGetProperty("changes", out var changes) || changes.ValueKind != JsonValueKind.Array)
                        card.Children.Add(InspectorNote("比較できません。両方の検査記録が必要です。"));
                    else if (changes.GetArrayLength() == 0)
                        card.Children.Add(InspectorNote("対象のコード・設定の追加や変更、所見の件数増加はありません。"));
                    else foreach (var change in changes.EnumerateArray())
                        card.Children.Add(Paragraph(InspectionDisplay.Label(change.GetString() ?? "")));
                }
                InspectionFindings(card, report);
                return card;
            }
            var prior = page.Rows("previous");
            if (prior.Length > 0)
            {
                var list = new StackPanel { Spacing = 12 };
                AppendBatch(list, prior, row => Card(row, true));
                details.Children.Add(new Expander { Header = $"ひとつ前の記録から比較元を選ぶ　{prior.Length} 件",
                    HorizontalAlignment = HorizontalAlignment.Stretch, Content = list });
            }
            var items = page.Rows("items").OrderBy(row => InspectionDisplay.Order(row.GetProperty("report"))).ToArray();
            AppendBatch(details, items, row => Card(row, false));
        }
        JsonObject DetailsCommand()
        {
            var command = new JsonObject { ["op"] = "inspectionDetails", ["path"] = path };
            if (session.Baseline is { } baseline) command["baseline"] = baseline.Id;
            return command;
        }
        async Task RefreshStored(Func<bool> latest)
        {
            int revision = detailRevision;
            bool Current() => latest() && !closed && !loading && client.Host == host && revision == detailRevision;
            try
            {
                if (!Current()) return;
                local ??= InspectionDisplay.CanRefresh(path, await Request("status"));
                if (local != true || !Current()) return;
                var page = await host.Send(DetailsCommand());
                if (!Current() || displayed is { } old && JsonElement.DeepEquals(old, page)) return;
                Draw(page);
            }
            catch (Exception) { /* Keep the visible report and its explicit reload action. */ }
        }
        async Task Read(bool run)
        {
            detailRevision++;
            loading = true;
            displayed = null;
            details.Children.Clear();
            actions.Children.Clear();
            scroll.ChangeView(null, 0, null, true);
            var command = DetailsCommand();
            status.Text = run ? "検査中…" : "記録を読み込んでいます…";
            if (run)
            {
                active = Guid.NewGuid().ToString("N");
                command["requestId"] = active;
                inspectionProgress = (n, total) => status.Text = $"検査中　{n:N0} / {total:N0} 件";
                dialog.CloseButtonText = nested ? "中止して戻る" : "中止して閉じる";
                actions.Children.Add(LiveButton("検査を中止", Cancel));
            }
            try
            {
                var page = await host.Send(command);
                if (closed) return;
                actions.Children.Clear();
                Draw(page);
            }
            catch (Exception error)
            {
                if (closed) return;
                actions.Children.Clear();
                status.Text = error is InvalidOperationException ? error.Message : "記録を読み込めませんでした。";
                actions.Children.Add(LiveButton("記録を再読込", () => Start(false)));
            }
            finally
            {
                active = null;
                inspectionProgress = null;
                loading = false;
                if (!closed) dialog.CloseButtonText = close;
                if (run)
                {
                    detailRevision++;
                    QueueInspectionSummaries();
                }
                if (!closed) _ = watcher?.Resume();
            }
        }
        dialog.Opened += (_, _) => { inspectionDetails = watcher; Start(false); };
        dialog.Closing += (_, _) => { closed = true; Cancel(); };
        try
        {
            await dialog.ShowAsync();
            await pending;
        }
        finally
        {
            watcher.Stop();
            if (inspectionDetails == watcher) inspectionDetails = null;
        }
    }

    private async Task InspectVisibleFiles(string[] paths)
    {
        if (paths.Length == 0) return;
        var host = Host;
        var counts = new InspectionDisplay.Counts();
        var name = Paragraph("");
        var summary = InspectorNote("");
        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(name);
        body.Children.Add(summary);
        body.Children.Add(InspectorNote("現在の一覧にある書庫と Unity パッケージを順番に検査します。Unity には渡しません。"));
        var dialog = new ContentDialog { Title = "一括検査", XamlRoot = XamlRoot, Content = body, CloseButtonText = "一括検査を中止" };
        string? active = null;
        bool cancelled = false, finished = false;
        int done = 0;
        dialog.Closing += (_, _) =>
        {
            if (finished) return;
            cancelled = true;
            if (active != null) host.CancelInspection(active);
        };
        async Task PresentBatch() => await dialog.ShowAsync();
        var open = PresentBatch();
        try
        {
            foreach (var path in paths)
            {
                if (cancelled || open.IsCompleted) break;
                active = Guid.NewGuid().ToString("N");
                name.Text = $"{done + 1} / {paths.Length} ファイルを検査中\n" + InspectionDisplay.Label(Path.GetFileName(path));
                summary.Text = counts.Summary;
                var page = await host.Send(new JsonObject { ["op"] = "inspectionDetails", ["path"] = path, ["requestId"] = active });
                counts.Add(page);
                active = null;
                done++;
            }
            name.Text = "検査終了";
        }
        catch (InvalidOperationException error)
        {
            if (!cancelled)
            {
                counts.Unknown++;
                name.Text = error.Message;
            }
        }
        finally
        {
            finished = true;
            dialog.CloseButtonText = "閉じる";
            summary.Text = $"{done} / {paths.Length} ファイル\n{counts.Summary}";
            QueueInspectionSummaries();
        }
        await open;
        if (cancelled) LiveMessage($"一括検査を中止しました。{done} / {paths.Length} ファイル\n{counts.Summary}", InfoBarSeverity.Warning);
    }
}
