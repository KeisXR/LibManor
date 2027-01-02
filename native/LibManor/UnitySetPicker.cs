using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private static string SetPackageLabel(UnitySelection.Package p) =>
        UnityArchiveSelection.DisplayEntry(p.File) +
        (p.Entry.Length == 0 ? "" : "　›　" + UnityArchiveSelection.DisplayEntry(p.Entry));

    // WinUI also exposes the header's own button. Its initial accessible
    // name can survive Header changes and even a detach during filtering.
    private static void SetPickerHeading(Expander details, string text, string prefix = "")
    {
        void SyncButton(TextBlock label)
        {
            if (Ancestor<ButtonBase>(label) is { } button && Ancestor<Expander>(button) == details)
                AutomationProperties.SetName(button, AutomationProperties.GetName(details));
        }
        AutomationProperties.SetName(details, prefix + text);
        if (details.Header is not TextBlock heading)
        {
            heading = new TextBlock { TextWrapping = TextWrapping.Wrap };
            heading.Loaded += (_, _) => SyncButton(heading);
            details.Header = heading;
        }
        heading.Text = text;
        if (heading.IsLoaded) SyncButton(heading);
    }

    private Grid SetPackageList(ContentDialog dialog, AssetSet set, UnitySelection selection, Func<bool> active,
        out Action savePosition, Action<string>? openProduct = null, UnitySetFilters? filters = null, bool editorRequired = false)
    {
        var state = filters ?? new UnitySetFilters();
        selection.Annotate(set);
        state.Reconcile(selection);
        var body = new Grid { RowSpacing = 6 };
        body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        body.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star), MinHeight = 60 });
        body.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var header = new StackPanel { Spacing = 6 };
        body.Children.Add(header);
        var bar = new CommandStrip { Spacing = 4 };
        AutomationProperties.SetName(bar, "状態で絞り込み");
        var modes = new List<(ToggleButton Button, string? Status, bool Selected)>();
        ToggleButton Mode(string text, string? status = null, bool selected = false)
        {
            var button = new ToggleButton
            {
                Content = text, Padding = new(6, 3, 6, 3), MinHeight = 26, MinWidth = 0, FontSize = 12
            };
            bar.Children.Add(button);
            modes.Add((button, status, selected));
            return button;
        }
        Mode($"すべて {selection.Groups.Length}");
        foreach (string status in selection.Statuses)
            Mode($"{status} {selection.Groups.Count(g => g.Status == status)}", status);
        var selectedMode = Mode("選択中", selected: true);
        var search = new TextBox { Text = state.Query, PlaceholderText = "商品名・ファイル名で検索" };
        var input = search.WatchFilter();
        AutomationProperties.SetName(search, search.PlaceholderText);
        AutomationProperties.SetHelpText(search, "Ctrl+F で候補の検索欄へ移動、Esc で検索語をクリア");
        var actions = new CommandStrip { Spacing = 4 };
        var recommended = selection.All.Count(p => p.Recommended);
        var reset = new Button { Content = $"推奨を選択 {recommended}" };
        var clear = new Button { Content = "選択を解除" };
        ToolTipService.SetToolTip(reset, "絞り込みにかかわらず、セット全体を推奨の選択に戻します。");
        ToolTipService.SetToolTip(clear, "絞り込みにかかわらず、すべての選択を解除します。");
        var queue = new ToggleButton { IsChecked = state.Queue };
        foreach (var action in new ButtonBase[] { reset, clear, queue })
        {
            action.FontSize = 12;
            action.Padding = new(6, 4, 6, 4);
            action.MinWidth = 0;
            actions.Children.Add(action);
        }
        actions.Visibility = If(selection.All.Length > 0);
        if (selection.Groups.Length > 0)
        {
            header.Children.Add(bar);
            header.Children.Add(LibraryPages.Band(search, actions, 448));
        }

        var list = new StackPanel { Spacing = 12, Padding = new(0, 0, 12, 0) };
        var scroll = new ScrollViewer { Content = list, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        void RememberPosition()
        {
            if (!scroll.IsLoaded) return;
            if (state.Queue) state.QueueOffset = scroll.VerticalOffset;
            else state.Offset = scroll.VerticalOffset;
        }
        savePosition = RememberPosition;
        Grid.SetRow(scroll, 1);
        body.Children.Add(scroll);
        var footer = new StackPanel { Spacing = 4 };
        var summary = InspectorNote("");
        var warning = Paragraph("", 13);
        var clearHidden = FileLink("絞り込み外の選択を解除");
        ToolTipService.SetToolTip(clearHidden, "絞り込みに一致した商品の選択をすべて残し、ほかの商品を送信順から外します。");
        var warningRow = LibraryPages.Band(warning, clearHidden, 420);
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        AutomationProperties.SetLiveSetting(warning, AutomationLiveSetting.Polite);
        footer.Children.Add(summary);
        footer.Children.Add(warningRow);
        Grid.SetRow(footer, 2);
        body.Children.Add(footer);

        var order = new Dictionary<UnitySelection.Package, int>(ReferenceEqualityComparer.Instance);
        var rendered = new List<(UnitySelection.Package Package, CheckBox Box, TextBlock Number)>();
        var installed = new List<(UnitySelection.Group Group, Expander Details)>();
        var visible = selection.Groups;
        var matching = selection.Groups;
        var outside = new HashSet<UnitySelection.Package>(ReferenceEqualityComparer.Instance);
        string FilterMark(UnitySelection.Package package) => outside.Contains(package) ? "［絞り込み外］" : "";
        // The inline order mirrors the complete request, including checked
        // products outside the filter. The toolbar still opens an editable list.
        var previewRows = new StackPanel { Spacing = 4 };
        var preview = SavedDetails("", previewRows);
        UnitySelection.Package[] previewOrder = [];
        int previewRendered = 0;
        void ShowPreview()
        {
            if (previewRows.Children.Count != 0 || previewOrder.Length == 0) return;
            previewRows.Children.Add(InspectorNote("1 件ずつ完了を待って渡します。"));
            AppendBatch(previewRows, previewOrder.Select((package, index) => (package, index)).ToArray(), row =>
                Paragraph($"#{row.index + 1}　{FilterMark(row.package)}{InspectionDisplay.Label(row.package.Title)} ／ {SetPackageLabel(row.package)}", 13),
                previewRendered, count => previewRendered = count);
        }
        preview.Expanding += (_, _) => ShowPreview();
        void UpdatePreview(UnitySelection.Summary current)
        {
            var count = current.Ordered.Length;
            preview.Visibility = If(!state.Queue && count > 0);
            // The same order can hide different products after a search.
            // Use all matching groups, including those beyond the first batch.
            var hidden = new HashSet<UnitySelection.Package>(ReferenceEqualityComparer.Instance);
            if (matching.Length != selection.Groups.Length)
            {
                hidden.UnionWith(current.Ordered);
                hidden.ExceptWith(matching.SelectMany(group => group.Packages));
            }
            bool sameFilter = outside.SetEquals(hidden);
            outside = hidden;
            if (state.Queue) return;
            bool sameOrder = previewOrder.SequenceEqual(current.Ordered, ReferenceEqualityComparer.Instance);
            if (sameOrder && sameFilter) return;
            if (!sameOrder) previewRendered = 0;
            bool wasShort = previewOrder.Length is > 0 and <= 4;
            previewOrder = current.Ordered;
            previewRows.Children.Clear();
            SetPickerHeading(preview, $"送信順　{current.ProductCount} 商品・{count} パッケージ");
            bool shortOrder = count is > 0 and <= 4;
            if (wasShort != shortOrder || count == 0) preview.IsExpanded = shortOrder;
            if (preview.IsExpanded) ShowPreview();
        }

        void UpdateRow(UnitySelection.Package package, CheckBox box, TextBlock number)
        {
            var index = order.GetValueOrDefault(package);
            box.IsChecked = index > 0;
            number.Text = index > 0 ? $"#{index}" : "";
            AutomationProperties.SetName(box, (index > 0 ? $"送信順 {index} 番目　" : "") +
                FilterMark(package) + InspectionDisplay.Label(package.Title) + "　" + SetPackageLabel(package));
        }

        static void UpdateInstalled(UnitySelection.Group group, Expander details)
        {
            int count = group.Packages.Count(p => p.Selected);
            var label = $"もう一度渡すパッケージを選ぶ　{group.Packages.Length} 件" +
                (count > 0 ? $" ・ 選択中 {count} 件" : "");
            SetPickerHeading(details, label, InspectionDisplay.Label(group.Title) + "　");
        }

        UnitySelection.Summary Update()
        {
            var current = selection.Summarize(visible);
            var count = current.Ordered.Length;
            order.Clear();
            for (var i = 0; i < count; i++) order.Add(current.Ordered[i], i + 1);
            UpdatePreview(current);
            foreach (var row in rendered) UpdateRow(row.Package, row.Box, row.Number);
            foreach (var row in installed) UpdateInstalled(row.Group, row.Details);
            reset.IsEnabled = selection.All.Any(p => p.Selected != p.Recommended) && recommended > 0;
            queue.IsEnabled = clear.IsEnabled = count > 0;
            queue.IsChecked = state.Queue;
            queue.Content = state.Queue ? "候補に戻る" : $"送信順 {count}";
            bar.IsHitTestVisible = search.IsEnabled = !state.Queue;
            selectedMode.Visibility = If(count > 0);
            selectedMode.Content = $"選択中 {current.ProductCount}";
            foreach (var mode in modes)
            {
                mode.Button.IsEnabled = !state.Queue;
                mode.Button.IsChecked = !state.Queue && mode.Selected == state.SelectedOnly && mode.Status == state.Status;
            }
            summary.Text = count == 0 ? "渡すパッケージを選んでください。" :
                $"選択中　{current.ProductCount} 商品・{current.FileCount} ファイル・{count} パッケージ";
            var hidden = current.HiddenCount > 0
                ? $"絞り込みで隠れている {current.HiddenCount} 件も渡します。「送信順」で確認できます。" : "";
            warning.Text = string.Join("\n", new[] { hidden, current.LimitMessage }.Where(s => s.Length > 0));
            clearHidden.Visibility = If(!state.Queue && current.HiddenCount > 0 && current.HiddenCount < count);
            warningRow.Visibility = If(warning.Text.Length > 0);
            if (active())
            {
                dialog.PrimaryButtonText = editorRequired ? "Unity に渡す" :
                    count > 0 ? $"検査して Unity に渡す　{count} 件" : "検査して Unity に渡す";
                dialog.IsPrimaryButtonEnabled = count > 0 && current.LimitMessage.Length == 0 && !editorRequired;
            }
            return current;
        }

        CheckBox PackageRow(UnitySelection.Package p)
        {
            var name = new StackPanel { Spacing = 2 };
            if (state.Queue) name.Children.Add(InspectorHeading(FilterMark(p) + InspectionDisplay.Label(p.Title)));
            var text = Paragraph(state.Queue ? SetPackageLabel(p) : UnityArchiveSelection.DisplayEntry(p.EntryName));
            text.IsTextSelectionEnabled = false;
            name.Children.Add(text);
            if (!state.Queue && p.ShowEntryPath) name.Children.Add(InspectorNote(UnityArchiveSelection.DisplayEntry(p.Entry)));
            var number = InspectorHeading("");
            var line = InspectorLine(name, number);
            line.IsHitTestVisible = false;
            foreach (var child in name.Children) AutomationProperties.SetAccessibilityView(child, AccessibilityView.Raw);
            AutomationProperties.SetAccessibilityView(number, AccessibilityView.Raw);
            var box = new CheckBox { Content = line, Padding = new(6, 3, 2, 3),
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch };
            ToolTipService.SetToolTip(box, InspectionDisplay.Label(p.Path) +
                (p.Entry.Length > 0 ? "\n" + InspectionDisplay.Label(p.Entry) : ""));
            UpdateRow(p, box, number);
            rendered.Add((p, box, number));
            box.Click += (_, _) =>
            {
                if (!active()) return;
                p.Selected = box.IsChecked == true;
                if (state.Queue && !p.Selected && selection.All.Any(q => q.Selected))
                {
                    // The order view can only remove entries. Keep its loaded
                    // batches and keyboard position instead of rebuilding it.
                    var index = list.Children.IndexOf(box);
                    if (index < 0) return;
                    var focus = box.FocusState;
                    list.Children.RemoveAt(index);
                    rendered.RemoveAll(row => row.Box == box);
                    Update();
                    if (focus == FocusState.Keyboard && list.Children[Math.Min(index, list.Children.Count - 1)] is Control next)
                        next.Focus(FocusState.Keyboard);
                }
                else if (state.Queue || state.SelectedOnly && !selection.All.Any(q => q.Selected && q.Product == p.Product))
                {
                    if (!state.Queue) state.Offset = scroll.VerticalOffset;
                    Draw(restore: true);
                }
                else Update();
            };
            return box;
        }

        UIElement ProductRow(UnitySelection.Group group)
        {
            state.Rendered++;
            var section = new StackPanel { Spacing = 5 };
            var badges = new CommandStrip { Spacing = 4 };
            badges.Children.Add(CardBadge(group.Status));
            if (group.Duplicate) badges.Children.Add(CardBadge("重複を集約"));
            var title = InspectorHeading(InspectionDisplay.Label(group.Title), 15);
            title.VerticalAlignment = VerticalAlignment.Center;
            var head = LibraryPages.Line(badges, title, false);
            if (openProduct != null && (group.Status == "未取得" || group.Packages.Length == 0))
            {
                var show = FileLink("商品を見る", () => openProduct(group.Product));
                AutomationProperties.SetName(show, title.Text + "　商品を見る");
                section.Children.Add(InspectorLine(head, show));
            }
            else section.Children.Add(head);
            if (group.Reason.Length > 0) section.Children.Add(InspectorNote(InspectionDisplay.Label(group.Reason)));
            if (group.Recorded.Length > 0)
            {
                var records = new CommandStrip { Spacing = 4 };
                records.Children.Add(InspectorNote("セットの指定ファイル"));
                foreach (var name in group.Recorded) records.Children.Add(CardBadge(UnityArchiveSelection.DisplayEntry(name)));
                section.Children.Add(records);
                if (group.MissingRecorded.Length > 0)
                    section.Children.Add(InspectorNote("候補にない指定ファイル　" +
                        string.Join("、", group.MissingRecorded.Select(UnityArchiveSelection.DisplayEntry))));
            }
            if (group.Packages.Length == 0)
            {
                section.Children.Add(InspectorNote("渡せる .unitypackage がありません。未取得ファイルの自動ダウンロードは行いません。"));
                return section;
            }

            var files = new StackPanel { Spacing = 5 };
            if (group.Ambiguous) files.Children.Add(InspectorNote("候補を確認し、必要な .unitypackage を選んでください。"));
            var sources = group.Packages.GroupBy(p => p.PathKey).ToArray();
            AppendBatch(files, sources, source =>
            {
                var block = new StackPanel { Spacing = 2 };
                var first = source.First();
                bool recorded = group.Recorded.Contains(first.File.Trim(), StringComparer.OrdinalIgnoreCase);
                if (recorded || sources.Length > 1 || first.Entry.Length > 0)
                {
                    var label = InspectorHeading(UnityArchiveSelection.DisplayEntry(first.File), 13);
                    ToolTipService.SetToolTip(label, InspectionDisplay.Label(first.Path));
                    block.Children.Add(recorded ? InspectorLine(label, CardBadge("指定ファイル")) : label);
                }
                var key = (group.Product, first.PathKey);
                AppendBatch(block, source.ToArray(), PackageRow, state.PackageCounts.GetValueOrDefault(key),
                    count => state.PackageCounts[key] = count);
                return block;
            }, state.SourceCounts.GetValueOrDefault(group.Product), count => state.SourceCounts[group.Product] = count);
            if (group.Status == "導入済み")
            {
                var detail = SavedDetails("", files, group.Packages.Any(p => p.Selected) || state.Expanded.Contains(group.Product));
                detail.Expanding += (_, _) => state.Expanded.Add(group.Product);
                detail.Collapsed += (_, _) => state.Expanded.Remove(group.Product);
                installed.Add((group, detail));
                UpdateInstalled(group, detail);
                section.Children.Add(detail);
            }
            else section.Children.Add(files);
            return section;
        }

        int generation = 0;
        void RestorePosition()
        {
            var currentDraw = generation;
            double offset = state.Queue ? state.QueueOffset : state.Offset;
            if (offset <= 0) return;
            DispatcherQueue.TryEnqueue(() =>
            {
                if (currentDraw == generation && active() && scroll.IsLoaded)
                    scroll.ChangeView(null, offset, null, true);
            });
        }
        // The same picker can reopen after Back, or be rebuilt for a fresh
        // plan. Never apply a delayed restore to a different view or plan.
        scroll.Loaded += (_, _) => RestorePosition();
        bool FilterIsCurrent() => body.IsLoaded && active() && !state.Queue &&
            !input.Composing && search.Text == input.Text && input.Text == state.Query;
        clearHidden.Click += (_, _) =>
        {
            if (!FilterIsCurrent() || !state.TryClearHidden(selection, visible)) return;
            var focus = clearHidden.FocusState;
            Update();
            if (focus == FocusState.Keyboard) queue.Focus(FocusState.Keyboard);
        };
        void ClearFilters()
        {
            if (!FilterIsCurrent() || visible.Length != 0) return;
            state.Status = null;
            state.SelectedOnly = false;
            state.Query = "";
            input.Restore("");
            search.Text = "";
            Draw();
            search.Focus(FocusState.Keyboard);
        }
        void Draw(bool restore = false)
        {
            generation++;
            bool wasQueue = state.Queue;
            state.Reconcile(selection);
            if (wasQueue && !state.Queue) restore = true;
            if (!state.Queue && !restore) state.ResetPosition();
            rendered.Clear();
            installed.Clear();
            list.Children.Clear();
            if (scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
            matching = selection.FilterProducts(input.Text, state.Status, state.SelectedOnly);
            visible = state.Queue ? selection.Groups : matching;
            var current = Update();
            if (state.Queue)
            {
                list.Children.Add(InspectorNote("検索と絞り込みを一時的に外しています。次の順で 1 件ずつ完了を待って渡します。"));
                AppendBatch(list, current.Ordered, PackageRow, state.QueueRendered,
                    count => state.QueueRendered = count);
                if (scroll.IsLoaded) RestorePosition();
                return;
            }
            if (selection.DuplicateCount > 0)
                list.Children.Add(InspectorNote($"セット内の複数の場所にある商品（{selection.DuplicateCount} 件）は 1 件にまとめています。"));
            if (selection.Groups.Length == 0)
                list.Children.Add(InspectorNote("このセットに受け渡し対象の商品はありません。"));
            else if (visible.Length == 0)
                list.Children.Add(LibraryPages.Band(InspectorNote("該当する商品がありません。"),
                    FileLink("絞り込みを解除", ClearFilters), 320));
            int initial = state.Rendered;
            state.Rendered = 0;
            AppendBatch(list, visible, ProductRow, initial);
            list.Children.Add(preview);
            if (selection.All.Length > 0)
                list.Children.Add(InspectorNote("渡す前にパッケージを 1 件ずつ検査します。途中でキャンセル・失敗すると残りの送信は止まります。すでに渡した分は自動では戻りません。"));
            if (restore && scroll.IsLoaded) RestorePosition();
        }

        foreach (var mode in modes)
            mode.Button.Click += (_, _) =>
            {
                state.Status = mode.Status;
                state.SelectedOnly = mode.Selected;
                Draw();
            };
        reset.Click += (_, _) => { foreach (var p in selection.All) p.Selected = p.Recommended; Draw(); };
        clear.Click += (_, _) => { foreach (var p in selection.All) p.Selected = false; Draw(); };
        queue.Click += (_, _) =>
        {
            RememberPosition();
            state.Queue = queue.IsChecked == true;
            Draw(restore: !state.Queue);
        };
        void Find(object sender, KeyRoutedEventArgs e)
        {
            if (e.Handled || e.Key != VirtualKey.F || !MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift) ||
                !body.IsLoaded || !active() || input.Composing || search.Text != input.Text || selection.Groups.Length == 0) return;
            if (state.Queue)
            {
                RememberPosition();
                state.Queue = false;
                Draw(restore: true);
            }
            e.Handled = search.Focus(FocusState.Keyboard);
            if (e.Handled) search.SelectAll();
        }
        body.Loaded += (_, _) => dialog.PreviewKeyDown += Find;
        body.Unloaded += (_, _) => dialog.PreviewKeyDown -= Find;
        input.Changed += text => { state.Query = text; Draw(); };
        search.KeyDown += (_, e) =>
        {
            if (!input.Composing && e.Key == Windows.System.VirtualKey.Escape && search.Text.Length > 0)
            {
                search.Text = "";
                e.Handled = true;
            }
        };
        Draw(restore: true);
        return body;
    }
}
