using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace LibManor;

public sealed partial class MainPage
{
    private enum LocalImportMode { Register, Copy, Move }
    private sealed record LocalImportChoice(LocalImportMode Mode, string NewFolder)
    {
        public bool Copy => Mode == LocalImportMode.Copy;
        public bool Move => Mode == LocalImportMode.Move;
    }
    private sealed record LocalImportReceipt(string Source, bool InLibrary, LocalImportMode Mode, string Action, long Registered, string[] Errors)
    {
        public (string Title, FilePanelSource File)? UnityFile { get; init; }
        public ExistingFileSelection.Option[] Candidates { get; init; } = [];
        public bool CanPick => Registered > 1 && Candidates.Length > 0;
        public string PickLabel => Candidates.Length == 1 ? "Unityで開く" : "Unityで開く…";
        public string PickHint => Candidates is [var only] ? RegistrationLabel(only) :
            $"Unity の候補 {Candidates.Length:N0} 件から選択";
        private static string RegistrationLabel(ExistingFileSelection.Option item) =>
            new FileEdition(item.Title, item.Filename, item.Variation, "", false).DisplayLabel;
        public string Summary => (Registered == 0 ? $"{Action}できたファイルはありません" : $"{Registered:N0} 件を{Action}しました") +
            (Errors.Length > 0 ? $"　失敗 {Errors.Length:N0} 件" : "");
    }

    private ScrollViewer LocalErrors(LocalImportReceipt receipt)
    {
        var message = Paragraph(string.Join("\n\n", receipt.Errors), 13);
        message.IsTextSelectionEnabled = true;
        return new ScrollViewer { Content = message, MaxHeight = Math.Clamp(ActualHeight - 315, 122, 320) };
    }

    private void LocalReceipt(StackPanel panel, ImportView view)
    {
        if (view.LocalResult is not { } receipt) return;
        var rescan = Operation("同じフォルダーを再照合", () => ReviewExistingFiles(receipt.Source, receipt.InLibrary));
        ToolTipService.SetToolTip(rescan, receipt.Source);
        if (receipt.UnityFile is { } saved)
        {
            var edition = saved.File.Edition with { Title = saved.Title };
            var open = Operation("Unityで開く", () => OpenRegisteredFile(saved.Title, saved.File));
            panel.Children.Add(ImportRow(ImportCaption(receipt.Summary, edition.DisplayLabel),
                ImportButtons(ImportPrimary(open), rescan), 620));
        }
        else if (receipt.CanPick)
        {
            var open = Operation(receipt.PickLabel, () => PickRegisteredFile(receipt.Candidates));
            panel.Children.Add(ImportRow(ImportCaption(receipt.Summary, receipt.PickHint),
                ImportButtons(ImportPrimary(open), rescan), 620));
        }
        else panel.Children.Add(ImportRow(ImportCaption(receipt.Summary, receipt.Source), rescan));
        if (receipt.Errors.Length > 0)
            panel.Children.Add(ImportDisclosure(view, "import-file-errors",
                $"登録できなかったファイル　{receipt.Errors.Length:N0} 件", LocalErrors(receipt)));
    }

    private void FillExistingFileMenu(MenuFlyout menu, ExistingFileSelection selection, ExistingFileSelection.Row row,
        string source, Action update)
    {
        // Rebuild on open. Changing a choice on another page can free a distribution.
        menu.Items.Clear();
        if (row.Status == "matched" && row.Choices is [int index])
        {
            bool selected = selection.Selected(index);
            ActionItem(menu, selected ? "選択を外す" : "選択する",
                () => { selection.Set(index, !selected); update(); }, selection.BlockedReason(index) == "");
            void Clear(string title, bool sameProduct) => ActionItem(menu, title,
                () => { selection.ClearMatched(index, sameProduct); update(); }, selection.CanClearMatched(index, sameProduct));
            Clear("同じ商品の候補をすべて外す", true);
            Clear("残りの候補をすべて外す", false);
        }
        else if (row.Status == "review")
        {
            ToggleMenuFlyoutItem Choice(string label, int choice, bool selected, bool enabled)
            {
                var item = new ToggleMenuFlyoutItem { Text = label, IsChecked = selected, IsEnabled = enabled };
                item.Click += (_, _) => { selection.Choose(row, choice); update(); };
                return item;
            }
            menu.Items.Add(Choice("選ばない（スキップ）", -1, !row.Choices.Any(selection.Selected), true));
            var targets = new MenuFlyoutSubItem { Text = "紐付け先を選ぶ", IsEnabled = row.Choices.Length > 0 };
            foreach (int choice in row.Choices)
            {
                var option = selection.Options[choice];
                string reason = selection.BlockedReason(choice, changingChoice: true);
                string title = option.Label;
                var item = Choice(title + (reason == "" ? "" : $"（{reason}）"), choice, selection.Selected(choice), reason == "");
                ToolTipService.SetToolTip(item, $"{item.Text}　ID {option.BoothId}");
                targets.Items.Add(item);
            }
            foreach (var registered in row.Registered)
                targets.Items.Add(new MenuFlyoutItem { Text = $"{registered}（登録済み）", IsEnabled = false });
            menu.Items.Add(targets);
        }
        if (menu.Items.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
        var product = new Asset { Id = selection.ProductId(row) };
        if (BoothProductUrl(product) != null)
            ActionItem(menu, "BOOTH の商品ページを開く", () => OpenBoothProduct(product));
        ActionItem(menu, "ファイル名をコピー", () => CopyLibraryText("ファイル名", Path.GetFileName(source)));
        ActionItem(menu, "フルパスをコピー", () => CopyLibraryText("フルパス", source));
    }

    private async Task<LocalImportChoice?> PickExistingFiles(string path, string folder, bool inLibrary,
        ExistingFileSelection selection, bool truncated, LocalImportReceipt? lastResult)
    {
        var rows = selection.Rows;
        var matched = rows.Where(row => row.Status == "matched").ToArray();
        var review = rows.Where(row => row.Status == "review").ToArray();
        var other = rows.Where(row => row.Status is not ("matched" or "review")).ToArray();
        var choices = selection.Options;
        var body = new StackPanel { Spacing = 6, MinWidth = Math.Clamp(ActualWidth - 140, 220, 418) };
        var dialog = Prompt("見つかったファイル", body, "登録", true);
        if (lastResult != null)
        {
            dialog.Title = "残りのファイルを確認";
            dialog.CloseButtonText = "ここまでで終了";
            body.Children.Add(Paragraph($"{lastResult.Summary}。残り {review.Length:N0} 件は、登録するものだけ紐付け先を選んでください。", 13));
        }
        if (choices.Length == 0)
        {
            dialog.PrimaryButtonText = "";
            dialog.CloseButtonText = "閉じる";
        }
        if (lastResult == null || truncated)
        {
            var heading = InspectorNote((lastResult == null
                ? $"{rows.Length:N0} 件を確認　登録済みの候補あり {rows.Count(r => r.Registered.Length > 0):N0} 件" : "") +
                (truncated ? "　上限に達したため一部のファイルは未確認です。" : ""));
            ToolTipService.SetToolTip(heading, path);
            body.Children.Add(heading);
        }
        var groups = new CommandStrip { Spacing = 5 };
        var controls = new CommandStrip { Spacing = 5 };
        var list = new StackPanel { Spacing = 8 };
        var scroll = new ScrollViewer { Content = list, MaxHeight = inLibrary
            ? Math.Clamp(ActualHeight - 360, 128, 350) : Math.Clamp(ActualHeight - 470, 112, 262),
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        var summary = InspectorNote("");
        var mode = new ComboBox { HorizontalAlignment = HorizontalAlignment.Stretch,
            ItemsSource = new[] { "元の場所のまま登録", "ライブラリへコピー", "ライブラリへ移動" } };
        AutomationProperties.SetName(mode, "ファイルの扱い");
        var hint = InspectorNote("");
        var location = folder;
        var pick = FileLink("保存先を指定…");
        var pending = false;
        const int pageSize = 40;
        int start = 0;
        var combine = matched.Length > 0 && review.Length > 0 && matched.Length + review.Length <= pageSize;
        var candidates = combine ? matched.Concat(review).ToArray() : matched;
        var page = candidates.Length > 0 ? candidates : review.Length > 0 ? review : other;
        var offsets = new Dictionary<ExistingFileSelection.Row[], int>();
        var tabs = new List<(ToggleButton Tab, ExistingFileSelection.Row[] Rows)>();
        var visible = new List<Action>();
        var previous = FileLink("前へ");
        var next = FileLink("次へ");
        var bulk = FileLink("");
        bulk.Click += (_, _) => { selection.SetMatched(selection.CanAddMatches); Update(); };

        LocalImportMode Mode() => !inLibrary && mode.IsEnabled && mode.SelectedIndex >= 0
            ? (LocalImportMode)mode.SelectedIndex : LocalImportMode.Register;

        void Update()
        {
            var action = Mode();
            if (page == candidates)
            {
                bool add = selection.CanAddMatches;
                bulk.Content = (combine ? "一致を" : "") + (add ? "すべて選ぶ" : "すべて外す");
                bulk.IsEnabled = add || selection.HasMatches;
            }
            bool missingStamp = action != LocalImportMode.Register && selection.Count > 0 && !selection.CanCopyOrMove;
            dialog.IsPrimaryButtonEnabled = !pending && selection.Count > 0 && !missingStamp;
            if (choices.Length > 0)
                dialog.PrimaryButtonText = action switch
                {
                    LocalImportMode.Move => $"{selection.Count:N0} 件の移動を確認",
                    LocalImportMode.Copy => $"{selection.Count:N0} 件をコピー",
                    _ => $"{selection.Count:N0} 件を登録"
                };
            summary.Text = $"全体で {selection.Count:N0} 件選択中" +
                (page.Length > pageSize ? $"　{start + 1:N0} ～ {start + list.Children.Count:N0} / {page.Length:N0} 件" : "");
            if (missingStamp)
                summary.Text += "\n更新時刻を確認できないファイルがあります。選択を外すか、再照合してください。";
            foreach (var update in visible) update();
        }

        void Destination()
        {
            bool inside = inLibrary || ExistingFileSelection.UnderFolder(path, location);
            bool available = location != "" && !inside;
            mode.Visibility = If(!inside);
            mode.IsEnabled = available;
            pick.Visibility = If(folder == "");
            if (!available) mode.SelectedIndex = (int)LocalImportMode.Register;
            hint.Text = inside ? "保存先の中にあるため、ファイルを動かさずに登録します。" :
                Mode() == LocalImportMode.Move ? $"移動先　{location}\n移動したファイルは元の場所からなくなります。" :
                Mode() == LocalImportMode.Copy ? $"コピー先　{location}\n元のファイルは残ります。" :
                "元の場所のまま登録します。保存先の外にあるファイルは Unity に渡せない場合があります。";
            if (location != folder) hint.Text += $"\n確定すると今後の保存先を「{location}」に設定します。";
            if (location == "") hint.Text += "\nコピーや移動には「保存先を指定…」を選んでください。";
            Update();
        }

        pick.Click += async (_, _) =>
        {
            if (pending) return;
            pending = true;
            pick.IsEnabled = dialog.IsPrimaryButtonEnabled = false;
            try
            {
                if (await PickImportPath(true) is not { Length: > 0 } chosen || !pick.IsLoaded) return;
                location = LocalImportPath(chosen);
                mode.SelectedIndex = (int)LocalImportMode.Copy;
                Destination();
            }
            catch (Exception) { hint.Text = "保存先を開けません。ローカルのフォルダーを選び直してください。"; }
            finally { pending = false; pick.IsEnabled = true; Update(); }
        };
        mode.SelectionChanged += (_, _) => Destination();

        void Show(int offset)
        {
            start = offset;
            foreach (var (tab, items) in tabs) tab.IsChecked = items == page;
            previous.Visibility = next.Visibility = If(page.Length > pageSize);
            previous.IsEnabled = start > 0;
            next.IsEnabled = start + pageSize < page.Length;
            bulk.Visibility = If(page == candidates);
            controls.Visibility = If(page == candidates || page.Length > pageSize);
            list.Children.Clear();
            visible.Clear();
            foreach (var row in page.Skip(start).Take(pageSize))
            {
                if (combine && page == candidates)
                {
                    if (row == matched[0]) list.Children.Add(InspectorHeading($"一致　{matched.Length:N0} 件"));
                    if (row == review[0]) list.Children.Add(InspectorHeading($"要確認　{review.Length:N0} 件　商品・版を選んでください"));
                }
                var line = new StackPanel { Spacing = 3, HorizontalAlignment = HorizontalAlignment.Stretch };
                string name = Path.GetFileName(row.Path);
                string source = row.Path.StartsWith(@"\\?\", StringComparison.Ordinal) ? row.Path[4..] : row.Path;
                var relative = Path.GetRelativePath(path, source);
                string label = $"{relative}　{FormatSize(row.Size)}";
                if (row.Choices.Length > 0 && choices[row.Choices[0]].Stamp == "")
                    label += "　更新時刻不明（元の場所での登録のみ）";
                var menu = new MenuFlyout();
                menu.Opening += (_, _) => FillExistingFileMenu(menu, selection, row, source, Update);
                ToolTipService.SetToolTip(line, source);
                if (row.Status == "matched" && row.Choices is [int index])
                {
                    var option = choices[index];
                    var text = $"{label}\n{option.Label}　ID {option.BoothId}";
                    var box = new CheckBox { Content = Paragraph(text, 13), HorizontalAlignment = HorizontalAlignment.Stretch };
                    AutomationProperties.SetName(box, text);
                    var note = InspectorNote("");
                    box.Click += (_, _) => { selection.Set(index, box.IsChecked == true); Update(); };
                    visible.Add(() =>
                    {
                        var reason = selection.BlockedReason(index);
                        box.IsChecked = selection.Selected(index);
                        box.IsEnabled = reason == "";
                        note.Text = reason;
                        note.Visibility = If(reason != "");
                        AutomationProperties.SetHelpText(box, reason);
                    });
                    line.Children.Add(box);
                    line.Children.Add(note);
                }
                else if (row.Status == "review")
                {
                    var picker = new ComboBox { HorizontalAlignment = HorizontalAlignment.Stretch };
                    AutomationProperties.SetName(picker, $"{name} の紐付け先を選ぶ");
                    picker.Items.Add("選ばない");
                    foreach (var _ in row.Choices) picker.Items.Add(new ComboBoxItem());
                    bool updating = false;
                    picker.SelectionChanged += (_, _) =>
                    {
                        if (updating || picker.SelectedIndex < 0) return;
                        selection.Choose(row, picker.SelectedIndex == 0 ? -1 : row.Choices[picker.SelectedIndex - 1]);
                        Update();
                    };
                    visible.Add(() =>
                    {
                        updating = true;
                        int selected = 0;
                        for (int i = 0; i < row.Choices.Length; i++)
                        {
                            int index = row.Choices[i];
                            var option = choices[index];
                            var item = (ComboBoxItem)picker.Items[i + 1];
                            string reason = selection.BlockedReason(index, changingChoice: true);
                            item.IsEnabled = reason == "";
                            item.Content = $"{option.Label}　ID {option.BoothId}" +
                                (reason == "" ? "" : $"（{reason}）");
                            ToolTipService.SetToolTip(item, item.Content);
                            if (selection.Selected(index)) selected = i + 1;
                        }
                        picker.SelectedIndex = selected;
                        updating = false;
                    });
                    line.Children.Add(Paragraph(label, 13));
                    if (row.Registered.Length > 0)
                        line.Children.Add(InspectorNote("登録済み　" + string.Join("\n登録済み　", row.Registered)));
                    line.Children.Add(picker);
                }
                else
                {
                    line.Children.Add(Paragraph(label, 13));
                    line.Children.Add(InspectorNote(row.Status == "registered" ? "もう登録してあります" : "どの商品か分かりません"));
                }
                var more = FileLink("…");
                more.Flyout = menu;
                AutomationProperties.SetName(more, $"{relative} の操作");
                ToolTipService.SetToolTip(more, "ファイルの操作");
                var entry = InspectorLine(line, more);
                entry.ContextFlyout = menu;
                list.Children.Add(entry);
            }
            Update();
            scroll.ChangeView(null, 0, null, true);
        }
        void Group(string title, ExistingFileSelection.Row[] items)
        {
            if (items.Length == 0) return;
            var tab = new ToggleButton { Content = $"{title} {items.Length:N0}", Padding = new(8, 4, 8, 4) };
            tab.Click += (_, _) =>
            {
                if (items == page) { tab.IsChecked = true; return; }
                offsets[page] = start;
                page = items;
                Show(offsets.GetValueOrDefault(page));
            };
            tabs.Add((tab, items));
            groups.Children.Add(tab);
        }
        Group(combine ? "登録候補" : "一致", candidates);
        if (!combine) Group("要確認", review);
        Group("対象外", other);
        previous.Click += (_, _) => Show(start - pageSize);
        next.Click += (_, _) => Show(start + pageSize);
        foreach (var control in new[] { bulk, previous, next }) controls.Children.Add(control);
        if (lastResult == null && (!combine || tabs.Count > 1)) body.Children.Add(groups);
        if (lastResult == null || review.Length > pageSize) body.Children.Add(controls);
        body.Children.Add(scroll);
        if (choices.Length > 0)
        {
            body.Children.Add(summary);
            if (!inLibrary) body.Children.Add(mode);
            body.Children.Add(hint);
            if (!inLibrary) body.Children.Add(pick);
        }
        var initial = !inLibrary && folder != "" && !ExistingFileSelection.UnderFolder(path, folder)
            ? LocalImportMode.Copy : LocalImportMode.Register;
        mode.SelectedIndex = (int)(lastResult?.Mode ?? initial);
        Destination();
        Show(0);
        while (await dialog.ShowAsync() == ContentDialogResult.Primary && !pending && selection.Count > 0)
        {
            var action = Mode();
            if (action != LocalImportMode.Register && !selection.CanCopyOrMove) return null;
            if (action == LocalImportMode.Move)
            {
                var items = choices.Where((_, i) => selection.Selected(i)).Select(item =>
                {
                    var source = item.Path.StartsWith(@"\\?\", StringComparison.Ordinal) ? item.Path[4..] : item.Path;
                    return $"{Path.GetRelativePath(path, source)}　→　{item.BoothId}/{item.Filename}\n{item.Title}　{item.Variation}";
                });
                var detail = $"移動元　{path}\n移動先　{location}\n\n移動したファイルは元の場所からなくなります。" +
                    "同名のファイルは上書きしません。\n\n" + string.Join("\n\n", items);
                if (!await ConfirmLive($"{selection.Count:N0} 件を移動しますか？",
                    new ScrollViewer { MaxHeight = Math.Clamp(ActualHeight - 280, 144, 370),
                        Content = Paragraph(detail, 14) }, "移動する")) continue;
            }
            return new(action, folder == "" ? location : "");
        }
        return null;
    }
}
