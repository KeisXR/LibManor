using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record UnityChoice(string Label, string Detail, string Name, string ProjectLabel = "");

    private static void ShowMaterialDestination(StackPanel panel, string path, bool archive)
    {
        panel.Children.Add(InspectorNote(archive ? "Unity の中で入る場所（書庫内のフォルダを保持）" : "Unity の中で入る場所"));
        var label = Paragraph(UnityArchiveSelection.DisplayEntry(path));
        label.IsTextSelectionEnabled = true;
        ToolTipService.SetToolTip(label, InspectionDisplay.Label(path));
        panel.Children.Add(label);
    }

    private async Task<int[]> ConfirmUnityMaterial(string source, UnityChoice file, string path, bool archive, bool canBack,
        bool checkEditor, UnityPickerAssociation? systemChoice = null)
    {
        var body = new StackPanel { Spacing = 8 };
        if (source != file.Label) body.Children.Add(InspectorNote(UnityArchiveSelection.DisplayEntry(source)));
        body.Children.Add(InspectorLine(Paragraph(UnityArchiveSelection.DisplayEntry(file.Label), 16), InspectorNote(file.Detail)));
        ShowMaterialDestination(body, path, archive);
        body.Children.Add(InspectorNote("Unity パッケージにして Unity に渡します。Unity の Import 画面で確かめてから取り込まれます。" +
            "同じファイルをもう一度渡しても、同じ場所のものとして扱われ、重複して増えることはありません。"));
        var dialog = Prompt("Unity に渡すファイル", new ScrollViewer { Content = body, MaxHeight = 350 }, "Unity に渡す", true);
        if (canBack) dialog.SecondaryButtonText = "戻る";
        return await ShowWithUnitySettings(dialog, checkEditor ? body : null, systemChoice, singleMaterial: true) switch
        {
            ContentDialogResult.Primary => [0],
            ContentDialogResult.None when systemChoice?.Requested == true => [0],
            ContentDialogResult.Secondary when canBack => [-1],
            _ => []
        };
    }

    private async Task<int[]> PickUnityArchive(string title, string context, UnityChoice[] choices,
        int[]? previous, bool materials, bool canBack, UnityFileFilter filterState, string destination, bool checkEditor,
        UnityPickerAssociation? systemChoice = null)
    {
        string label = materials ? "ファイル" : "パッケージ";
        var filter = new TextBox { PlaceholderText = label + "名で検索", Text = filterState.Query };
        AutomationProperties.SetName(filter, filter.PlaceholderText);
        const string help = "Ctrl+F で検索、↑↓ で候補を移動、←→ で同じ行の操作へ移動、検索欄で Esc を押すと検索をクリア。検索結果が 0 件のときは ↓ で「検索語をクリア」へ移動";
        AutomationProperties.SetHelpText(filter, help);
        ToolTipService.SetToolTip(filter, help);
        var input = filter.WatchFilter();
        bool PendingSearch() => input.Composing || filter.Text != filterState.Query;
        var selection = new UnityArchiveSelection(choices.Select(c => (c.Name, c.Label)), previous, filter.Text, materials);
        choices = choices.Select(c => c with { Label = UnityArchiveSelection.DisplayEntry(c.Label),
            Name = UnityArchiveSelection.DisplayEntry(c.Name) }).ToArray();
        selection.ShowSelected(filterState.SelectedOnly);
        bool multiple = choices.Length > 1;
        var panel = new Grid { RowSpacing = 8 };
        FitUnityPicker(panel, (multiple ? 250 + 68 * Math.Min(choices.Length, 6) : 230) + (checkEditor ? 48 : 0), sizeToContent: true);
        panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        panel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star), MinHeight = multiple ? 72 : 40 });
        panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = title, Content = panel, CloseButtonText = "キャンセル",
            IsPrimaryButtonEnabled = false, DefaultButton = ContentDialogButton.None
        };
        if (canBack) dialog.SecondaryButtonText = "戻る";
        var header = new StackPanel { Spacing = 7 };
        var source = Paragraph(string.Join("\n", context.Split('\n').Select(UnityArchiveSelection.DisplayEntry)));
        source.MaxLines = 3;
        source.TextTrimming = TextTrimming.CharacterEllipsis;
        ToolTipService.SetToolTip(source, source.Text);
        header.Children.Add(source);
        header.Children.Add(InspectorNote(!multiple ? "名前を押すと検査後に Unity で開きます。" : materials
            ? "選んだファイルを 1 つのパッケージにまとめます。Unity の Import 画面で確認してから取り込めます。"
            : $"圧縮ファイルの中に {choices.Length:N0} 件あります。選んだものを 1 件ずつ Unity に渡します。各 Import の完了を確認してから次へ進みます。"));
        if (materials) ShowMaterialDestination(header, destination, true);
        var select = new Button();
        var clear = new Button();
        var selectedOnly = new ToggleButton { Content = "選択中のみ", HorizontalAlignment = HorizontalAlignment.Right };
        var bulk = new CommandStrip { Spacing = 6 };
        bulk.Children.Add(select);
        bulk.Children.Add(clear);
        bulk.Children.Add(selectedOnly);
        if (multiple)
        {
            header.Children.Add(filter);
            header.Children.Add(bulk);
        }
        var summary = InspectorNote("");
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        if (multiple) header.Children.Add(summary);
        panel.Children.Add(header);
        var options = new StackPanel { Spacing = 4, Margin = new Thickness(0, 0, 14, 0) };
        var list = new ScrollViewer { Content = options, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(list, materials ? "圧縮ファイル内のファイル" : "Unity パッケージ");
        Grid.SetRow(list, 1);
        panel.Children.Add(list);
        var warningText = Paragraph("", 13);
        AutomationProperties.SetLiveSetting(warningText, AutomationLiveSetting.Polite);
        var resultsOnly = FileLink("");
        resultsOnly.VerticalAlignment = VerticalAlignment.Center;
        ToolTipService.SetToolTip(resultsOnly, "検索で隠れた選択をすべて解除し、検索に一致したものをすべて選択します。");
        var clearHidden = FileLink("");
        ToolTipService.SetToolTip(clearHidden, "検索結果のチェックは変えず、検索に一致しない項目のチェックだけを外します。");
        var warningActions = new CommandStrip { Spacing = 6, Children = { clearHidden, resultsOnly } };
        var warning = new StackPanel { Spacing = 2, Children = { warningText, warningActions } };
        var footer = new StackPanel { Spacing = 6 };
        footer.Children.Add(warning);
        Grid.SetRow(footer, 2);
        panel.Children.Add(footer);

        static string Display(UnityChoice choice) => choice.Name.Length > 0 ? choice.Name : choice.Label;
        var repeated = choices.GroupBy(Display, StringComparer.OrdinalIgnoreCase).Where(g => g.Count() > 1)
            .Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var rendered = new Dictionary<int, (CheckBox Mark, Button Shortcut)>();
        bool FocusMark(int index)
        {
            if (!rendered.TryGetValue(index, out var row)) return false;
            // A newly appended row has no bounds when the previous "more"
            // button loses focus. Measure first so its check is visible too.
            bool added = row.Mark.ActualHeight == 0;
            if (added) list.UpdateLayout();
            if (!row.Mark.Focus(FocusState.Keyboard)) return false;
            if (added)
                row.Mark.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0.5 });
            return true;
        }
        int direct = -1;
        void Update()
        {
            int count = selection.Count;
            bool tooMany = !materials && count > 256;
            int visible = selection.Visible.Length;
            filterState.SelectedOnly = selection.SelectedOnly;
            filter.IsEnabled = !selection.SelectedOnly;
            selectedOnly.IsChecked = selection.SelectedOnly;
            selectedOnly.IsEnabled = count > 0;
            select.Content = selection.Filtering ? $"絞り込んだ {visible:N0} 件を選択" : "すべて選択";
            select.Visibility = If(!selection.SelectedOnly);
            clear.Content = selection.SelectedOnly ? "すべて解除" : selection.Filtering ? "絞り込んだ分の選択を解除" : "選択を解除";
            select.IsEnabled = selection.CanSelect;
            clear.IsEnabled = selection.CanClear;
            summary.Text = selection.SelectedOnly ? $"選択中の {count:N0} 件を表示しています。検索条件は一時的に外しています。" :
                (selection.Filtering ? $"{choices.Length:N0} 件中 {visible:N0} 件を表示" : $"{choices.Length:N0} 件") +
                (count == 0 ? "　名前を押して選択できます。" : $"　選択中 {count:N0} 件");
            string hidden = selection.HiddenCount == 0 ? "" :
                $"検索で隠れている選択済みの{label}が {selection.HiddenCount:N0} 件あります。これも Unity に渡します。";
            warningText.Text = tooMany ? (hidden == "" ? "" : hidden + "\n") +
                "一度に検査できるパッケージは 256 件までです。選択を減らしてください。" : hidden;
            resultsOnly.Content = $"検索結果の {visible:N0} 件だけを選択";
            resultsOnly.Visibility = If(selection.CanSelectResultsOnly);
            // When every match is already checked, both actions do the same thing.
            clearHidden.Content = $"検索外の {selection.HiddenCount:N0} 件を解除";
            clearHidden.Visibility = If(selection.CanClearHidden && (selection.CanSelect || !selection.CanSelectResultsOnly));
            warningActions.Visibility = If(clearHidden.Visibility == Visibility.Visible || selection.CanSelectResultsOnly);
            warning.Visibility = If(warningText.Text.Length > 0);
            dialog.PrimaryButtonText = !multiple ? "" : count == 0 ? "Unity に渡す" : $"Unity に渡す　{count:N0} 件";
            dialog.IsPrimaryButtonEnabled = count > 0 && !tooMany;
            // Sync the realized batch without resetting scroll position or keyboard focus.
            foreach (var (index, row) in rendered)
            {
                row.Mark.IsChecked = selection.IsSelected(index);
                if (materials) row.Shortcut.IsEnabled = selection.CanSelectOnlyMaterial(index);
                else row.Shortcut.Visibility = If(selection.CanOpenSingle(index));
            }
        }

        const int batch = 40;
        int generation = 0;
        Action? appendNext = null;
        bool CanResetSearch() => multiple && selection.Filtering && !selection.SelectedOnly && selection.Visible.Length == 0;
        var resetSearch = FileLink("検索語をクリア");
        ToolTipService.SetToolTip(resetSearch, "選択を維持してすべての候補を表示します");
        resetSearch.Click += (_, _) =>
        {
            if (direct >= 0 || PendingSearch() || !CanResetSearch()) return;
            filter.Focus(FocusState.Keyboard);
            filter.Text = "";
        };
        var more = new Button { HorizontalAlignment = HorizontalAlignment.Stretch };
        more.Click += (_, _) =>
        {
            if (appendNext == null || filterState.Rendered >= selection.Visible.Length) return;
            int first = selection.Visible[filterState.Rendered];
            appendNext();
            FocusMark(first);
        };
        void Draw(bool restore = false)
        {
            int current = ++generation;
            int initial = restore ? filterState.Rendered : 0;
            appendNext = null;
            filterState.Rendered = 0;
            options.Children.Clear();
            rendered.Clear();
            if (list.IsLoaded && !restore) list.ChangeView(null, 0, null, true);
            if (selection.Visible.Length == 0)
            {
                options.Children.Add(InspectorNote($"該当する{label}はありません。"));
                if (CanResetSearch()) options.Children.Add(resetSearch);
            }
            UIElement Row(int index)
            {
                var choice = choices[index];
                string name = Display(choice);
                var caption = new StackPanel { Spacing = 2 };
                var text = Paragraph(name);
                text.IsTextSelectionEnabled = false;
                caption.Children.Add(text);
                if (choice.Label != name && (repeated.Contains(name) || selection.Filtering && !selection.SelectedOnly))
                    caption.Children.Add(InspectorNote(choice.Label));
                if (choice.ProjectLabel.Length > 0)
                    caption.Children.Add(InspectorNote(choice.ProjectLabel));
                var size = InspectorNote(choice.Detail);
                size.VerticalAlignment = VerticalAlignment.Center;
                // Expose a single accessible control for each choice. The
                // caption, status and size belong to that same hit target.
                var info = InspectorLine(caption, size);
                info.IsHitTestVisible = false;
                foreach (var part in caption.Children)
                    AutomationProperties.SetAccessibilityView(part, AccessibilityView.Raw);
                AutomationProperties.SetAccessibilityView(size, AccessibilityView.Raw);
                string description = string.Join("　", new[] { choice.Label, choice.Detail, choice.ProjectLabel }
                    .Where(s => s.Length > 0));
                void OpenOne()
                {
                    if (current != generation || direct >= 0 || PendingSearch()) return;
                    if (multiple ? !selection.CanOpenSingle(index) : !selection.ClickName(index)) return;
                    direct = index;
                    dialog.Hide();
                }
                if (!multiple)
                {
                    var single = LiveButton("", OpenOne);
                    single.Content = info;
                    single.HorizontalAlignment = single.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                    AutomationProperties.SetName(single, description + "　Unityで開く");
                    ToolTipService.SetToolTip(single, choice.Label);
                    return single;
                }

                // Like the React label, the whole name toggles its checkbox.
                // A separate action is the only shortcut for a single package.
                var mark = new CheckBox
                {
                    Content = info, IsChecked = selection.IsSelected(index),
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                    MinWidth = 0, Padding = new(8, 6, 4, 6)
                };
                AutomationProperties.SetName(mark, description + " を選択");
                ToolTipService.SetToolTip(mark, choice.Label);
                mark.GotFocus += (_, _) => filterState.Previous = index;
                mark.Click += (_, _) =>
                {
                    if (current != generation || direct >= 0) return;
                    if (PendingSearch()) { mark.IsChecked = selection.IsSelected(index); return; }
                    bool reviewing = selection.SelectedOnly;
                    selection.Check(index, mark.IsChecked == true);
                    if (!reviewing) { Update(); return; }
                    if (selection.SelectedOnly) Draw(restore: true);
                    else RestoreSearch();
                    if (!FocusMark(selection.FocusAfterRemoval(index))) filter.Focus(FocusState.Keyboard);
                };
                Button shortcut;
                if (materials)
                {
                    shortcut = LiveButton("この1件のみ選択", () =>
                    {
                        if (current != generation || direct >= 0 || PendingSearch() || !selection.TrySelectOnlyMaterial(index)) return;
                        if (selection.SelectedOnly) Draw();
                        else Update();
                        if (rendered.TryGetValue(index, out var selectedRow))
                            selectedRow.Mark.Focus(FocusState.Programmatic);
                    });
                    shortcut.IsEnabled = selection.CanSelectOnlyMaterial(index);
                    AutomationProperties.SetName(shortcut, choice.Label + " のみを選択");
                    ToolTipService.SetToolTip(shortcut, "検索で隠れているファイルを含め、ほかの選択をすべて解除します。");
                }
                else
                {
                    shortcut = LiveButton("Unityで開く", OpenOne);
                    shortcut.Visibility = If(selection.CanOpenSingle(index));
                    AutomationProperties.SetName(shortcut, choice.Label + " だけを Unity で開く");
                    ToolTipService.SetToolTip(shortcut, "このパッケージだけを検査して Unity で開きます。");
                }
                shortcut.Style = (Style)Resources["FileShortcutStyle"];
                shortcut.VerticalAlignment = VerticalAlignment.Center;
                shortcut.GotFocus += (_, _) => filterState.Previous = index;
                rendered.Add(index, (mark, shortcut));
                return LibraryPages.Line(mark, shortcut);
            }

            // Extend the current search in place. Already visible checkboxes
            // retain their identity, focus and scroll position.
            void Append(int limit)
            {
                if (current != generation || direct >= 0) return;
                int end = Math.Min(selection.Visible.Length, limit);
                while (filterState.Rendered < end)
                {
                    int position = filterState.Rendered;
                    options.Children.Insert(position, Row(selection.Visible[position]));
                    filterState.Rendered++;
                }
                int remaining = selection.Visible.Length - end;
                if (remaining == 0)
                {
                    appendNext = null;
                    if (options.Children.Contains(more)) options.Children.Remove(more);
                    return;
                }
                more.Content = $"さらに {Math.Min(batch, remaining)} 件を表示";
                if (!options.Children.Contains(more)) options.Children.Add(more);
            }
            appendNext = () => Append(filterState.Rendered + batch);
            Append(Math.Max(batch, initial));
            Update();
        }

        // Like the React list, scrolling alone reaches the last entry. Keep
        // the explicit button for keyboard and accessibility navigation.
        int pending = -1;
        list.ViewChanged += (_, _) =>
        {
            if (appendNext == null || pending == generation) return;
            int current = pending = generation;
            int before = filterState.Rendered;
            if (!list.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
            {
                if (current != generation) return;
                pending = -1;
                if (!list.IsLoaded || before != filterState.Rendered || more.FocusState != FocusState.Unfocused ||
                    list.ViewportHeight <= 0 ||
                    list.ScrollableHeight - list.VerticalOffset > list.ViewportHeight) return;
                appendNext?.Invoke();
            })) pending = -1;
        };

        void RestoreSearch()
        {
            filterState.Rendered = filterState.SearchPage.Rendered;
            Draw(restore: true);
            list.UpdateLayout();
            list.ChangeView(null, filterState.SearchPage.Offset, null, true);
        }

        clearHidden.Click += (_, _) =>
        {
            if (direct >= 0 || PendingSearch() || !selection.TryClearHidden()) return;
            Update();
            filter.Focus(FocusState.Programmatic);
        };
        resultsOnly.Click += (_, _) =>
        {
            if (direct >= 0 || PendingSearch() || !selection.TrySelectResultsOnly()) return;
            Update();
            // This action disappears once there are no hidden checks left.
            // Keep focus away from the dialog's confirmation button.
            filter.Focus(FocusState.Programmatic);
        };
        select.Click += (_, _) =>
        {
            if (direct >= 0 || PendingSearch()) return;
            selection.SetVisible(true);
            Update();
        };
        clear.Click += (_, _) =>
        {
            if (direct >= 0 || PendingSearch()) return;
            bool reviewing = selection.SelectedOnly;
            selection.SetVisible(false);
            if (reviewing)
            {
                RestoreSearch();
                filter.Focus(FocusState.Keyboard);
            }
            else Update();
        };
        selectedOnly.Click += (_, _) =>
        {
            if (direct >= 0 || PendingSearch()) { selectedOnly.IsChecked = selection.SelectedOnly; return; }
            if (!selection.SelectedOnly)
                filterState.SearchPage = (list.VerticalOffset, filterState.Rendered);
            selection.ShowSelected(selectedOnly.IsChecked == true);
            if (selection.SelectedOnly) Draw();
            else RestoreSearch();
        };
        input.Changed += text =>
        {
            if (selection.SelectedOnly || filterState.Query == text) return;
            filterState.Query = text;
            filterState.Previous = -1;
            selection.Filter(text);
            Draw();
        };
        dialog.PrimaryButtonClick += (_, e) =>
        {
            if (PendingSearch()) e.Cancel = true;
        };
        dialog.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || !multiple || direct >= 0 || PendingSearch() ||
                e.Key != VirtualKey.F || !MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (selection.SelectedOnly)
            {
                selection.ShowSelected(false);
                RestoreSearch();
            }
            e.Handled = filter.Focus(FocusState.Keyboard);
            if (e.Handled) filter.SelectAll();
        };
        bool IgnoreNavigation() => direct >= 0 || PendingSearch() || MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift);
        filter.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || IgnoreNavigation() || selection.SelectedOnly) return;
            if (e.Key == VirtualKey.Down && selection.Visible.Length > 0)
                e.Handled = FocusMark(selection.Visible[0]);
            else if (e.Key == VirtualKey.Down && CanResetSearch())
                e.Handled = resetSearch.Focus(FocusState.Keyboard);
            else if (e.Key == VirtualKey.Escape && filter.Text.Length > 0)
            {
                e.Handled = true;
                filter.Text = "";
            }
        };
        selectedOnly.PreviewKeyDown += (_, e) =>
        {
            if (!e.Handled && !IgnoreNavigation() && selection.SelectedOnly && e.Key == VirtualKey.Down)
                e.Handled = FocusMark(selection.Visible[0]);
        };
        options.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || IgnoreNavigation() || e.Key is not (VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right)) return;
            if (e.Key == VirtualKey.Up && resetSearch.FocusState != FocusState.Unfocused)
            {
                e.Handled = filter.Focus(FocusState.Keyboard);
                return;
            }
            int index = filterState.Previous;
            if (!rendered.TryGetValue(index, out var row) ||
                row.Mark.FocusState == FocusState.Unfocused && row.Shortcut.FocusState == FocusState.Unfocused) return;
            if (e.Key is VirtualKey.Left or VirtualKey.Right)
            {
                if (e.Key == VirtualKey.Right && row.Mark.FocusState != FocusState.Unfocused &&
                    row.Shortcut.Visibility == Visibility.Visible && row.Shortcut.IsEnabled)
                    e.Handled = row.Shortcut.Focus(FocusState.Keyboard);
                else if (e.Key == VirtualKey.Left && row.Shortcut.FocusState != FocusState.Unfocused)
                    e.Handled = FocusMark(index);
                return;
            }
            int next = Array.BinarySearch(selection.Visible, index) + (e.Key == VirtualKey.Up ? -1 : 1);
            if (next < 0)
            {
                e.Handled = selection.SelectedOnly ? selectedOnly.Focus(FocusState.Keyboard) : filter.Focus(FocusState.Keyboard);
                return;
            }
            if (next >= selection.Visible.Length) return;
            // Moving past a batch boundary should not require a detour through
            // the "more" button or move focus to a single-package shortcut.
            if (next >= filterState.Rendered) appendNext?.Invoke();
            e.Handled = FocusMark(selection.Visible[next]);
        };
        Draw(restore: true);
        dialog.Opened += (_, _) => FocusMark(filterState.Previous);
        var result = await ShowUnityPicker(dialog, list, filterState, checkEditor ? footer : null, systemChoice);
        if (canBack && result == ContentDialogResult.Secondary)
        {
            filterState.Checked = selection.Chosen();
            return [-1];
        }
        if (direct >= 0) return [direct];
        if (result == ContentDialogResult.None && systemChoice?.Requested == true && dialog.IsPrimaryButtonEnabled)
            return selection.Chosen();
        return result == ContentDialogResult.Primary && dialog.IsPrimaryButtonEnabled ? selection.Chosen() : [];
    }
}
