using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;

namespace LibManor;

public sealed partial class MainPage
{
    private string? editingFolderId;
    private string? browsedSetId;
    private string panelSetQuery = "";
    private bool editorPinned = true, editorCollapsed;

    private double editorRatio = .45;
    private void FitEditor()
    {
        // Leave the splitter, spacing and one row visible below the measured header.
        var minimum = Math.Max(110, EditingHeader.ActualHeight + 58);
        Editing.Height = editorCollapsed ? double.NaN :
            Math.Max(minimum, (Inspector.ActualHeight - 56) * editorRatio);
    }

    private void InitSetSplitter()
    {
        Inspector.SizeChanged += (_, _) => FitEditor();
        EditingHeader.SizeChanged += (_, _) => FitEditor();
        void Resize(double ratio)
        {
            editorRatio = Math.Clamp(Math.Round(ratio, 2), .24, .66);
            FitEditor();
        }
        SetSplitter.SetCursor(FloatHandle.Bottom);
        SetSplitter.ManipulationMode = Microsoft.UI.Xaml.Input.ManipulationModes.None;
        uint? pointer = null;
        double y = 0, start = 0;
        SetSplitter.PointerPressed += (_, e) =>
        {
            var point = e.GetCurrentPoint(Inspector);
            if (pointer != null || !point.Properties.IsLeftButtonPressed || !SetSplitter.CapturePointer(e.Pointer)) return;
            pointer = e.Pointer.PointerId;
            start = editorRatio;
            y = point.Position.Y;
            SetSplitter.Focus(FocusState.Pointer);
            e.Handled = true;
        };
        SetSplitter.PointerMoved += (_, e) =>
        {
            if (pointer == e.Pointer.PointerId)
                Resize(start + (y - e.GetCurrentPoint(Inspector).Position.Y) / Math.Max(1, Inspector.ActualHeight - 56));
        };
        SetSplitter.PointerReleased += (_, e) =>
        {
            if (pointer == e.Pointer.PointerId) SetSplitter.ReleasePointerCapture(e.Pointer);
        };
        SetSplitter.PointerCanceled += (_, e) =>
        {
            if (pointer != e.Pointer.PointerId) return;
            Resize(start);
            SetSplitter.ReleasePointerCapture(e.Pointer);
            pointer = null;
        };
        SetSplitter.PointerCaptureLost += (_, _) => pointer = null;
        SetSplitter.DoubleTapped += (_, e) => { Resize(.45); e.Handled = true; };
        SetSplitter.PreviewKeyDown += (_, e) =>
        {
            switch (e.Key)
            {
                case Windows.System.VirtualKey.Home: Resize(.45); break;
                case Windows.System.VirtualKey.Up: Resize(editorRatio + .04); break;
                case Windows.System.VirtualKey.Down: Resize(editorRatio - .04); break;
                default: return;
            }
            e.Handled = true;
        };
    }

    private void BindSetsTabDrop(Grid frame)
    {
        // Dropping on the tab adds to the editing folder even when a different
        // set is being viewed. A missing target must not open the new-set dialog.
        var id = editingSetId ?? browsedSetId;
        var folderId = editingSetId == null ? null : editingFolderId;
        if (id != null && workspace.State.Sets.FirstOrDefault(s => s.Id == id) is { ReadOnly: false } set &&
            (folderId == null || set.Folders.Any(f => f.Id == folderId)))
        {
            BindSetDrop(frame, set, folderId);
            return;
        }
        if (!dropDestinations.Remove(frame)) return;
        frame.AllowDrop = false;
        frame.DragOver -= OverSet;
        frame.DragLeave -= LeaveSet;
        frame.Drop -= DropOnSet;
        frame.ClearValue(OpacityProperty);
    }

    private void RenderEditor(Asset[] selected)
    {
        EditingHeader.Children.Clear();
        EditingItems.Children.Clear();
        var state = workspace.State;
        var set = state.Sets.FirstOrDefault(s => !s.ReadOnly && s.Id == editingSetId);
        Editing.Visibility = If(set != null && editorPinned);
        var folder = set?.Folders.FirstOrDefault(f => f.Id == editingFolderId);
        if (set == null || (editingFolderId != null && folder == null))
        {
            if (editingSetId != null)
            {
                SyncSetIndicator();
                Fit();
                RenderTabs();
            }
            SyncQuickActions();
            Editing.Visibility = Visibility.Collapsed;
            return;
        }
        if (!editorPinned) return;
        BindSetDrop(Editing, set, editingFolderId);
        SetSplitter.Visibility = EditingScroll.Visibility = If(!editorCollapsed);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        var unpin = InspectorIcon("\uE77A", "固定解除", () =>
        {
            editorPinned = false;
            editorCollapsed = false;
            browsedSetId = set.Id;
            OpenPanel(Panel.Sets);
        });
        ToolTipService.SetToolTip(unpin, "固定解除（セットタブで開く）");
        actions.Children.Add(unpin);
        actions.Children.Add(LiveButton("完了", EndEditing));
        actions.Children.Add(InspectorIcon(editorCollapsed ? "\uE70E" : "\uE70D",
            editorCollapsed ? "セットを展開" : "セットを折りたたむ", () =>
            {
                editorCollapsed = !editorCollapsed;
                RenderEditor(selected);
            }));
        var context = folder != null ? set.Name : set.AvatarIds.Length == 0 ? "汎用" :
            string.Join("・", set.AvatarIds.Select(id => state.Avatars.FirstOrDefault(a => a.Id == id)?.Name ?? state.AvatarLabel(id)));
        var tag = Label("編集中　" + context, 12);
        ToolTipService.SetToolTip(tag, tag.Text);
        EditingHeader.Children.Add(InspectorLine(tag, actions));
        var products = state.Items.Concat(state.Worlds).ToLookup(a => a.Id);
        var cover = LibraryPages.Cover(set, set.Ids.SelectMany(id => products[id]), 28);
        var name = folder?.Name ?? set.Name;
        var title = InspectorLine(LibraryPages.Line(cover, Label(name), false), Label($"{set.IdsIn(editingFolderId).Length}点", 13));
        ToolTipService.SetToolTip(title, name);
        EditingHeader.Children.Add(title);
        if (folder is { Pending: > 0, ParentId: not null, ParentDeleted: false } && client.Host != null &&
            state.Sets.FirstOrDefault(s => s.Id == folder.ParentId) is { } parent)
        {
            var review = LiveButton($"変更を確認　{folder.Pending} 件", () => CompareSet(set, folder));
            review.IsEnabled = !parent.ReadOnly;
            ToolTipService.SetToolTip(review, parent.ReadOnly ? "派生元が閲覧専用です" : $"「{parent.Name}」と変更を比較");
            EditingHeader.Children.Add(review);
        }
        FitEditor();
        if (editorCollapsed) return;
        if (set.Folders.Length > 0) EditingItems.Children.Add(EditTargetPicker(set));
        if (selected.Length > 0) EditingItems.Children.Add(AddToEditingSet(set, selected));
        var entries = new StackPanel { Spacing = 2 };
        DrawSetEntries(entries, set, products, ExplorerLabels.SetInitials(set.Ids.SelectMany(id => products[id])),
            editingFolderId, grouped: false);
        EditingItems.Children.Add(entries);
    }

    private void SelectEditSection(AssetSet set, string? id)
    {
        if (editingFolderId == id || editingSetId != set.Id || set.ReadOnly ||
            !workspace.State.Sets.Contains(set) || (id != null && !set.Folders.Any(f => f.Id == id))) return;
        editingFolderId = id;
        editUndo = null;
        EditingScroll.ChangeView(null, 0, null, true);
        SyncSetIndicator();
        SyncQuickActions();
        DrawPanel();
    }

    private Grid EditTargetPicker(AssetSet set)
    {
        var strip = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
        var scroll = new ScrollViewer
        {
            Content = strip, HorizontalScrollMode = ScrollMode.Enabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollMode = ScrollMode.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        AutomationProperties.SetName(scroll, "追加先の切り替え");
        var menu = new MenuFlyout();
        void Choice(string? id, string name, int pending = 0)
        {
            bool current = editingFolderId == id;
            var label = pending > 0 ? $"{name}（派生元の更新 {pending} 件）" : name;
            var button = new Button
            {
                Content = Label(pending > 0 ? $"{name}  +{pending}" : name, 13), MaxWidth = 148,
                Padding = new(9, 3, 9, 3), CornerRadius = new(15)
            };
            void SelectTarget() => SelectEditSection(set, id);
            Highlight(button, current);
            AutomationProperties.SetName(button, "追加先　" + label + (current ? "、選択中" : ""));
            ToolTipService.SetToolTip(button, label);
            if (current) button.Loaded += (_, _) =>
            {
                // Do not scroll the enclosing product list when a selection redraws the editor.
                double right = button.TransformToVisual(strip).TransformPoint(default).X + button.ActualWidth;
                if (right > scroll.ViewportWidth) scroll.ChangeView(right - scroll.ViewportWidth, null, null, true);
            };
            button.Click += (_, _) => SelectTarget();
            BindSetDrop(button, set, id);
            strip.Children.Add(button);
            ActionItem(menu, label, SelectTarget, !current);
        }
        Choice(null, "セット直下");
        foreach (var f in set.Folders) Choice(f.Id, f.Name, f.Pending);
        var all = new Button { Flyout = menu };
        LibraryPages.IconButton(all, "すべての追加先", "\uE70D");
        return InspectorLine(scroll, all);
    }

    private void BrowseSet(string? id)
    {
        browsedSetId = id;
        DrawPanel();
    }

    // The panel counts entries, including the same product in separate folders.
    private static int PanelSetCount(AssetSet set) => set.RootIds.Length + set.Folders.Sum(folder => folder.Ids.Length);

    private void ShowPanelSetSwitcher(Button anchor, AssetSet current, ILookup<string, Asset> products)
    {
        var state = workspace.State;
        if (!state.Sets.Contains(current)) return;
        var list = new ListView
        {
            MaxHeight = 300, Width = 264, SelectionMode = ListViewSelectionMode.Single,
            IsItemClickEnabled = true
        };
        AutomationProperties.SetName(list, "表示するセットを切り替え");
        var flyout = new Flyout { Content = list, Placement = FlyoutPlacementMode.BottomEdgeAlignedRight };
        foreach (var set in SetBrowseIndex.BrowseOrder(state.Sets))
        {
            var count = PanelSetCount(set) + "点";
            var cover = new Border { Width = 22, Height = 22 };
            // Decode only when a virtualized row actually enters the list.
            cover.Loaded += (_, _) => cover.Child ??= LibraryPages.Cover(set, set.Ids.SelectMany(id => products[id]), 22);
            cover.Unloaded += (_, _) => cover.Child = null;
            var row = LibraryPages.Line(cover, InspectorLine(Label(set.Name), Label(count, 12)), false);
            row.Tag = set.Id;
            AutomationProperties.SetName(row, $"{set.Name}　{count}");
            ToolTipService.SetToolTip(row, set.Name);
            list.Items.Add(row);
            if (set.Id == current.Id) list.SelectedItem = row;
        }
        list.Loaded += (_, _) =>
        {
            if (list.SelectedItem != null) list.ScrollIntoView(list.SelectedItem);
        };
        // Arrow keys only move the highlight. Commit on click or Enter.
        list.ItemClick += (_, e) =>
        {
            flyout.Hide();
            if (anchor.IsLoaded && details && panel == Panel.Sets && workspace.State == state &&
                browsedSetId == current.Id && e.ClickedItem is Grid { Tag: string id } && id != current.Id)
                BrowseSet(id);
        };
        flyout.ShowAt(anchor);
    }

    private Button InspectorIcon(string glyph, string name, Action action)
    {
        var button = new Button
        {
            Content = new FontIcon { Glyph = glyph, FontSize = 14 }, Style = (Style)Resources["Quiet"],
            MinWidth = 0, Width = 30, Padding = new(0)
        };
        AutomationProperties.SetName(button, name);
        ToolTipService.SetToolTip(button, name);
        button.Click += (_, _) => action();
        return button;
    }

    private static Grid SetItemInfo(UIElement artwork, string title, string subtitle)
    {
        var grid = new Grid { ColumnSpacing = 8 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
        grid.Children.Add(artwork);
        var info = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        info.Children.Add(Label(title));
        var meta = Label(subtitle, 12);
        meta.Opacity = .75;
        info.Children.Add(meta);
        Grid.SetColumn(info, 1);
        grid.Children.Add(info);
        return grid;
    }

    private void OpenSetEntryFiles(AssetSet set, string? folderId, string id)
    {
        if (busy || set.ReadOnly || !workspace.State.Sets.Contains(set) || !set.IdsIn(folderId).Contains(id)) return;
        Navigate(new(Screen.Set, set.Id), () =>
        {
            // A product can occur at the root and in several folders. Restore
            // the actual editor, not the first row matching the product ID.
            workspace.ResetFilters();
            selectedSetSection = (set.Id, folderId);
            // Navigating within the same detail page skips SetSource. Replace
            // the old preview and selection without changing the Back entry.
            panelProduct = null;
            panelFile = null;
            checkedSetFiles = new();
            workspace.ClearSelection();
            workspace.Select(id);
            if (panel == Panel.Files && client.Host != null && workspace.IsSelected(id)) FileSession.FollowProducts();
            expandedSetFiles.Add((set.Id, folderId, id));
            if (folderId != null) libraryView.CollapsedSetFolders.Remove((set.Id, folderId, false));
            if (!libraryView.SetPositions.TryGetValue(set.Id, out var position))
                libraryView.SetPositions[set.Id] = position = new LibraryPages.Position();
            position.FocusKey = $"{folderId ?? ""}/{id}/";
        });
    }

    // An ID missing from the asset/world snapshot can still refer to a body or
    // an excluded product. Only the live host can resolve that distinction.
    private void AddMissingEntryActions(MenuFlyout menu, AssetSet set, string? folderId, string id)
    {
        if (client.Host != null) ActionItem(menu, "アプリ内で商品を開く", () => OpenProduct(id));
        ActionItem(menu, "商品ID をコピー", () => CopyLibraryText("商品ID", id));
        if (set.ReadOnly) return;
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "セットから外す", async () => await RemoveSetEntries(set, [id], folderId));
    }

    private void DrawSetEntries(StackPanel host, AssetSet set, ILookup<string, Asset> products,
        Dictionary<string, string> initials, string? folderId = null,
        bool sectionHandlesDrop = false, bool grouped = true)
    {
        if (!set.ReadOnly && !sectionHandlesDrop) BindSetDrop(host, set, folderId);
        var ids = set.IdsIn(folderId);
        if (ids.Length == 0)
        {
            host.Children.Add(InspectorNote(set.ReadOnly ? "まだ商品がありません。" :
                "まだ商品がありません。「商品を追加」から追加できます。"));
            return;
        }
        if (!grouped) AppendBatch(host, ids, id => Entry(id, null));
        else AppendBatch(host, SetBrowseIndex.GroupEntries(workspace.State, products, ids), entry =>
        {
            var row = Entry(entry.Id, entry);
            if (entry.HeadingCount == 0) return row;
            var heading = InspectorLine(InspectorHeading(entry.Genre, 13), InspectorNote($"{entry.HeadingCount:N0}点"));
            heading.Margin = new(4, 8, 4, 2);
            return new StackPanel { Spacing = 2, Children = { heading, row } };
        });
        FrameworkElement Entry(string id, SetBrowseIndex.GenreEntry? position)
        {
            var menu = new MenuFlyout();
            void FileMenu()
            {
                if (!set.ReadOnly) ActionItem(menu, "詳細ページでファイル指定", () => OpenSetEntryFiles(set, folderId, id));
            }
            var recorded = set.FilesFor(folderId, id);
            if (products[id].FirstOrDefault() is not { } item)
            {
                FileMenu();
                AddMissingEntryActions(menu, set, folderId, id);
                var more = new Button { Flyout = menu };
                LibraryPages.IconButton(more, "商品 " + id + " の操作", "\uE712");
                var buttons = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2 };
                if (!set.ReadOnly)
                {
                    var forget = InspectorIcon("\uE738", "商品 " + id + " を外す", async () => await RemoveSetEntries(set, [id], folderId));
                    ToolTipService.SetToolTip(forget, "セットから外す");
                    buttons.Children.Add(forget);
                }
                buttons.Children.Add(more);
                var note = InspectorNote($"商品 #{id}\n一覧に見つかりません" +
                    (recorded.Length == 0 ? "" : $"・ファイル{recorded.Length}件"));
                var missing = InspectorLine(note, buttons);
                missing.ContextFlyout = menu;
                return missing;
            }
            var subtitle = grouped ? (item.Shop.Length > 0 ? item.Shop : "ショップ未設定") : SetBrowseIndex.GenreLabel(item);
            if (recorded.Length > 0) subtitle += $"・ファイル{recorded.Length}件";
            var info = SetItemInfo(AssetRow.Artwork(item, 32, initials.GetValueOrDefault(id)), item.Title, subtitle);
            var row = InspectorRow(info, item.Title + "をプレビュー");
            if (recorded.Length > 0) ToolTipService.SetToolTip(row, string.Join("\n", recorded.Prepend(item.Title)));
            BindProductDrag(row, item);
            BindSetPreview(row, item, set, folderId);
            row.Click += (_, _) => ShowSetProduct(set, folderId, item);
            ActionItem(menu, "プレビューで見る", () => ShowSetProduct(set, folderId, item));
            var setFiles = LibrarySearch.SetFiles.Capture(set, folderId, item);
            AddSetFileActions(menu, item, setFiles, set.ReadOnly);
            ActionItem(menu, "ファイルタブで見る", () => ShowSetProduct(set, folderId, item, Panel.Files));
            ActionItem(menu, "商品ページを開く", () => OpenProduct(item.Id));
            ActionItem(menu, "BOOTH で開く", () => OpenBoothProduct(item), BoothProductUrl(item) != null);
            FileMenu();
            ActionItem(menu, "商品名をコピー", () => CopyLibraryText("商品名", item.Title));
            row.ContextFlyout = menu;
            var options = new Button { Flyout = menu };
            LibraryPages.IconButton(options, item.Title + " のセット内操作", "\uE712");
            if (set.ReadOnly)
            {
                var unity = ReadOnlySetUnity(menu, set, folderId, item, setFiles, compact: true);
                return InspectorLine(row, unity == null ? options : LibraryPages.Strip(unity, options));
            }
            ProductOrderMenu(menu, set, folderId, id, position);
            ActionItem(menu, "セットから外す", async () => await RemoveProducts(set, [item], folderId));
            var remove = InspectorIcon("\uE738", item.Title + "を外す", async () => await RemoveProducts(set, [item], folderId));
            ToolTipService.SetToolTip(remove, "セットから外す");
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
            if (CanOfferFileShortcut(item)) actions.Children.Add(FileShortcut(item, compact: true, setFiles: setFiles));
            actions.Children.Add(remove);
            actions.Children.Add(options);
            return InspectorLine(row, actions);
        }
    }

    private Button AddToEditingSet(AssetSet set, Asset[] selected)
    {
        var folderId = editingFolderId;
        var ids = selected.Select(item => item.Id).Except(set.IdsIn(folderId)).ToArray();
        var add = LiveButton(ids.Length > 0 ? $"選択した {ids.Length} 件を追加" :
            selected.Length > 0 ? "追加済み" : "商品を選択", async () => await AddProductsToSet(set, folderId, selected));
        add.HorizontalAlignment = HorizontalAlignment.Stretch;
        add.IsEnabled = ids.Length > 0;
        return add;
    }

    private void DrawSets(Asset[] selected)
    {
        var state = workspace.State;
        var sets = state.Sets;
        var current = sets.FirstOrDefault(s => s.Id == browsedSetId);
        var editing = sets.FirstOrDefault(s => s.Id == editingSetId && !s.ReadOnly);
        if (editing != null && !editorPinned)
        {
            var link = InspectorRow(Label("編集中　" + editing.Name), editing.Name);
            link.Click += (_, _) => BrowseSet(editing.Id);
            var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            actions.Children.Add(LiveButton("下に固定", PinEditor));
            actions.Children.Add(LiveButton("完了", EndEditing));
            Detail.Children.Add(InspectorLine(link, actions));
            if (editing.Folders.Length > 0) Detail.Children.Add(EditTargetPicker(editing));
            if (selected.Length > 0) Detail.Children.Add(AddToEditingSet(editing, selected));
        }
        if (sets.Length == 0)
        {
            browsedSetId = null;
            Detail.Children.Add(InspectorNote("まだセットがありません。"));
            Detail.Children.Add(LiveButton("新規セット", () => CreateSetFromPage(null)));
            return;
        }

        var products = state.Items.Concat(state.Worlds).ToLookup(a => a.Id);
        var avatars = state.Avatars.ToDictionary(a => a.Id, a => a.Name);
        string Targets(AssetSet set) => set.AvatarIds.Length == 0 ? "汎用" :
            string.Join("・", set.AvatarIds.Select(id => avatars.GetValueOrDefault(id, id)));
        Grid Overview(AssetSet set, int size, bool inList = false)
        {
            var cover = LibraryPages.Cover(set, set.Ids.SelectMany(id => products[id]), size);
            string meta = (set.Pending > 0 ? $"更新 {set.Pending} 件・" : "")
                + $"{Targets(set)}・{PanelSetCount(set)}点"
                + (inList && set.Folders.Length > 0 ? $"・フォルダ{set.Folders.Length}" : "")
                + (set.ReadOnly ? "・閲覧のみ" : "");
            return SetItemInfo(cover, (set.Id == editingSetId ? "編集中　" : "") + set.Name, meta);
        }

        if (current != null)
        {
            var nav = new CommandStrip();
            nav.Children.Add(LiveButton("←  一覧", () => BrowseSet(null)));
            if (sets.Length > 1)
            {
                var switcher = new Button { Content = "セットを切り替え  ▾", HorizontalAlignment = HorizontalAlignment.Right };
                switcher.Click += (_, _) => ShowPanelSetSwitcher(switcher, current, products);
                nav.Children.Add(switcher);
            }
            Detail.Children.Add(nav);
            var more = new Button();
            LibraryPages.IconButton(more, current.Name + " の操作", "\uE712");
            more.Click += (_, _) => ShowSetMenu(more, current, stayOnPage: true);
            Detail.Children.Add(InspectorLine(Overview(current, 46), more));
            if (current.Tools.Length > 0) Detail.Children.Add(RecordedTools(current.Tools));
            var heading = InspectorHeading(current.Folders.Length > 0 ? "セット直下の商品" : "入っている商品");
            heading.VerticalAlignment = VerticalAlignment.Center;
            if (current.ReadOnly) Detail.Children.Add(heading);
            else Detail.Children.Add(InspectorLine(heading, LiveButton("商品を追加", () => BeginEditing(current, stayOnPage: true))));
            var entries = new StackPanel { Spacing = 2 };
            var initials = ExplorerLabels.SetInitials(current.Ids.SelectMany(id => products[id]));
            DrawSetEntries(entries, current, products, initials);
            Detail.Children.Add(entries);
            foreach (var folder in current.Folders)
            {
                var section = new StackPanel { Spacing = 2 };
                DrawSetEntries(section, current, products, initials, folder.Id, sectionHandlesDrop: true);
                Detail.Children.Add(FolderSection(current, folder, true, section));
            }
            Detail.Children.Add(LiveButton("セットを開く", () => OpenSet(current.Id)));
            return;
        }
        browsedSetId = null;
        var search = new TextBox { PlaceholderText = "セット名・アバター・商品名で検索", Text = panelSetQuery };
        AutomationProperties.SetName(search, "セットを検索");
        var list = new StackPanel { Spacing = 2 };
        AutomationProperties.SetName(list, "セット一覧");
        var index = new SetBrowseIndex(state, products);
        void Filter()
        {
            list.Children.Clear();
            var matches = index.Filter(panelSetQuery);
            if (matches.Length == 0) list.Children.Add(InspectorNote("条件に合うセットはありません。"));
            AppendBatch(list, matches, set =>
            {
                var row = InspectorRow(Overview(set, 36, inList: true), set.Name);
                if (!set.ReadOnly) BindSetDrop(row, set);
                row.Click += (_, _) => BrowseSet(set.Id);
                row.RightTapped += (_, e) => { e.Handled = true; ShowSetMenu(row, set, stayOnPage: true); };
                var more = InspectorIcon("\uE712", set.Name + " の操作", () => ShowSetMenu(row, set, stayOnPage: true));
                return InspectorLine(row, more);
            });
        }
        search.WatchSetFilter(text => { panelSetQuery = text; Filter(); });
        Detail.Children.Add(search);
        Detail.Children.Add(list);
        Filter();
        if (selected.Length > 0 && editing == null)
            Detail.Children.Add(LiveButton($"選択した {selected.Length} 件をセットに追加", async () => await AddItems(selected)));
    }
}
