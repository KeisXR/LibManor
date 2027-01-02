using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Names can come from another PC. Expose control characters in the UI,
    // keeping the original spelling (including NFC/NFD) for the reviewed choice.
    private static string ResolutionLabel(string value) =>
        System.Text.RegularExpressions.Regex.Replace(value, @"[\p{Cc}\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]",
            match => $"\\u{(int)match.Value[0]:X4}");

    private static string ResolutionTime(string value) =>
        DateTimeOffset.TryParse(value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var time)
            ? time.ToLocalTime().ToString("yyyy/MM/dd HH:mm:ss 'UTC'zzz", CultureInfo.InvariantCulture) : "—";

    private static string[] ResolutionLines(JsonElement source, string field) =>
        source.Rows(field).Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString()!).ToArray();

    private static string[] ResolutionMessages(JsonElement report) =>
        ResolutionLines(report, "messages").Where(line => !line.StartsWith("unity:", StringComparison.Ordinal)).ToArray();

    private static InfoBar ResolutionNotice(string message, InfoBarSeverity severity = InfoBarSeverity.Warning) =>
        new() { IsOpen = true, IsClosable = false, Severity = severity, Content = Paragraph(message) };

    private static StackPanel ResolutionBody(SyncReview target, string problem)
    {
        var body = new StackPanel { Spacing = 10 };
        body.Children.Add(InspectorHeading(ResolutionLabel(target.Name), 17));
        if (problem.Length > 0) body.Children.Add(ResolutionNotice(problem));
        return body;
    }

    private static Border ResolutionCard(StackPanel content) => new()
    {
        BorderBrush = SettingsBrush("FieldBorderBrush"), BorderThickness = new(1),
        CornerRadius = new(8), Padding = new(12), Child = content
    };

    // Leave the action buttons and the number of outstanding decisions visible
    // even when the project has hundreds of changes or very long paths.
    private ContentDialog ResolutionDialog(string title, StackPanel body, string primary, StackPanel? footer = null)
    {
        var content = new StackPanel { Spacing = 10 };
        var scroll = new ScrollViewer
        {
            Content = body, Padding = new(0, 0, 12, 0), HorizontalContentAlignment = HorizontalAlignment.Stretch,
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        content.Children.Add(scroll);
        if (footer != null) content.Children.Add(footer);
        var dialog = Prompt(title, content, primary);
        dialog.DefaultButton = ContentDialogButton.None;
        dialog.CloseButtonText = "閉じる";
        double width = footer == null ? 570 : 820;
        dialog.Resources["ContentDialogMaxWidth"] = width;
        void Fit()
        {
            content.Width = Math.Clamp(ActualWidth - 116, 250, width - 60);
            scroll.MaxHeight = Math.Clamp(ActualHeight - (footer == null ? 235 : 330), 150, 550);
        }
        void Resize(object sender, SizeChangedEventArgs args) => Fit();
        Fit();
        content.Loaded += (_, _) =>
        {
            // The Windows popup template can keep its app-level width limit
            // after the dialog moves out of the page's visual tree.
            for (var node = VisualTreeHelper.GetParent(content); node != null; node = VisualTreeHelper.GetParent(node))
            {
                if (node is not FrameworkElement { Name: "BackgroundElement" } background) continue;
                background.MaxWidth = width;
                break;
            }
            Fit();
            SizeChanged += Resize;
        };
        content.Unloaded += (_, _) => SizeChanged -= Resize;
        return dialog;
    }

    private Task<bool> ConfirmResolution(string title, string details, string accept) =>
        ConfirmLive(title, new ScrollViewer
        {
            Content = Paragraph(details), MaxHeight = Math.Clamp(ActualHeight - 245, 150, 430)
        }, accept);

    private async Task ResolutionResult(SyncReview target, string text, bool ok)
    {
        var body = ResolutionBody(target, "");
        body.Children.Add(ResolutionNotice(text, ok ? InfoBarSeverity.Success : InfoBarSeverity.Warning));
        await ResolutionDialog(ok ? "同期の結果" : "同期の結果を確認してください", body, "").ShowAsync();
    }

    private static StackPanel ConflictSide(JsonElement file, string side, string label)
    {
        var panel = new StackPanel { Spacing = 3 };
        if (!file.TryGetProperty(side, out var change) || change.ValueKind != JsonValueKind.Object)
        {
            panel.Children.Add(InspectorNote(label + "　変更なし"));
            return panel;
        }
        panel.Children.Add(InspectorHeading(label + "　" + ResolutionLabel(change.Text("host"))));
        var size = change.TryGetProperty("size", out var bytes) && bytes.ValueKind == JsonValueKind.Number
            ? FormatSize(change.Number("size")) : "—";
        panel.Children.Add(Paragraph(change.Text("kind") + " ・ " + size + (change.Flag("lfs") ? " ・ LFS" : "")));
        string time = change.Text("mtime") is { Length: > 0 } mtime ? mtime : change.Text("committed_at");
        panel.Children.Add(InspectorNote("変更日時　" + ResolutionTime(time)));
        string commit = change.Text("commit");
        panel.Children.Add(InspectorNote("コミット　" + commit[..Math.Min(commit.Length, 8)]));
        return panel;
    }

    private async Task ShowSyncConflict(SyncReview target, bool fromNotice = false)
    {
        var view = await target.Read("conflictView");
        if (fromNotice && view.Text("phase") != "paused-conflict") return;
        var choices = new Dictionary<string, string>(StringComparer.Ordinal);
        string problem = "";
        while (true)
        {
            var files = view.Rows("files");
            var conflicts = files.Where(f => f.Flag("conflict")).Select(f => f.Text("path")).ToArray();
            var branch = view.Text("branch");
            bool active = view.Text("phase") == "paused-conflict" && view.Text("review") != "" &&
                conflicts.Length == view.Number("conflict_count");
            var body = ResolutionBody(target, problem);
            body.Children.Add(Paragraph("ファイルごとに、このPCと相手のどちらを採用するか選びます。採用しない側も退避ブランチと履歴に残ります。ファイルの中身は混ぜません。"));
            if (!active)
                body.Children.Add(InspectorHeading(view.Text("message") is { Length: > 0 } message ? message : "いま解決できる競合はありません。"));
            if (branch != "") body.Children.Add(InspectorNote("退避ブランチ　" + ResolutionLabel(branch)));
            var footer = new StackPanel { Spacing = 6 };
            var dialog = ResolutionDialog("競合の解決", body, "この内容で確定", footer);
            var pending = InspectorHeading("");
            AutomationProperties.SetLiveSetting(pending, AutomationLiveSetting.Polite);
            var visible = new List<(RadioButton Local, RadioButton Remote)>();
            bool bulk = false;
            void Update()
            {
                int left = conflicts.Length - choices.Count;
                pending.Text = $"競合 {conflicts.Length:N0} 件 ・ 未選択 {left:N0} 件 ・ 片方だけの変更 {files.Length - conflicts.Length:N0} 件";
                dialog.IsPrimaryButtonEnabled = active && left == 0 && files.Length > 0;
            }
            void ChooseAll(string take)
            {
                bulk = true;
                foreach (string path in conflicts) choices[path] = take;
                foreach (var row in visible) (take == "local" ? row.Local : row.Remote).IsChecked = true;
                bulk = false;
                Update();
            }
            if (active && conflicts.Length > 0)
            {
                var all = new CommandStrip { Spacing = 6 };
                all.Children.Add(LiveButton("すべてこのPCを採用", () => ChooseAll("local")));
                all.Children.Add(LiveButton("すべて相手を採用", () => ChooseAll("remote")));
                footer.Children.Add(all);
            }
            footer.Children.Add(pending);
            AppendBatch(body, files, file =>
            {
                string path = file.Text("path");
                var card = new StackPanel { Spacing = 8 };
                card.Children.Add(InspectorHeading(ResolutionLabel(path), 15));
                var sides = BrowseControls.Line(BrowseControls.Star, BrowseControls.Star);
                BrowseControls.Place(sides, ConflictSide(file, "local", "このPC"), 0);
                BrowseControls.Place(sides, ConflictSide(file, "remote", "相手"), 1);
                card.Children.Add(sides);
                if (file.Flag("conflict"))
                {
                    RadioButton Choice(string take, string label)
                    {
                        var radio = new RadioButton { Content = label, IsEnabled = active, IsChecked = choices.GetValueOrDefault(path) == take };
                        AutomationProperties.SetName(radio, ResolutionLabel(path) + " で" + label + "を採用");
                        radio.Checked += (_, _) => { if (!bulk) { choices[path] = take; Update(); } };
                        return radio;
                    }
                    var local = Choice("local", "このPC");
                    var remote = Choice("remote", "相手");
                    visible.Add((local, remote));
                    var options = BrowseControls.Line(BrowseControls.Star, BrowseControls.Star);
                    BrowseControls.Place(options, local, 0);
                    BrowseControls.Place(options, remote, 1);
                    card.Children.Add(options);
                }
                else card.Children.Add(InspectorNote(file.Text("default_take") == "local" ? "このPCの変更を反映" : "相手の変更を反映"));
                return ResolutionCard(card);
            });
            Update();
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || !dialog.IsPrimaryButtonEnabled) return;
            var picked = new JsonArray();
            int localCount = 0;
            foreach (string path in conflicts)
            {
                if (!choices.TryGetValue(path, out string? take) || take is not ("local" or "remote"))
                    throw new InvalidOperationException("まだ選んでいないファイルがあります。");
                if (take == "local") localCount++;
                picked.Add(new JsonObject { ["path"] = path, ["take"] = take });
            }
            string details = $"「{ResolutionLabel(target.Name)}」の競合を解決します。\nこのPCを採用 {localCount:N0} 件 ・ 相手を採用 {picked.Count - localCount:N0} 件\n" +
                $"片方だけの変更 {files.Length - picked.Count:N0} 件はそのまま反映します。\n" +
                $"採用しない側も退避ブランチ{(branch == "" ? "" : "（" + ResolutionLabel(branch) + "）")}と履歴に残ります。ファイルの中身は混ぜません。\n" +
                "確定すると、取得・復元・送信まで続けて行います。";
            if (!await ConfirmResolution("選んだ内容で確定しますか？", details, "確定して送信")) continue;
            try
            {
                var report = await target.Apply("conflictApply", view.Text("review"), new JsonObject { ["choices"] = picked });
                string phase = report.Text("phase");
                bool sent = report.Flag("pushed");
                var messages = ResolutionMessages(report);
                if (phase == "synced")
                {
                    await ResolutionResult(target, sent ? "選んだ内容で確定し、送信しました。" : "確定しました。" + messages.LastOrDefault(), true);
                    return;
                }
                if (sent || phase == "pending-push")
                {
                    string outcome = sent ? "選んだ内容で確定し、送信しました" : "確定しました。送信が残っています";
                    await ResolutionResult(target, string.Join("\n", messages.Prepend($"{outcome}（{phase}）。")), false);
                    return;
                }
                problem = string.Join("\n", messages.Prepend($"適用は完了していません（{phase}）。"));
            }
            catch (InvalidOperationException error) { problem = error.Message; }
            // A write consumes its review. Keep choices only for the exact same
            // conflict, never for a different revision of a familiar path.
            var fresh = await target.Read("conflictView");
            if (branch != fresh.Text("branch") || !fresh.TryGetProperty("files", out var rows) ||
                !JsonElement.DeepEquals(view.GetProperty("files"), rows))
            {
                choices.Clear();
                problem += "\n競合の内容が変わりました。ファイルごとに確認し直してください。";
            }
            view = fresh;
        }
    }

    private async Task ShowSyncRecovery(SyncReview target)
    {
        string problem = "";
        while (true)
        {
            var view = await target.Read("recoverView");
            bool pending = view.Flag("open_unsynced");
            bool open = view.Flag("unity_open");
            var body = ResolutionBody(target, problem);
            problem = "";
            if (!pending) body.Children.Add(Paragraph("復帰が必要な状態ではなくなっています。"));
            else
            {
                if (open) body.Children.Add(ResolutionNotice("Unity が開いています。閉じてから「読み直す」を押してください。"));
                body.Children.Add(Paragraph("前回の同期は Unity を開いた時点で止まっています。自動で記録はしません。どちらを選んでも、次に開くときに Unity が Library を作り直すことがあります。"));
                body.Children.Add(InspectorHeading("同期をやり直す"));
                body.Children.Add(InspectorNote("途中だった LFS の取得とパッケージの復元をやり直し、自動同期に戻ります。何度行っても結果は同じです。"));
                body.Children.Add(InspectorHeading("この状態を記録する"));
                body.Children.Add(InspectorNote("今のフォルダーの内容をこのPCの変更として記録し、自動同期に戻ってサーバーへ送ります。"));
            }
            var changes = ResolutionLines(view, "changes");
            long more = view.Number("more_changes"), count = changes.Length + more;
            if (pending && count > 0)
            {
                body.Children.Add(InspectorHeading($"このPCの変更　{count:N0} 件", 15));
                body.Children.Add(InspectorNote("「この状態を記録する」で以下の変更が記録されます。"));
                foreach (string line in changes) body.Children.Add(Paragraph(ResolutionLabel(line), 13));
                if (more > 0) body.Children.Add(InspectorNote($"ほか {more:N0} 件"));
            }
            else if (pending) body.Children.Add(InspectorNote("このPCに未記録の変更はありません。"));

            // The host compares the complete preview, including unity_open.
            // Closing Unity makes the old review stale. Read again before offering either write.
            var dialog = ResolutionDialog("同期の途中で Unity が開かれました", body,
                !pending ? "" : open ? "読み直す" : "同期をやり直す");
            if (pending && !open) dialog.SecondaryButtonText = "この状態を記録する";
            var result = await dialog.ShowAsync();
            if (!pending || result == ContentDialogResult.None) return;
            if (open) continue;
            if (view.Text("review") == "") throw new InvalidOperationException("復帰の内容を読み直してください。");
            bool record = result == ContentDialogResult.Secondary;
            if (record && !await ConfirmResolution("この状態を記録しますか？",
                $"「{ResolutionLabel(target.Name)}」の今のフォルダーの内容を、このPCの変更として記録（commit）します。変更は {count:N0} 件です。\n" +
                "そのあと自動同期に戻り、サーバーへ送ります。ほかの PC にも変更が届きます。", "この状態を記録する")) continue;
            try
            {
                var report = await target.Apply("recoverOpen", view.Text("review"),
                    new JsonObject { ["choice"] = record ? "record" : "retry" });
                var messages = ResolutionMessages(report);
                string phase = report.Text("phase");
                if (phase == "open-unsynced")
                {
                    problem = string.Join("\n", messages.Prepend("復帰は完了していません。"));
                    continue;
                }
                string text = record
                    ? report.Flag("committed")
                        ? "今の状態を記録しました。自動同期に戻り、次の周期でサーバーへ送ります。"
                        : "記録する変更はありませんでした。自動同期に戻りました。"
                    : phase == "synced" ? "同期をやり直し、最新になりました。自動同期に戻りました。"
                        : $"同期をやり直しました（{phase}）。自動同期に戻り、続きを行います。";
                await ResolutionResult(target, phase == "synced" ? text : string.Join("\n", messages.Prepend(text)),
                    record || phase == "synced");
                return;
            }
            catch (InvalidOperationException error) { problem = error.Message; }
        }
    }

    private static string NameCandidateLabel(JsonElement candidate)
    {
        var parts = new List<string>
        {
            candidate.Text("form") switch { "NFC" => "通常の形式（NFC）", "NFD" => "macOS 形式（NFD）", _ => "混在した形式" }
        };
        if (!candidate.Flag("on_disk")) parts.Add("フォルダーにありません");
        else if (candidate.Text("alias_of") is { Length: > 0 } alias) parts.Add("このPCでは " + ResolutionLabel(alias) + " と同じファイル");
        if (candidate.TryGetProperty("size", out var bytes) && bytes.ValueKind == JsonValueKind.Number)
            parts.Add(FormatSize(candidate.Number("size")));
        if (candidate.Text("modified") is { Length: > 0 } modified) parts.Add("更新 " + ResolutionTime(modified));
        if (!candidate.Flag("in_head")) parts.Add("未記録");
        if (candidate.Text("content") is { Length: > 0 } content) parts.Add("内容 " + content);
        return string.Join(" ・ ", parts);
    }

    private static Border NameRepairCard(JsonElement group, Dictionary<string, string> choices, Action update)
    {
        string id = group.Text("id");
        string name = ResolutionLabel(group.Text("path"));
        bool select = group.Flag("needs_choice");
        string kind = group.Text("kind") switch
        {
            "case" => "大文字・小文字だけが違う",
            "unicode" => "濁点などの文字コードだけが違う",
            _ => "文字コードと大文字・小文字が違う"
        };
        var card = new StackPanel { Spacing = 7 };
        card.Children.Add(InspectorHeading(name, 15));
        card.Children.Add(InspectorNote(kind + "名前です。" +
            (select ? "中身が違います。残す方を選んでください。" : group.Flag("same_content") ? "中身は同じなので、1 つだけ残します。" : "")));
        var options = new StackPanel { Spacing = 6 };
        foreach (var candidate in group.Rows("candidates"))
        {
            string path = candidate.Text("path");
            string display = ResolutionLabel(path);
            string detail = NameCandidateLabel(candidate);
            if (!select || !candidate.Flag("on_disk") || candidate.Text("alias_of") != "" || path == "")
            {
                options.Children.Add(InspectorNote(display + "\n" + detail));
                continue;
            }
            var label = new StackPanel { Spacing = 3 };
            var filename = Paragraph(display);
            filename.IsTextSelectionEnabled = false;
            label.Children.Add(filename);
            label.Children.Add(InspectorNote(detail));
            var radio = new RadioButton
            {
                Content = label, IsChecked = choices.GetValueOrDefault(id) == path,
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            AutomationProperties.SetName(radio, name + " で残す方　" + display + "　" + detail);
            radio.Checked += (_, _) => { choices[id] = path; update(); };
            options.Children.Add(radio);
        }
        card.Children.Add(options);
        if (group.TryGetProperty("meta", out var meta) && meta.ValueKind == JsonValueKind.Object)
        {
            string guid = meta.Text("guid");
            card.Children.Add(Paragraph(guid == "" ? ".meta は選んだ方の GUID を残します。" :
                meta.Text("guid_source") == "head" ? $".meta は記録にある GUID（{guid}）を残します。" : $".meta は GUID {guid} を残します。", 13));
            if (meta.Text("note") is { Length: > 0 } note) card.Children.Add(InspectorHeading(note));
        }
        return ResolutionCard(card);
    }

    private async Task ShowSyncNameRepair(SyncReview target)
    {
        var plan = await target.Read("nameRepairView");
        var choices = new Dictionary<string, string>(StringComparer.Ordinal);
        string problem = "";
        while (true)
        {
            var groups = plan.Rows("groups");
            var renames = plan.Rows("renames");
            var blocking = ResolutionLines(plan, "blocking");
            var required = groups.Where(g => g.Flag("needs_choice")).ToArray();
            var body = ResolutionBody(target, problem);
            body.Children.Add(Paragraph("濁点などの文字コードや大文字・小文字が違う名前を、別の PC では同じ名前として扱うことがあります。名前を 1 つにそろえ、濁点などは通常の形式（NFC）にします。"));
            body.Children.Add(InspectorNote("Unity を閉じてから実行してください。.meta はほかのアセットが参照する GUID を優先します。外したファイルは .git の中に写して残します。まとめる前の状態には「履歴・過去に戻す」で戻せます。"));
            if (blocking.Length > 0) body.Children.Add(ResolutionNotice("まとめられない理由\n" + string.Join("\n", blocking)));
            if (groups.Length == 0 && renames.Length == 0)
                body.Children.Add(InspectorHeading("同じ名前に見えるファイルはありません。"));
            foreach (string note in ResolutionLines(plan, "notes")) body.Children.Add(Paragraph(note, 13));
            var footer = new StackPanel();
            var summary = InspectorHeading("");
            AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
            footer.Children.Add(summary);
            var dialog = ResolutionDialog("名前の重複を直す", body, "この内容でまとめる", footer);
            void Update()
            {
                int left = required.Length - choices.Count;
                summary.Text = $"まとめるもの {groups.Length:N0} 件 ・ 名前をそろえるもの {renames.Length:N0} 件 ・ 未選択 {left:N0} 件";
                dialog.IsPrimaryButtonEnabled = plan.Text("review") != "" && blocking.Length == 0 &&
                    groups.Length + renames.Length > 0 && left == 0;
            }
            if (groups.Length > 0)
            {
                body.Children.Add(InspectorHeading($"1 つにまとめるもの　{groups.Length:N0} 件", 16));
                var list = new StackPanel { Spacing = 8 };
                AppendBatch(list, groups, group => NameRepairCard(group, choices, Update));
                body.Children.Add(list);
            }
            if (renames.Length > 0)
            {
                var paths = new StackPanel { Spacing = 8 };
                AppendBatch(paths, renames, row => Paragraph(ResolutionLabel(row.Text("from")) + "\n→ " + ResolutionLabel(row.Text("to")), 13));
                body.Children.Add(new Expander
                {
                    Header = $"名前をそろえるもの　{renames.Length:N0} 件", Content = paths,
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                });
            }
            Update();
            if (await dialog.ShowAsync() != ContentDialogResult.Primary || !dialog.IsPrimaryButtonEnabled) return;
            var selected = new JsonArray();
            foreach (var group in required)
            {
                string id = group.Text("id");
                if (!choices.TryGetValue(id, out string? take) || !group.Rows("candidates").Any(c =>
                    c.Flag("on_disk") && c.Text("alias_of") == "" && c.Text("path") == take))
                    throw new InvalidOperationException("残すファイルを確認し直してください。");
                selected.Add(new JsonObject { ["id"] = id, ["take"] = take });
            }
            string details = $"「{ResolutionLabel(target.Name)}」で同じ名前に見えるファイルをまとめます。\n" +
                $"まとめるもの {groups.Length:N0} 件 ・ 名前をそろえるもの {renames.Length:N0} 件\n" +
                "外したファイルは .git の中に写して残し、結果は新しい記録として次の同期で送ります。ほかの PC の LibManor も新しい版にしてください。";
            if (!await ConfirmResolution("この内容でまとめますか？", details, "この内容でまとめる")) continue;
            try
            {
                var report = await target.Apply("nameRepairApply", plan.Text("review"), new JsonObject { ["choices"] = selected });
                string outcome = report.Text("outcome");
                var messages = ResolutionMessages(report);
                string text = string.Join("\n", messages);
                if (outcome == "nothing")
                {
                    await ResolutionResult(target, "同じ名前に見えるファイルはありませんでした。", true);
                    return;
                }
                if (outcome == "repaired" && !messages.Any(m => m.StartsWith("まだ同じ名前に見えるもの", StringComparison.Ordinal)))
                {
                    await ResolutionResult(target, text == "" ? "まとめました。次の同期で送ります。" : text, true);
                    return;
                }
                problem = outcome == "refused" && report.Text("reason") is { Length: > 0 } reason ? reason : text;
                if (problem == "") problem = "名前の修復を確認できません。内容を読み直しました。";
            }
            catch (InvalidOperationException error) { problem = error.Message; }
            choices.Clear();
            plan = await target.Read("nameRepairView");
        }
    }
}
