using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private void FitUnityPicker(Grid panel, int desiredHeight, bool sizeToContent = false)
    {
        // Small lists should fit their rows. Once shown, keep the space while
        // filtering so the search field and confirmation buttons stay put.
        double measured = 0;
        void Fit()
        {
            var bounds = XamlRoot?.Size;
            panel.Width = Math.Clamp((bounds?.Width ?? ActualWidth) - 112, 240, 488);
            var limit = Math.Min(desiredHeight, Math.Clamp((bounds?.Height ?? ActualHeight) - 215, 250, 530));
            if (sizeToContent)
            {
                panel.MinHeight = Math.Min(measured, limit);
                panel.MaxHeight = limit;
            }
            else panel.Height = limit;
        }
        if (sizeToContent) panel.SizeChanged += (_, e) =>
        {
            if (e.NewSize.Height <= measured) return;
            measured = Math.Min(e.NewSize.Height, panel.MaxHeight);
            panel.MinHeight = measured;
        };
        void Resize(object sender, SizeChangedEventArgs args) => Fit();
        panel.Loaded += (_, _) => { Fit(); Root.SizeChanged += Resize; };
        panel.Unloaded += (_, _) => Root.SizeChanged -= Resize;
        Fit();
    }

    private async Task<ContentDialogResult> ShowUnityPicker(ContentDialog dialog, ScrollViewer list, UnityFileFilter state,
        StackPanel? editorHeader = null, UnityPickerAssociation? systemChoice = null)
    {
        dialog.Opened += (_, _) =>
        {
            if (state.Offset > 0) list.ChangeView(null, state.Offset, null, true);
        };
        dialog.Closing += (_, _) => state.Offset = list.VerticalOffset;
        var progress = FileProgress.Visibility;
        FileProgress.Visibility = Visibility.Collapsed;
        try { return await ShowWithUnitySettings(dialog, editorHeader, systemChoice); }
        finally { FileProgress.Visibility = progress; }
    }

    private async Task<int> PickUnityFile(string title, UnitySourceChoice[] choices, bool multipleNames,
        ProjectImport? origin, UnityFileFilter state, bool localOnly = false,
        IReadOnlyDictionary<int, string>? registrationIssues = null)
    {
        var panel = new Grid { RowSpacing = 8 };
        panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        panel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star), MinHeight = 76 });
        bool mixed = choices.Any(choice => choice.Remote) && choices.Any(choice => !choice.Remote);
        // One archive can have several rows. Measure those rows too, up to
        // the window limit, and keep the search field still when filtering.
        FitUnityPicker(panel, 530, sizeToContent: true);
        var dialog = new ContentDialog
        {
            Title = "配布ファイルを選択", XamlRoot = XamlRoot, CloseButtonText = "キャンセル", Content = panel
        };
        var header = new StackPanel { Spacing = 7 };
        var product = InspectorHeading(UnityArchiveSelection.DisplayEntry(title), 16);
        product.MaxLines = 2;
        product.TextTrimming = TextTrimming.CharacterEllipsis;
        ToolTipService.SetToolTip(product, product.Text);
        var count = InspectorNote("");
        count.VerticalAlignment = VerticalAlignment.Center;
        AutomationProperties.SetLiveSetting(count, AutomationLiveSetting.Polite);
        bool indexed = choices.Any(c => c.HasEntries);
        bool searchable = choices.Length > 1 || indexed || state.Query.Length > 0;
        header.Children.Add(searchable ? InspectorLine(product, count) : product);
        if (origin != null) header.Children.Add(InspectorNote("渡す先　" + InspectionDisplay.Label(origin.Project.Name)));
        string scope = multipleNames ? "マイセットで指定したファイルを表示しています。" : "";
        if (localOnly) scope = "手元のファイルだけを表示しています。";
        if (choices.Any(c => c.SharedLocal)) scope += "同じ保存先の版はまとめて表示しています。";
        else if (choices.Length == 1 && choices[0].SharedName) scope += "同名の別版があります。版と保存先を確認してください。";
        bool registration = registrationIssues != null;
        header.Children.Add(InspectorNote(registration
            ? "1 件選ぶと、登録した版とファイルの中身を確認します。"
            : scope + "選んだファイルを検査して Unity で開きます。"));
        var query = new TextBox { Text = state.Query, PlaceholderText = registration
            ? "商品名・ID・版名・ファイル名・保存先で検索" : indexed
            ? "版名・ファイル名・保存先・パッケージ名で検索" : "版名・ファイル名・保存先で検索" };
        var input = query.WatchFilter();
        var clear = FileLink("条件をクリア");
        const string help = "Ctrl+F で検索、↑↓ で候補を移動、←→ でチェック欄と個別の「Unityで開く」を移動、検索欄で Esc を押すと条件をクリア";
        AutomationProperties.SetName(query, query.PlaceholderText);
        AutomationProperties.SetHelpText(query, help);
        ToolTipService.SetToolTip(query, help);
        if (searchable) header.Children.Add(InspectorLine(query, clear));
        if (indexed && choices.Any(c => !c.HasEntries))
            header.Children.Add(InspectorNote("書庫の中身は、索引にあるパッケージ名だけを検索できます。"));
        var locations = new CommandStrip { Spacing = 5 };
        var filters = new List<(bool? Remote, string Label, ToggleButton Button)>();
        void AddLocation(bool? remote, string label)
        {
            var button = new ToggleButton { FontSize = 12, Padding = new(8, 4, 8, 4), MinWidth = 0 };
            filters.Add((remote, label, button));
            locations.Children.Add(button);
            button.Click += (_, _) =>
            {
                if (state.RemoteOnly == remote) { button.IsChecked = true; return; }
                state.RemoteOnly = remote;
                Restart();
            };
        }
        panel.Children.Add(header);
        // WinUI overlays the scrollbar on the right edge of the content.
        var options = new StackPanel { Spacing = 5, Margin = new Thickness(0, 0, 14, 0) };
        var list = new ScrollViewer { Content = options, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        Grid.SetRow(list, 1);
        panel.Children.Add(list);

        int selected = -1;
        var recovery = choices.FirstOrDefault(c => c.Index == state.Previous && c.ReviewArchive);
        var previousEntry = state.ShortcutEntry;
        bool previousBatch = state.PreviewBatch != null;
        if (state.Draft(state.Previous) is { Count: > 0 } returned)
            state.RevealChecked(state.Previous, returned.RequiredLimit);
        state.ShortcutEntry = null;
        state.PreviewBatch = null;
        var keys = new List<(Button Row, Button? Shortcut)>();
        var marks = new Dictionary<Button, CheckBox>();
        bool OnMark(Button key) => marks.TryGetValue(key, out var mark) && mark.FocusState != FocusState.Unfocused;
        var packagePages = new Dictionary<Button, Action<FocusState>>();
        int visibleCount = 0;
        int generation = 0;
        Button? previous = null;
        void Restart()
        {
            recovery = null;
            state.Rendered = 0;
            state.Offset = 0;
            state.ResetPackages();
            list.ChangeView(null, 0, null, true);
            Draw();
        }
        void ClearFilters()
        {
            state.RemoteOnly = null;
            state.Query = "";
            input.Restore("");
            query.Text = "";
            Restart();
            query.Focus(FocusState.Keyboard);
        }
        void Draw()
        {
            int current = ++generation;
            clear.IsEnabled = state.Query.Length > 0 || state.RemoteOnly != null;
            int initial = state.Rendered;
            state.Rendered = 0;
            previous = null;
            marks.Clear();
            keys.Clear();
            packagePages.Clear();
            options.Children.Clear();
            var search = new LibrarySearch(state.Query);
            var matches = choices.Where(c => c.Matches(search)).ToArray();
            foreach (var (remote, label, button) in filters)
            {
                int total = matches.Count(c => c.AtLocation(remote));
                button.Content = $"{label}  {total:N0}";
                AutomationProperties.SetName(button, $"{label} {total:N0} 件");
                button.IsChecked = state.RemoteOnly == remote;
            }
            var visible = matches.Where(c => c.AtLocation(state.RemoteOnly)).ToArray();
            count.Text = $"{visible.Length:N0} / {choices.Length:N0} 件";
            if (recovery is { } pinned)
            {
                // The stale entry may be the only reason this edition matched.
                // Keep the query for other editions and label the exception.
                bool outside = !visible.Contains(pinned);
                options.Children.Add(InspectorNote("書庫の中身が表示と異なるため、Unity には渡していません。" +
                    (outside ? "検索結果とは別に、選んだ配布ファイルを先頭に表示しています。" : "")));
                visible = [pinned, .. visible.Where(c => c.Index != pinned.Index)];
            }
            visibleCount = visible.Length;
            if (visible.Length == 0)
            {
                options.Children.Add(InspectorNote("条件に合うファイルがありません。"));
                if (clear.IsEnabled) keys.Add((clear, null));
            }
            AppendBatch(options, visible, choice =>
            {
                state.Rendered++;
                var caption = new StackPanel { Spacing = 2 };
                var heading = InspectorHeading(choice.Caption);
                heading.IsTextSelectionEnabled = false;
                caption.Children.Add(heading);
                var details = new List<string>();
                if (choice.ProductLabel.Length > 0) details.Add(choice.ProductLabel);
                if (choice.SharedLocal) details.Add(SharedLocalFile.Label);
                if (choice.Remote) details.Add("リモート");
                else if (mixed) details.Add("ローカル");
                if (choice.ReviewArchive) details.Add("現在の中身を選び直す");
                else if (choice.Index == state.Previous) details.Add("前回の選択");
                if (details.Count > 0) caption.Children.Add(InspectorNote(string.Join("　", details)));
                if (registrationIssues != null && registrationIssues.TryGetValue(choice.Index, out var issue))
                {
                    var warning = Paragraph(issue, 13);
                    AutomationProperties.SetLiveSetting(warning, AutomationLiveSetting.Polite);
                    caption.Children.Add(warning);
                    details.Add(issue);
                }
                var preview = choice.Preview(search);
                var limit = state.PackageLimit(choice.Index);
                var actions = choice.PreviewActions(search, limit);
                bool more = choice.CanPickEntry && preview.Count > limit;
                if (actions.Length > 0 || more)
                    caption.Children.Add(InspectorNote($"パッケージを選ぶ（{preview.Count:N0} 件）"));
                else if (preview.Summary.Length > 0)
                {
                    var packages = InspectorNote(preview.Summary);
                    packages.MaxLines = 2;
                    packages.TextTrimming = TextTrimming.CharacterEllipsis;
                    caption.Children.Add(packages);
                }
                if (preview.ShowPath) caption.Children.Add(InspectorNote(choice.Path));
                else if (choice.SharedName && Path.GetFileName(Path.GetDirectoryName(choice.Path)) is { Length: > 0 } folder)
                    caption.Children.Add(InspectorNote(folder));
                string sizeText = choice.Bytes is long bytes ? FormatSize(bytes) : "";
                var size = InspectorNote(sizeText);
                size.VerticalAlignment = VerticalAlignment.Center;
                var arrow = new FontIcon { Glyph = "\uE76C", FontSize = 12, Opacity = .7 };
                var row = new Button
                {
                    Content = InspectorLine(caption, InspectorLine(size, arrow)), Padding = new(12, 9, 12, 9),
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                };
                AutomationProperties.SetName(row, string.Join("　", new[] { choice.Caption }.Concat(details)
                    .Append(preview.Summary).Append(sizeText).Append(choice.SharedName || preview.ShowPath ? choice.Path : "").Where(s => s.Length > 0)));
                ToolTipService.SetToolTip(row, preview.Summary.Length == 0 ? choice.Path : preview.Summary + "\n" + choice.Path);
                if (choice.Index == state.Previous) previous = row;
                void Choose(string? entry, UnityPreviewBatch? batch = null)
                {
                    if (input.Composing || current != generation || selected >= 0 || query.Text != state.Query) return;
                    state.ShortcutEntry = entry;
                    state.PreviewBatch = batch;
                    selected = state.Previous = choice.Index;
                    dialog.Hide();
                }
                row.Click += (_, _) => Choose(null);
                if (choice.CanPickEntry && choice.SingleEntry(search) is { } entry)
                {
                    var shortcut = LiveButton("Unityで開く", () => Choose(entry));
                    shortcut.Style = (Style)Resources["FileShortcutStyle"];
                    shortcut.VerticalAlignment = VerticalAlignment.Center;
                    string description = $"{choice.Caption}　{entry} だけを検査して Unity で開く";
                    AutomationProperties.SetName(shortcut, description);
                    ToolTipService.SetToolTip(shortcut, description);
                    if (state.Previous == choice.Index && previousEntry == entry) previous = shortcut;
                    keys.Add((row, shortcut));
                    return LibraryPages.Line(row, shortcut);
                }
                keys.Add((row, null));
                if (actions.Length > 0 || more)
                {
                    var group = new StackPanel { Spacing = 2, Children = { row } };
                    var draft = state.Draft(choice, search, preview.Count, actions);
                    if (draft is { ArchiveOnly: true })
                        group.Children.Add(InspectorNote("この表示に含まれない選択があります。上の配布ファイルを開いて確認してください。"));
                    Button? batch = null, checkAll = null, clearChecks = null;
                    var checks = new List<CheckBox>();
                    void UpdateBatch()
                    {
                        if (batch == null || draft == null) return;
                        int n = draft.Count;
                        if (checkAll != null) checkAll.IsEnabled = n < actions.Length;
                        if (clearChecks != null)
                        {
                            clearChecks.IsEnabled = n > 0;
                            clearChecks.Visibility = If(!more || n > 0);
                        }
                        batch.Visibility = If(!more || n > 0);
                        batch.Content = n == 0 ? $"この {actions.Length:N0} 件をまとめて検査" : $"選択した {n:N0} 件を検査";
                        AutomationProperties.SetName(batch, n == 0
                            ? $"{choice.Caption} の表示中の {actions.Length:N0} 件をまとめて検査"
                            : $"{choice.Caption} の選択した {n:N0} 件だけを検査");
                        ToolTipService.SetToolTip(batch, n == 0
                            ? "この書庫の表示中のパッケージをすべて検査します。名前をチェックすると対象を選べます。"
                            : "チェックしたパッケージだけを検査します。Unity に渡す前に内容を確認できます。");
                    }
                    foreach (string path in actions)
                    {
                        var open = LiveButton("Unityで開く", () => Choose(path));
                        open.Tag = choice;
                        open.Style = (Style)Resources["FileShortcutStyle"];
                        open.VerticalAlignment = VerticalAlignment.Center;
                        string description = $"{choice.Caption}　{path} だけを検査して Unity で開く";
                        AutomationProperties.SetName(open, description);
                        ToolTipService.SetToolTip(open, description);
                        var name = InspectorNote(path);
                        name.MaxLines = 2;
                        name.TextTrimming = TextTrimming.CharacterEllipsis;
                        name.VerticalAlignment = VerticalAlignment.Center;
                        ToolTipService.SetToolTip(name, path);
                        if (draft is { ArchiveOnly: false })
                        {
                            var mark = new CheckBox
                            {
                                Content = name, IsChecked = draft.Contains(path), MinWidth = 0,
                                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                                Padding = new(6, 2, 0, 2)
                            };
                            AutomationProperties.SetName(mark, $"{choice.Caption}　{path} を選択");
                            ToolTipService.SetToolTip(mark, "まとめて検査するパッケージを選択");
                            mark.Click += (_, _) =>
                            {
                                if (current != generation || selected >= 0) return;
                                if (input.Composing || query.Text != state.Query) { mark.IsChecked = draft.Contains(path); return; }
                                draft.Check(path, mark.IsChecked == true);
                                UpdateBatch();
                            };
                            marks.Add(open, mark);
                            checks.Add(mark);
                            group.Children.Add(LibraryPages.Line(mark, open));
                        }
                        else group.Children.Add(LibraryPages.Line(name, open));
                        if (state.Previous == choice.Index && previousEntry == path) previous = open;
                        keys.Add((open, null));
                    }
                    // While collapsed, only explicitly checked rows may be
                    // inspected. Keep the one-click all action for a full list.
                    if (draft is { ArchiveOnly: false })
                    {
                        batch = LiveButton("", () =>
                        {
                            if (draft.Batch(actions) is { } request) Choose(null, request);
                        });
                        batch.Tag = choice;
                        batch.HorizontalAlignment = HorizontalAlignment.Right;
                        AutomationProperties.SetLiveSetting(batch, AutomationLiveSetting.Polite);
                        Button CheckAction(string label, bool value)
                        {
                            var button = FileLink(label);
                            AutomationProperties.SetName(button, $"{choice.Caption} の表示中のパッケージ　{label}");
                            button.Click += (_, _) =>
                            {
                                if (current != generation || selected >= 0 || input.Composing || query.Text != state.Query ||
                                    !draft.TrySetChecks(actions, value)) return;
                                bool keyboard = button.FocusState == FocusState.Keyboard;
                                for (int i = 0; i < checks.Count; i++) checks[i].IsChecked = draft.Contains(actions[i]);
                                // Both bulk controls can become disabled. Keep Space on
                                // a checkbox rather than the adjacent inspection button.
                                if (keyboard) checks[0].Focus(FocusState.Keyboard);
                                UpdateBatch();
                            };
                            return button;
                        }
                        clearChecks = CheckAction("選択を解除", false);
                        if (!more)
                        {
                            checkAll = CheckAction("すべて選択", true);
                            group.Children.Add(new CommandStrip { Spacing = 4, Children = { checkAll, clearChecks, batch } });
                            keys.Add((batch, null));
                        }
                        UpdateBatch();
                        if (state.Previous == choice.Index && previousBatch && batch.Visibility == Visibility.Visible) previous = batch;
                    }
                    if (actions.Length < Math.Min(preview.Count, limit))
                        group.Children.Add(InspectorNote("区別できないパッケージは、上の配布ファイルを開いて確認してください。"));
                    if (more)
                    {
                        int remaining = preview.Count - limit;
                        int next = keys.Count;
                        void Expand(FocusState focusState)
                        {
                            if (input.Composing || current != generation || selected >= 0 || query.Text != state.Query) return;
                            // Draw replaces both controls. Space after Down must still toggle
                            // the next check, not invoke the adjacent single-package action.
                            bool followChecks = focusState == FocusState.Keyboard && OnMark(keys[next - 1].Row);
                            double offset = list.VerticalOffset;
                            state.ShowMorePackages(choice.Index);
                            Draw();
                            list.UpdateLayout();
                            list.ChangeView(null, offset, null, true);
                            // If no additional path was unique, keep focus in this same archive.
                            var focus = next < keys.Count && ReferenceEquals(keys[next].Row.Tag, choice)
                                ? keys[next].Row : keys[next - 1].Row;
                            if (followChecks && marks.TryGetValue(focus, out var nextMark)) nextMark.Focus(focusState);
                            else focus.Focus(focusState);
                        }
                        var expand = FileLink($"さらに表示（残り {remaining:N0} 件）", () => Expand(FocusState.Programmatic));
                        packagePages.Add(expand, Expand);
                        expand.Tag = choice;
                        AutomationProperties.SetName(expand, $"{choice.Caption} のパッケージをさらに表示　残り {remaining:N0} 件");
                        AutomationProperties.SetHelpText(expand, "↓ で続きを表示し、この書庫の次の候補に移動します。");
                        if (batch == null || clearChecks == null)
                        {
                            group.Children.Add(expand);
                            keys.Add((expand, null));
                        }
                        else
                        {
                            group.Children.Add(new CommandStrip { Spacing = 4, Children = { expand, clearChecks, batch } });
                            keys.Add((expand, batch));
                        }
                    }
                    return group;
                }
                return row;
            }, initial);
        }
        input.Changed += text =>
        {
            if (text == state.Query) return;
            state.Query = text;
            Restart();
        };
        clear.Click += (_, _) => ClearFilters();
        clear.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || input.Composing || selected >= 0 || query.Text != state.Query ||
                MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (e.Key == VirtualKey.Up) e.Handled = query.Focus(FocusState.Keyboard);
            else if (e.Key == VirtualKey.Down && visibleCount > 0 && keys.Count > 0)
                e.Handled = keys[0].Row.Focus(FocusState.Keyboard);
        };
        dialog.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || !searchable || input.Composing || selected >= 0 || query.Text != state.Query ||
                e.Key != VirtualKey.F || !MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            e.Handled = query.Focus(FocusState.Keyboard);
            if (e.Handled) query.SelectAll();
        };
        query.PreviewKeyDown += (_, e) =>
        {
            if (input.Composing) return;
            if (e.Handled || selected >= 0 || query.Text != state.Query ||
                MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (e.Key == VirtualKey.Down && keys.Count > 0)
                e.Handled = keys[0].Row.Focus(FocusState.Keyboard);
            else if (e.Key == VirtualKey.Escape && (state.Query.Length > 0 || state.RemoteOnly != null))
            {
                e.Handled = true;
                ClearFilters();
            }
        };
        options.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || input.Composing || selected >= 0 || query.Text != state.Query ||
                MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (e.Key is not (VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right)) return;
            int index = keys.FindIndex(k => k.Row.FocusState != FocusState.Unfocused || OnMark(k.Row) ||
                k.Shortcut is { FocusState: not FocusState.Unfocused });
            if (index < 0) return;
            // A single match has a separate action beside the archive row.
            // Arrows move focus between them without activating either.
            if (e.Key is VirtualKey.Left or VirtualKey.Right)
            {
                var (row, shortcut) = keys[index];
                if (marks.TryGetValue(row, out var mark))
                {
                    if (e.Key == VirtualKey.Left && !OnMark(row)) e.Handled = mark.Focus(FocusState.Keyboard);
                    else if (e.Key == VirtualKey.Right && OnMark(row)) e.Handled = row.Focus(FocusState.Keyboard);
                    return;
                }
                if (shortcut == null) return;
                if (e.Key == VirtualKey.Right && row.FocusState != FocusState.Unfocused)
                    e.Handled = shortcut.Focus(FocusState.Keyboard);
                else if (e.Key == VirtualKey.Left && shortcut.FocusState != FocusState.Unfocused)
                    e.Handled = row.Focus(FocusState.Keyboard);
                return;
            }
            int next = index + (e.Key == VirtualKey.Up ? -1 : 1);
            // Continue inside the current ZIP before moving to another edition.
            // Tab still reaches the explicit expansion button.
            if (e.Key == VirtualKey.Down &&
                (packagePages.TryGetValue(keys[index].Row, out var expand) ||
                 next < keys.Count && packagePages.TryGetValue(keys[next].Row, out expand)))
            {
                e.Handled = true;
                expand(FocusState.Keyboard);
                return;
            }
            // A ZIP can contribute several focusable rows. Extend the batch by
            // distribution count, but keep the next index in keyboard order.
            if (next == keys.Count && state.Rendered < visibleCount)
            {
                double offset = list.VerticalOffset;
                state.Rendered += 40;
                Draw();
                list.UpdateLayout();
                list.ChangeView(null, offset, null, true);
            }
            if (next < 0 && searchable) e.Handled = query.Focus(FocusState.Keyboard);
            else if (next >= 0 && next < keys.Count && OnMark(keys[index].Row) && marks.TryGetValue(keys[next].Row, out var nextMark))
                e.Handled = nextMark.Focus(FocusState.Keyboard);
            else if (next >= 0 && next < keys.Count) e.Handled = keys[next].Row.Focus(FocusState.Keyboard);
        };
        if (mixed)
        {
            AutomationProperties.SetName(locations, "配布ファイルの保存先");
            AddLocation(null, "すべて");
            AddLocation(false, "ローカル");
            AddLocation(true, "リモート");
            header.Children.Add(locations);
        }
        Draw();
        dialog.Opened += (_, _) => previous?.Focus(FocusState.Keyboard);
        await ShowUnityPicker(dialog, list, state);
        return selected;
    }
}
