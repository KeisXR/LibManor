using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Recovery must also work before the library has been opened.
    private FrameworkElement HistoryRecovery(DesktopHost recoveryHost, Action back, HistoryStoreTarget? target) =>
        new RecoveryView(this, recoveryHost, back, target).Build();

    private sealed partial class RecoveryView
    {
        private readonly MainPage page;
        private readonly DesktopHost recoveryHost;
        private readonly Action back;
        private readonly Grid root = new() { RowSpacing = 10 };
        private readonly StackPanel body = new() { Spacing = 12, Padding = new Thickness(0, 0, 14, 26) };
        private readonly ContentControl controls = new() { HorizontalContentAlignment = HorizontalAlignment.Stretch };
        private readonly StackPanel stores = new() { Spacing = 8 };
        private readonly StackPanel timeline = new() { Spacing = 10 };
        private readonly StackPanel rescue = new() { Spacing = 8 };
        private readonly StackPanel protection = new() { Spacing = 8 };
        private readonly TextBlock selectedPath = InspectorNote("");
        private readonly Expander protectionDetails;
        private readonly TextBox destination = new()
        {
            PlaceholderText = @"例　D:\復元先\Project-救出"
        };
        private readonly TextBlock progressText = InspectorNote("");
        private readonly ProgressBar progress = new();
        private readonly StackPanel activity = new() { Spacing = 5, Visibility = Visibility.Collapsed };
        private readonly InfoBar notice = new() { IsOpen = false, IsClosable = true };
        private readonly Button stop = new() { Content = "処理を中断…", Visibility = Visibility.Collapsed };
        private readonly Button leave = new() { Content = "戻る" };
        private readonly Button locate = new() { Content = "履歴フォルダを指定…", Visibility = Visibility.Collapsed };
        private readonly Button refresh = new() { Content = "一覧を更新" };
        private JsonElement selected;
        private HistoryStoreTarget? target;
        private JsonElement[] points = [];
        private bool backups;
        private string StoreId => selected.Text("storeId");
        private string StoreName => selected.Text("displayName");
        private bool Active => root.IsLoaded && DesktopHost.IsTrial;

        internal RecoveryView(MainPage page, DesktopHost recoveryHost, Action back, HistoryStoreTarget? target)
        {
            this.page = page;
            this.recoveryHost = recoveryHost;
            protectionDetails = SavedDetails("元のプロジェクトを移動・紛失した場合の設定", protection);
            this.back = back;
            this.target = target;
        }

        internal FrameworkElement Build()
        {
            var header = new StackPanel { Spacing = 8 };
            var actions = new CommandStrip { Spacing = 8 };
            ToolTipService.SetToolTip(locate, "試用版の LibManor-Trial-History またはその直下の履歴フォルダを選択します。");
            actions.Children.Add(locate);
            actions.Children.Add(refresh);
            var title = LibraryPages.Band(InspectorHeading("保存済み履歴の独立救出", 22), actions, 550);
            var bar = new Grid { ColumnSpacing = 12 };
            bar.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            bar.ColumnDefinitions.Add(new ColumnDefinition());
            bar.Children.Add(leave);
            Grid.SetColumn(title, 1);
            bar.Children.Add(title);
            header.Children.Add(bar);
            activity.Children.Add(LibraryPages.Line(progressText, stop));
            activity.Children.Add(progress);
            header.Children.Add(activity);
            header.Children.Add(new ScrollViewer { Content = notice, MaxHeight = 125 });
            root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            root.RowDefinitions.Add(new RowDefinition());
            root.Children.Add(header);
            controls.Content = body;
            var scroll = new ScrollViewer
            {
                Content = controls, HorizontalScrollMode = ScrollMode.Disabled,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            Grid.SetRow(scroll, 1);
            root.Children.Add(scroll);
            BuildDestination();
            leave.Click += (_, _) => { if (!page.recoveryBusy) back(); };
            locate.Click += async (_, _) => await Run("履歴フォルダを選択しています", async () =>
            {
                if (await page.PickImportPath(true) is { Length: > 0 } path && Active) await AddRoot(path);
            });
            refresh.Click += async (_, _) => await Run("保存先を確認しています", LoadStores);
            root.Loaded += async (_, _) => await Run("保存先を確認しています", LoadStores);
            return root;
        }

        private Button Work(string label, string message, Func<Task> task)
        {
            var button = new Button { Content = label };
            button.Click += async (_, _) => await Run(message, task);
            return button;
        }

        private void Notify(string title, string message = "", InfoBarSeverity severity = InfoBarSeverity.Success)
        {
            notice.Title = title;
            notice.Message = message;
            notice.Severity = severity;
            notice.IsOpen = true;
        }

        private void BusyText(string message)
        {
            progressText.Text = message + "…";
            progress.IsIndeterminate = true;
        }

        private async Task Run(string message, Func<Task> task)
        {
            if (!Active || page.recoveryBusy) return;
            page.recoveryBusy = true;
            controls.IsEnabled = leave.IsEnabled = locate.IsEnabled = refresh.IsEnabled = false;
            notice.IsOpen = false;
            activity.Visibility = Visibility.Visible;
            BusyText(message);
            try { await task(); }
            catch (Exception error)
            {
                if (Active) Notify("救出の操作を完了できませんでした",
                    error is InvalidOperationException ? error.Message : "保存先とフォルダーを確認し、一覧を更新してください。", InfoBarSeverity.Error);
            }
            finally
            {
                page.recoveryBusy = false;
                activity.Visibility = Visibility.Collapsed;
                progress.IsIndeterminate = false;
                controls.IsEnabled = leave.IsEnabled = locate.IsEnabled = refresh.IsEnabled = true;
            }
        }

        private async Task<JsonElement> Send(string action, JsonObject? args = null)
        {
            if (!Active) throw new InvalidOperationException("履歴の救出画面を開き直してください。");
            args ??= new JsonObject();
            args["op"] = "historyRecovery";
            args["action"] = action;
            if (action is not ("status" or "stores" or "addRoot"))
            {
                if (StoreId == "") throw new InvalidOperationException("救出する履歴を選択してください。");
                args["storeId"] = StoreId;
            }
            var expected = action switch
            {
                "stores" or "addRoot" => "local-history-recovery-stores",
                "points" => "local-history-recovery-points",
                "plan" => "local-history-plan",
                "export" or "resume" => "local-history-export",
                _ => null
            };
            var queue = root.DispatcherQueue;
            string label = progressText.Text.TrimEnd('…');
            bool listening = true;
            void Report(string job, int current, int total, string state)
            {
                if (job != expected || state != "running") return;
                queue.TryEnqueue(() =>
                {
                    if (!listening || !Active) return;
                    progress.IsIndeterminate = total <= 0;
                    progress.Maximum = Math.Max(total, 1);
                    progress.Value = Math.Clamp(current, 0, Math.Max(total, 1));
                    progressText.Text = total > 0 ? $"{label}　{current:N0} / {total:N0}" : $"{label}　{current:N0} 件";
                });
            }
            if (expected != null) recoveryHost.Progress += Report;
            try
            {
                var reply = await recoveryHost.Send(args);
                if (!Active) throw new InvalidOperationException("履歴の救出画面を開き直してください。");
                return reply;
            }
            finally
            {
                listening = false;
                if (expected != null) recoveryHost.Progress -= Report;
            }
        }

        private async Task AddRoot(string folder)
        {
            var path = LocalImportPath(folder);
            var details = Paragraph($"選んだフォルダ\n{path}\n\n同じ保存先にある試用版の履歴を、アプリを閉じるまで救出用の一覧に追加します。記録設定は変更せず、自動記録も開始しません。");
            if (!await Confirm("履歴を救出用の一覧に追加しますか？", details, "一覧に追加")) return;
            BusyText("履歴の保存先を確認しています");
            var reply = await Send("addRoot", new JsonObject { ["storePath"] = path, ["confirmed"] = true });
            await LoadStores(reply, path);
        }

        private Task LoadStores() => LoadStores(null, "");

        private async Task LoadStores(JsonElement? added, string picked)
        {
            BusyText("保存先を確認しています");
            body.Children.Clear();
            stores.Children.Clear();
            timeline.Children.Clear();
            body.Children.Add(Paragraph("試用版で保存した履歴を新しいフォルダーに取り出します。元のプロジェクトやライブラリは変更しません。"));
            var status = await Send("status");
            locate.Visibility = If(status.Flag("supported"));
            if (!status.Flag("supported"))
            {
                body.Children.Add(Paragraph("このビルドでは履歴を救出できません。対応する Windows 試用版を使用してください。"));
                return;
            }
            if (status.Text("dbError") is { Length: > 0 } dbError)
                body.Children.Add(Warning("ライブラリを開けませんでした。履歴の救出は続けられます。", dbError));
            if (status.Text("registryError") is { Length: > 0 } registryError)
                body.Children.Add(Warning("記録対象の設定を読み込めません。", registryError));
            if (status.Text("locationError") is { Length: > 0 } locationError)
                body.Children.Add(Warning("保存先の登録を読み込めません。救出する履歴フォルダを指定できます。", locationError));
            var candidates = status.Rows("recoveryCandidates");
            if (candidates.Length > 0)
            {
                body.Children.Add(InspectorHeading("保存先の候補", 17));
                foreach (var candidate in candidates)
                {
                    var path = DisplayPath(candidate.GetString() ?? "");
                    var add = Work("救出用の一覧に追加…", "履歴の保存先を確認しています", () => AddRoot(path));
                    AutomationProperties.SetName(add, path + " を救出用の一覧に追加…");
                    body.Children.Add(LibraryPages.Band(Paragraph(path, 13), add, 510));
                }
            }
            var reply = added ?? await Send("stores");
            var options = reply.Rows("stores");
            var unreadable = reply.Rows("unreadableStores");
            body.Children.Add(InspectorHeading("保存済み履歴ストア", 17));
            if (unreadable.Length > 0)
            {
                var failures = new StackPanel { Spacing = 6 };
                foreach (var item in unreadable)
                    failures.Children.Add(Paragraph(DisplayPath(item.Text("storePath")) + "\n" + item.Text("error"), 13));
                body.Children.Add(SavedDetails($"読み込めない履歴　{unreadable.Length:N0} 件", failures, options.Length == 0));
            }
            if (options.Length == 0)
            {
                body.Children.Add(InspectorNote("履歴の保存先　" + DisplayPath(status.Text("historyRoot"))));
                selected = default;
                destination.Text = "";
                protectionDetails.IsExpanded = false;
                body.Children.Add(InspectorNote("読み込める履歴ストアがありません。"));
                return;
            }
            body.Children.Add(stores);
            body.Children.Add(ImportDivider());
            body.Children.Add(rescue);
            body.Children.Add(ImportDivider());
            body.Children.Add(timeline);
            var current = target?.Resolve(options) ?? options[0];
            if (added != null)
            {
                // A specific project chosen in the picker takes precedence over its siblings.
                var addedRoot = reply.Text("addedRoot");
                var match = SamePath(picked, addedRoot)
                    ? options.FirstOrDefault(s => SamePath(Path.GetDirectoryName(s.Text("storePath")) ?? "", addedRoot))
                    : options.FirstOrDefault(s => SamePath(s.Text("storePath"), picked));
                if (match.ValueKind == JsonValueKind.Object)
                {
                    current = match;
                    Notify("救出用の一覧に追加しました", DisplayPath(addedRoot));
                }
                else current = default;
            }
            if (current.ValueKind != JsonValueKind.Object)
            {
                selected = default;
                points = [];
                destination.Text = "";
                rescue.Visibility = Visibility.Collapsed;
                protectionDetails.IsExpanded = false;
                DrawChoices(options);
                Notify("指定した履歴を確認できません", "保存先を確認して一覧を更新するか、救出する履歴を選び直してください。", InfoBarSeverity.Warning);
                return;
            }
            await SelectStore(options, current);
        }

        private static InfoBar Warning(string title, string message) => new()
        {
            Severity = InfoBarSeverity.Warning, Title = title, Message = message, IsOpen = true, IsClosable = false
        };

        private async Task SelectStore(JsonElement[] options, JsonElement store)
        {
            if (store.Text("storeId") != StoreId || !SamePath(selected.Text("storePath"), store.Text("storePath")))
            {
                destination.Text = "";
                backups = store.Number("livePoints") == 0 && store.Number("workingBackups") > 0;
            }
            selected = store;
            target = HistoryStoreTarget.From(store);
            rescue.Visibility = Visibility.Visible;
            DrawChoices(options);
            selectedPath.Text = "履歴の保存先　" + DisplayPath(selected.Text("storePath"));
            if (selected.Text("sourcePath") is { Length: > 0 } source)
                stores.Children.Add(InspectorNote("記録時のプロジェクト　" + DisplayPath(source)));
            await LoadPoints(false);
        }

        private void DrawChoices(JsonElement[] options)
        {
            stores.Children.Clear();
            var choices = new CommandStrip { Spacing = 6 };
            foreach (var option in options)
            {
                var count = option.Number("workingBackups");
                string name = $"{option.Text("displayName")}（履歴 {option.Number("livePoints"):N0} 件" +
                    (count > 0 ? $"・バックアップ {count:N0} 件" : "") + "）";
                var choose = Work(name, "保存時点を読み込んでいます", () => SelectStore(options, option));
                choose.Content = new TextBlock { Text = name, TextWrapping = TextWrapping.Wrap };
                AutomationProperties.SetName(choose, name);
                if (option.Text("storeId") == StoreId) choose.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
                ToolTipService.SetToolTip(choose, DisplayPath(option.Text("storePath")));
                choices.Children.Add(choose);
            }
            stores.Children.Add(choices);
        }

        private async Task LoadPoints(bool verify)
        {
            timeline.Children.Clear();
            points = [];
            BusyText(verify ? "全時点を検証しています" : "保存時点を読み込んでいます");
            var data = await Send("points", new JsonObject { ["verify"] = verify });
            if (!SamePath(selected.Text("storePath"), data.Text("storePath")))
                throw new InvalidOperationException("選択中の履歴と一致しません。一覧を更新してください。");
            points = data.Rows("points").OrderByDescending(p => p.Number("generation")).ToArray();
            if (data.Text("protectionWarning") is { Length: > 0 } warning)
            {
                protectionDetails.IsExpanded = true;
                timeline.Children.Add(Warning("保護情報を確認してください", warning));
            }
            if (data.Number("recoveredHeld") > 0)
                timeline.Children.Add(InspectorNote($"保存結果を確認できない記録が {data.Number("recoveredHeld"):N0} 件あります。"));
            if (data.Number("recoveredPublished") > 0)
                timeline.Children.Add(InspectorNote($"処理中だった記録を {data.Number("recoveredPublished"):N0} 件確認しました。"));
            var pending = data.Rows("incompleteExports");
            if (pending.Length > 0) timeline.Children.Add(InspectorHeading("中断中の復元", 17));
            foreach (var output in pending) Pending(output);
            var check = Work("全時点を検証", "全時点を検証しています", () => LoadPoints(true));
            check.IsEnabled = points.Length > 0;
            timeline.Children.Add(LibraryPages.Band(InspectorHeading("保存時点の一覧", 17), check, 340));
            var rows = new StackPanel { Spacing = 9 };
            int working = points.Count(p => p.Text("reason") == "working_backup");
            timeline.Children.Add(LibraryPages.Choices("救出する履歴の種類",
                [$"改変履歴　{points.Length - working:N0}", $"作業中のバックアップ　{working:N0}"], backups ? 1 : 0,
                choice => { backups = choice == 1; ShowRows(rows); }));
            timeline.Children.Add(rows);
            ShowRows(rows);
            if (verify)
            {
                int missing = points.Count(p => p.Text("status") == "missing");
                Notify("全時点を検証しました", $"検証済み {points.Count(p => p.Text("status") == "verified"):N0} 件　破損・不足 {missing:N0} 件",
                    missing > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
            }
        }

        private static string Verification(JsonElement point) => point.Text("status") switch
        {
            "verified" => "復元可", "missing" => "破損・不足", _ => "未検証"
        };

        private static string Description(JsonElement point) =>
            $"世代 {point.Number("generation")}　{HistoryReason(point)}　{HistoryTime(point.Text("capturedAt"))}";

        private void ShowRows(StackPanel rows)
        {
            rows.Children.Clear();
            var indices = Enumerable.Range(0, points.Length)
                .Where(i => (points[i].Text("reason") == "working_backup") == backups).ToArray();
            if (indices.Length == 0)
                rows.Children.Add(InspectorNote(backups ? "作業中のバックアップはありません。" : "保存済みの改変履歴はありません。"));
            int shown = 0;
            void More()
            {
                int end = Math.Min(shown + 20, indices.Length);
                for (; shown < end; shown++)
                {
                    int index = indices[shown];
                    rows.Children.Add(ImportDivider());
                    rows.Children.Add(PointRow(index));
                }
                if (shown >= indices.Length) return;
                var next = new Button { Content = $"さらに表示（残り {indices.Length - shown:N0} 件）" };
                next.Click += (_, _) => { rows.Children.Remove(next); More(); };
                rows.Children.Add(next);
            }
            More();
        }

        private FrameworkElement PointRow(int index)
        {
            var line = new StackPanel { Spacing = 4 };
            string id = points[index].Text("pointId");
            var label = InspectorHeading(Description(points[index]));
            var status = InspectorNote("");
            var plan = Work("別フォルダへの復元を計画…", "復元計画を確認しています", () => Plan(points[index]));
            void Draw()
            {
                var point = points[index];
                status.Text = Verification(point) + (point.Flag("protected") ? "　保護中" : "") + "　" + id[..Math.Min(id.Length, 8)];
                plan.IsEnabled = id != "" && point.Text("status") != "missing";
            }
            Draw();
            var verify = Work("この時点を検証", "保存したファイルを検証しています", async () =>
            {
                var result = await Send("describe", new JsonObject { ["pointId"] = id });
                if (result.Text("pointId") != id || result.Number("generation") != points[index].Number("generation"))
                    throw new InvalidOperationException("選択した世代を確認できません。一覧を更新してください。");
                points[index] = result;
                Draw();
                Notify(label.Text, Verification(result), result.Text("status") == "verified" ? InfoBarSeverity.Success : InfoBarSeverity.Warning);
            });
            verify.IsEnabled = id.Length > 0;
            AutomationProperties.SetName(verify, label.Text + " を検証");
            AutomationProperties.SetName(plan, label.Text + " を別フォルダへ復元");
            line.Children.Add(label);
            line.Children.Add(status);
            var actions = new CommandStrip { Spacing = 6 };
            actions.Children.Add(verify);
            actions.Children.Add(plan);
            return LibraryPages.Band(line, actions, 725);
        }
    }
}
