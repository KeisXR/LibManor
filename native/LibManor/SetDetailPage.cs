using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // Keep targets selected when the query changes. Stored IDs, including the
    // order picked by the user, are independent of the current search results.
    private static (StackPanel View, Func<string[]> Selected) SetTargetPicker(LibraryState state, string[] initial)
    {
        var selected = initial.Distinct().ToList();
        var labels = state.Avatars.ToDictionary(a => a.Id, a => a.Name);
        var query = new TextBox { PlaceholderText = "アバターを検索" };
        var summary = Paragraph("");
        var clear = new Button { Content = "汎用に戻す" };
        var choices = new ListView { SelectionMode = ListViewSelectionMode.Multiple, MaxHeight = 196 };
        AutomationProperties.SetName(query, "アバターを検索");
        AutomationProperties.SetName(choices, "対象アバター");
        var view = new StackPanel { Spacing = 6 };
        view.Children.Add(LibraryPages.Line(new ScrollViewer { Content = summary, MaxHeight = 62 }, clear));
        view.Children.Add(query);
        view.Children.Add(choices);
        var empty = Paragraph("該当するアバターがありません。", 13);
        view.Children.Add(empty);
        bool drawing = false;
        void Describe()
        {
            summary.Text = "対象アバター　" + (selected.Count == 0 ? "汎用" :
                string.Join("・", selected.Select(id => labels.GetValueOrDefault(id, id))));
            clear.Visibility = If(selected.Count != 0);
        }
        void Filter()
        {
            var terms = Workspace.Fold(query.Text).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            drawing = true;
            try
            {
                choices.Items.Clear();
                foreach (var a in state.Avatars.Where(a =>
                    terms.All(Workspace.Fold(string.Join(" ", [a.Name, .. a.Aliases])).Contains)))
                {
                    var item = new ListViewItem { Tag = a.Id, Content = a.Name };
                    choices.Items.Add(item);
                    if (selected.Contains(a.Id)) choices.SelectedItems.Add(item);
                }
                empty.Visibility = If(choices.Items.Count == 0);
                Describe();
            }
            finally { drawing = false; }
        }
        clear.Click += (_, _) => { selected.Clear(); Filter(); };
        choices.SelectionChanged += (_, change) =>
        {
            if (drawing) return;
            foreach (var item in change.RemovedItems.OfType<ListViewItem>()) selected.Remove((string)item.Tag);
            foreach (var item in change.AddedItems.OfType<ListViewItem>())
                if (!selected.Contains((string)item.Tag)) selected.Add((string)item.Tag);
            Describe();
        };
        query.TextChanged += (_, _) => Filter();
        Filter();
        return (view, () => selected.ToArray());
    }

    private void CreateSetFromPage(string? targetId) => EditSet(null, targetId);

    private async void EditSet(AssetSet? existing, string? targetId = null)
    {
        if (busy || existing?.ReadOnly == true) return;
        var name = new TextBox { Header = "セット名", Text = existing?.Name ?? "", PlaceholderText = "無題のセット", MaxLength = 120 };
        var targets = SetTargetPicker(workspace.State, existing?.AvatarIds ?? (targetId == null ? [] : [targetId]));
        var form = new StackPanel { Spacing = 10, MinWidth = 326 };
        form.Children.Add(name);
        form.Children.Add(targets.View);
        var dialog = existing == null ? Prompt("新規セット", form, "作成して商品を追加") : Prompt("セットを編集", form, "保存");
        if (existing == null) dialog.SecondaryButtonText = "作成して詳細を開く";
        name.Loaded += (_, _) => { name.Focus(FocusState.Programmatic); name.SelectAll(); };
        var response = await dialog.ShowAsync();
        if (response == ContentDialogResult.None || busy) return;
        string title = string.IsNullOrWhiteSpace(name.Text) ? "無題のセット" : name.Text.Trim();
        var ids = targets.Selected();
        if (existing != null)
        {
            bool changed = !ids.SequenceEqual(existing.AvatarIds);
            if (title != existing.Name || changed)
                await Change(() => client.RenameAsync(existing.Id, title, changed ? ids : null));
            return;
        }
        var updated = await Change(() => client.CreateEmptyAsync(title, avatarIds: ids));
        if (updated?.Sets.FirstOrDefault(s => s.Id == updated.ChangedId) is not { } created) return;
        if (response == ContentDialogResult.Secondary) OpenSet(created.Id);
        else BeginEditing(created);
    }

    private (string SetId, string? FolderId)? selectedSetSection;
    private Dictionary<string, LibrarySearch.SetFiles> checkedSetFiles = new();
    private string? SelectedSetFolder => route.Kind == Screen.Set && selectedSetSection is { } section &&
        section.SetId == route.Key ? section.FolderId ?? "" : null;

    private void RestoreSetSection(string? folder)
    {
        selectedSetSection = route.Kind == Screen.Set && folder != null
            ? (route.Key, folder == "" ? null : folder) : null;
    }

    // A title on the detail page follows the active tab. A pinned editor row
    // always previews. Neither uses the external BOOTH action for navigation.
    private void ShowSetProduct(AssetSet set, string? folderId, Asset item, Panel tab = Panel.Preview)
    {
        var files = LibrarySearch.SetFiles.Capture(set, folderId, item);
        // Keep the row even before its first file is chosen, or after clearing
        // the last one. A pinned row is independent of the page behind it.
        panelFile = null;
        panelProduct = new(route, item.Id, false) { SetLocation = (set.Id, folderId), SetFiles = files };
        if (tab == Panel.Files && client.Host != null) FileSession.FollowProducts();
        OpenPanel(tab);
    }

    private void AddSetFileActions(MenuFlyout menu, Asset item, LibrarySearch.SetFiles? setFiles, bool readOnly)
    {
        if (client.Host == null) return;
        if (!readOnly && setFiles != null) AddSetSavedPicker(menu, item, setFiles);
        if (!readOnly && ExplorerEntry.SavedUnity(item, UnityMenuName, recorded: setFiles?.Names))
            ActionItem(menu, "Unityで開く", () => RunFileShortcut(item, null, true, setFiles: setFiles));
        if (setFiles != null)
            ActionItem(menu, "指定した配布ファイル・Unity", () => RunFileShortcut(item, null, false, setFiles: setFiles));
        ActionItem(menu, setFiles == null ? "配布ファイル・Unity" : "商品の全ファイルを見る",
            () => LiveWork("配布ファイル", () => FileActions(item.Id, item.Title)));
    }

    private void AddSetSavedPicker(MenuFlyout menu, Asset item, LibrarySearch.SetFiles selection)
    {
        if (SetSavedPicker(item, selection) is not { } picker) return;
        ActionItem(menu, picker.Label, picker.Open);
        UnityMenuHelp(menu.Items[^1], "この行に指定した手元のファイルを、版名・ファイル名・保存先・パッケージ名で検索できます。");
    }

    private (string Label, Action Open)? SetSavedPicker(Asset item, LibrarySearch.SetFiles selection)
    {
        var state = workspace.State;
        var owner = client.Host;
        if (selection.Resolve(state.Sets, item) == null) return null;
        var names = selection.Names.Where(name => ExplorerEntry.SavedUnity(item, UnityMenuName, name)).ToArray();
        var offered = ExplorerEntry.SavedMenuFiles(item, names);
        if (offered.Length < 2) return null;
        return ($"指定分を検索してUnityで開く（保存済み {offered.Length:N0} 件）…", () =>
        {
            if (!IsLoaded || busy || owner == null || client.Host != owner) return;
            if (!ReferenceEquals(state, workspace.State) || selection.Resolve(state.Sets, item) == null)
            {
                LiveMessage("セットの使用ファイルが変わりました。もう一度確認してください。", InfoBarSeverity.Warning);
                return;
            }
            // Verify every recorded name against the fresh listing, including
            // unavailable files. Only the offered local editions are pickable.
            pendingPreview = null;
            LiveWork("配布ファイルを選択", () => OpenProductFiles(item.Id, item.Title, recorded: selection.Names,
                scope: ExplorerShortcut.ForSavedMatches(item, UnityMenuName, offered), setFiles: selection), compact: true);
        });
    }

    private Button? ReadOnlySetUnity(MenuFlyout menu, AssetSet set, string? folderId, Asset item,
        LibrarySearch.SetFiles? selection, bool compact = false)
    {
        if (client.Host is not { } owner || selection == null ||
            ReadOnlySetFile.Resolve(set, folderId, item, selection) is not { } file || !UnityMenuName(file.Name)) return null;
        var state = workspace.State;
        void Open()
        {
            if (busy) return;
            if (owner != client.Host || state != workspace.State || !state.Sets.Contains(set) ||
                ReadOnlySetFile.Resolve(set, folderId, item, selection) != file)
            {
                LiveMessage("セットの使用ファイルが変わりました。もう一度確認してください。", InfoBarSeverity.Warning);
                return;
            }
            RunFileShortcut(item, file.Name, true, source: FileMenuSource.Local, directMatch: file, setFiles: selection);
        }
        var label = item.Title + "　" + InspectionDisplay.Label(file.Name) + " をUnityで開く";
        var button = FileLink(compact ? "Unity" : "Unityで開く", Open);
        button.Style = (Style)Resources["FileShortcutStyle"];
        AutomationProperties.SetName(button, label);
        ToolTipService.SetToolTip(button, label);
        ActionItem(menu, "Unityで開く", Open);
        return button;
    }

    private void BindSetPreview(Button row, Asset item, AssetSet set, string? folderId, Button? openProduct = null)
    {
        BindPreviewSelection(row, () =>
        {
            // Avoid resolving the full selection once per visible row.
            bool candidate = panelProduct is { } direct && direct.Source == route
                ? direct.Id == item.Id : workspace.IsSelected(item.Id);
            if (!candidate) return false;
            if (panelProduct?.SetLocation is { } location && location != (set.Id, folderId)) return false;
            if (PanelSetFiles(item) is { } selection)
                return selection.SetId == set.Id && selection.FolderId == folderId &&
                    selection.Resolve(workspace.State.Sets, item) != null;
            if (panelProduct == null && route.Kind == Screen.Set && selectedSetSection is { } section &&
                (section.SetId != set.Id || section.FolderId != folderId)) return false;
            return PanelSelection() is [var single] && single.Id == item.Id;
        });
        if (openProduct == null) return;
        bool? active = null;
        void Update()
        {
            bool previewing = ProductPreviewActive;
            if (active == previewing) return;
            active = previewing;
            openProduct.Visibility = If(previewing);
            string hint = previewing ? "右パネルでプレビュー" : "商品ページを開く";
            ToolTipService.SetToolTip(row, hint);
            AutomationProperties.SetHelpText(row, hint);
        }
        row.Loaded += (_, _) => { ProductPreviewChanged += Update; Update(); };
        row.Unloaded += (_, _) => ProductPreviewChanged -= Update;
    }

    private static void AddSetEditorToggle(MenuFlyout menu, (ToggleButton Toggle, Border View, Action ToggleOpen) editor)
    {
        var files = new ToggleMenuFlyoutItem { Text = "使用ファイルを指定" };
        menu.Opening += (_, _) => files.IsChecked = editor.Toggle.IsChecked == true;
        files.Click += (_, _) => editor.ToggleOpen();
        menu.Items.Add(files);
    }

    private FrameworkElement MissingSetEntry(AssetSet set, string? folderId, string id,
        LibraryPages.Position pos, string[] recorded)
    {
        var note = InspectorNote($"一覧に見つからない商品　BOOTH ID: {id}\nセットからは自動で削除されません。" +
            (recorded.Length > 0 ? "\n" + string.Join(" ・ ", recorded) : ""));
        var menu = new MenuFlyout();
        var copyId = FileLink("商品ID をコピー", () => CopyLibraryText("商品ID", id));
        AutomationProperties.SetName(copyId, "商品ID " + id + " をコピー");
        var buttons = new CommandStrip { Spacing = 6 };
        buttons.Children.Add(copyId);
        Border? fileEditor = null;
        if (!set.ReadOnly)
        {
            var editor = SetFileEditor(set, folderId, id, null, pos, recorded);
            fileEditor = editor.View;
            buttons.Children.Add(editor.Toggle);
            AddSetEditorToggle(menu, editor);
            var forget = LiveButton("外す", async () => await RemoveSetEntries(set, [id], folderId));
            AutomationProperties.SetName(forget, "商品 " + id + " を外す");
            buttons.Children.Add(forget);
        }
        AddMissingEntryActions(menu, set, folderId, id);
        var more = new Button { Flyout = menu };
        LibraryPages.IconButton(more, "商品 " + id + " の操作", "\uE712");
        buttons.Children.Add(more);
        var row = LibraryPages.Band(note, buttons, 660);
        row.ContextFlyout = menu;
        if (fileEditor == null) return row;
        fileEditor.ContextFlyout = menu;
        return new StackPanel { Spacing = 8, Children = { row, fileEditor } };
    }

    // Switching the edit target in the inspector leaves the detail page open.
    // Keep its actions in sync without rebuilding the rows or losing focus.
    private event Action? SetEditingChanged;

    private void TrackSetEditing(FrameworkElement owner, Action update)
    {
        owner.Loaded += (_, _) => { SetEditingChanged += update; update(); };
        owner.Unloaded += (_, _) => SetEditingChanged -= update;
        update();
    }

    private FrameworkElement SetDetailPage(AssetSet set)
    {
        var state = workspace.State;
        expandedSetFiles.RemoveWhere(k => k.Set != set.Id || !set.IdsIn(k.Folder).Contains(k.Product));
        foreach (var key in setFileFilters.Keys.Where(k => !expandedSetFiles.Contains(k)).ToArray())
            setFileFilters.Remove(key);
        if (!libraryView.SetPositions.TryGetValue(set.Id, out var pos))
            libraryView.SetPositions[set.Id] = pos = new LibraryPages.Position();
        var body = new StackPanel { Spacing = 16 };
        var page = LibraryPages.Page(body, pos);
        var back = LiveButton("←  マイセット一覧", () => Navigate(new(Screen.Sets)));
        AutomationProperties.SetName(back, "マイセット一覧");
        body.Children.Add(back);
        var products = workspace.Source.ToDictionary(a => a.Id);
        var members = set.Ids.Where(products.ContainsKey).Select(id => products[id]).ToArray();
        var initials = ExplorerLabels.SetInitials(members);
        var cover = LibraryPages.Cover(set, members, 128);
        cover.VerticalAlignment = VerticalAlignment.Top;
        var copy = new StackPanel { Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
        var meta = new CommandStrip();
        if (set.AvatarIds.Length == 0) meta.Children.Add(Paragraph("汎用", 13));
        foreach (var id in set.AvatarIds)
        {
            var avatar = state.Avatars.FirstOrDefault(a => a.Id == id);
            if (avatar == null) meta.Children.Add(Paragraph(id, 13));
            else meta.Children.Add(LiveButton(avatar.Name, () => OpenAvatar(avatar)));
        }
        meta.Children.Add(Paragraph($"{(set.Tools.Length > 0 ? "商品" : "合計")} {set.Ids.Length}点", 13));
        if (set.Folders.Length > 0) meta.Children.Add(Paragraph($"・ フォルダ {set.Folders.Length}", 13));
        if (set.Tools.Length > 0) meta.Children.Add(Paragraph($"使用ツール {set.Tools.Length}件", 13));
        copy.Children.Add(meta);
        copy.Children.Add(Paragraph(set.Name, 26));
        var actions = new CommandStrip();
        var rootBadge = CardBadge("編集中");
        rootBadge.Visibility = Visibility.Collapsed;
        if (!set.ReadOnly)
        {
            var finish = LibraryPages.AccentButton("編集を完了", EndEditing);
            var resume = LiveButton("続けて選ぶ", () => BeginEditing(set));
            var add = LibraryPages.AccentButton("＋ 商品を追加", () => BeginEditing(set));
            actions.Children.Add(finish);
            actions.Children.Add(resume);
            actions.Children.Add(add);
            TrackSetEditing(actions, () =>
            {
                bool root = editingSetId == set.Id && editingFolderId == null;
                bool folder = editingSetId == set.Id && editingFolderId != null;
                rootBadge.Visibility = finish.Visibility = resume.Visibility = If(root);
                add.Visibility = If(!root);
                string label = folder ? "直下に商品を追加" : "商品を追加";
                add.Content = "＋ " + label;
                AutomationProperties.SetName(add, label);
                ToolTipService.SetToolTip(add, folder ? "追加先をセット直下に戻して商品を追加" : null);
            });
        }
        if (client.Host != null)
        {
            var send = LiveButton("Unity に渡す", () => OpenSetUnity(set));
            send.IsEnabled = set.Ids.Length != 0;
            ToolTipService.SetToolTip(send, send.IsEnabled ? "セットのパッケージを選んで、検査後に順番に渡します" : "商品を追加すると Unity に渡せます");
            actions.Children.Add(send);
        }
        if (!set.ReadOnly && client.Host != null)
            actions.Children.Add(LiveButton("派生フォルダを追加", () => PickSetParent(set)));
        if (!set.ReadOnly) actions.Children.Add(LiveButton("フォルダを追加", () => EditSetFolder(set)));
        var more = new Button();
        LibraryPages.IconButton(more, set.Name + "の操作", "\uE712");
        more.Click += (_, _) => ShowSetMenu(more, set);
        // Leave room for the added folder command next to the open editor.
        // On smaller windows, keep the last two actions together when wrapping.
        foreach (var action in actions.Children.OfType<Button>()) action.Padding = new(7, 4, 7, 4);
        if (set.ReadOnly) actions.Children.Add(more);
        else
        {
            var pin = LiveButton(set.Pinned ? "ピン留め中" : "ピン留め", async () =>
                await Change(() => client.PinAsync(set.Id)));
            pin.Padding = new(7, 4, 7, 4);
            actions.Children.Add(LibraryPages.Strip(pin, more));
        }
        copy.Children.Add(actions);
        var hero = LibraryPages.Line(cover, copy, false);
        hero.ColumnSpacing = 18;
        hero.SizeChanged += (_, e) => cover.Visibility = If(e.NewSize.Width >= 420);
        body.Children.Add(hero);
        if (set.ReadOnly) body.Children.Add(Paragraph("未対応の構造があるセットとその派生元は閲覧のみです。編集は 2.x で行ってください。", 13));
        if (set.Tools.Length > 0) body.Children.Add(RecordedTools(set.Tools));

        var heading = Paragraph($"セット直下の商品　{set.RootIds.Length}点", 18);
        var toggle = new Button();
        LibraryPages.IconButton(toggle, "セット内を検索・絞り込み", "\uE721");
        body.Children.Add(LibraryPages.Line(new CommandStrip { Spacing = 8, Children = { heading, rootBadge } }, toggle));
        var query = new TextBox { PlaceholderText = "この一覧を検索", Text = workspace.Query };
        var scope = new ComboBox
        {
            ItemsSource = new[] { "すべて", "最近見た", "未取得", "保存済み", "更新あり", "手動分類" },
            SelectedIndex = (int)workspace.Scope
        };
        AutomationProperties.SetName(query, "セット内を検索");
        AutomationProperties.SetName(scope, "絞り込み");
        var genres = members.Select(a => a.Genre).Where(g => g.Length > 0).Distinct().ToArray();
        var genre = new ComboBox
        {
            ItemsSource = genres.Prepend("すべてのジャンル").ToArray(), MaxWidth = 196,
            SelectedIndex = Array.IndexOf(genres, workspace.Genre) + 1
        };
        AutomationProperties.SetName(genre, "ジャンル");
        var filter = LibraryPages.Band(query, LibraryPages.Strip(genre, scope), 490);
        filter.Visibility = If(query.Text != "" || workspace.Scope != AssetScope.All || workspace.Genre != "");
        body.Children.Add(filter);
        var batch = new CommandStrip();
        var count = Paragraph("", 13);
        var checks = new List<(string Id, string? FolderId, CheckBox Control)>();
        if (!LibrarySearch.SetFiles.TrySection(set, workspace.SelectedIds, SelectedSetFolder, out var selectedFolder))
            workspace.ClearSelection();
        var remove = LiveButton("セットから外す", async () => await RemoveProducts(set, workspace.Selected, selectedFolder));
        batch.Children.Add(count);
        batch.Children.Add(LiveButton("解除", () => { workspace.ClearSelection(); Selection(true); }));
        batch.Children.Add(LiveButton("セットに追加", async () => await AddItems(workspace.Selected)));
        batch.Children.Add(LiveButton("分類", async () => await Classify(workspace.Selected)));
        if (!set.ReadOnly) batch.Children.Add(remove);
        body.Children.Add(batch);
        var sections = new StackPanel { Spacing = 16 };
        body.Children.Add(sections);
        var jump = libraryView.SetProduct;
        var jumpFolder = libraryView.SetProductFolder;
        libraryView.SetProduct = libraryView.SetProductFolder = null;
        void Selection(bool updatePanel = false)
        {
            selectedSetSection = (set.Id, selectedFolder);
            // Typing a filter or checking a second product is not consent to
            // drop a stale restriction on a row that remains checked.
            checkedSetFiles = LibrarySearch.SetFiles.Checked(set, selectedFolder, workspace.Selected, checkedSetFiles);
            foreach (var (id, folderId, check) in checks) check.IsChecked = selectedFolder == folderId && workspace.IsSelected(id);
            remove.Content = selectedFolder == null ? "セットから外す" : "フォルダから外す";
            remove.IsEnabled = workspace.SelectedIds.All(set.IdsIn(selectedFolder).Contains);
            var n = workspace.SelectedIds.Length;
            batch.Visibility = If(n > 0);
            count.Text = $"{n} 件選択中";
            if (updatePanel)
            {
                panelProduct = null;
                panelFile = null;
                if (panel == Panel.Files && client.Host != null && n > 0) FileSession.FollowProducts();
                DrawPanel();
            }
            SchedulePreferences();
        }
        void Display(bool updatePanel = false)
        {
            sections.Children.Clear();
            checks.Clear();
            var visible = workspace.Visible.Select(a => a.Id).ToHashSet();
            DrawSection(null, visible, updatePanel);
            foreach (var folder in set.Folders) DrawSection(folder, visible, updatePanel);
            Selection(updatePanel);
        }
        void DrawSection(AssetSetFolder? folder, HashSet<string> visible, bool expandMatches)
        {
            string? folderId = folder?.Id;
            var rows = new StackPanel { Spacing = 8 };
            var sectionIds = set.IdsIn(folderId);
            var ids = sectionIds.Where(id => visible.Contains(id) || (!products.ContainsKey(id) &&
                workspace.Query.Length == 0 && workspace.Scope == AssetScope.All && workspace.Genre == "")).ToArray();
            bool jumpingHere = jump != null && (jumpFolder == null || jumpFolder == folderId) && ids.Contains(jump);
            if (folder == null)
            {
                if (!set.ReadOnly) BindSetDrop(rows, set, folderId);
                sections.Children.Add(rows);
            }
            else
            {
                if (jumpingHere || (ids.Length > 0 && expandMatches))
                    libraryView.CollapsedSetFolders.Remove((set.Id, folder.Id, false));
                sections.Children.Add(FolderSection(set, folder, false, rows, () =>
                {
                    if (selectedFolder != folderId) return;
                    selectedFolder = null;
                    workspace.ClearSelection();
                    Selection(true);
                }));
            }
            string? anchor = workspace.SelectedIds.LastOrDefault();
            void Select(string id, bool toggle)
            {
                if (selectedFolder != folderId)
                {
                    selectedFolder = folderId;
                    workspace.ClearSelection();
                    anchor = null;
                }
                // The TS detail shows the set order. Workspace.Visible is sorted for the asset browser.
                int start = Down(VirtualKey.Shift) ? Array.IndexOf(ids, anchor) : -1;
                if (start >= 0)
                {
                    int end = Array.IndexOf(ids, id);
                    var range = ids[Math.Min(start, end)..(Math.Max(start, end) + 1)];
                    workspace.RestoreSelection(toggle ? workspace.SelectedIds.Concat(range) : range);
                }
                else
                {
                    workspace.Select(id, toggle);
                    anchor = id;
                }
            }
            if (ids.Length == 0)
                rows.Children.Add(Paragraph(sectionIds.Length == 0 ?
                    (set.ReadOnly ? "まだ商品がありません。" : "まだ商品がありません。「商品を追加」から選ぶか、ここへドロップできます。") :
                    "条件に合う商品がありません。"));
            var moreRows = new Button();
            int shown = 0;
            void Append()
            {
                if (shown > 0) rows.Children.Remove(moreRows);
                var end = Math.Min(ids.Length, shown + 40);
                if (jumpingHere) end = Math.Max(end, Array.IndexOf(ids, jump) + 1);
                if (shown == 0 && expandedSetFiles.Count > 0)
                    end = Math.Max(end, Array.FindLastIndex(ids, id => expandedSetFiles.Contains((set.Id, folderId, id))) + 1);
                while (shown < end)
                {
                    var id = ids[shown++];
                    var recorded = set.FilesFor(folderId, id);
                    if (!products.TryGetValue(id, out var item))
                    {
                        rows.Children.Add(MissingSetEntry(set, folderId, id, pos, recorded));
                        continue;
                    }
                    var check = new CheckBox { IsChecked = selectedFolder == folderId && workspace.IsSelected(id), MinWidth = 28, VerticalAlignment = VerticalAlignment.Center };
                    AutomationProperties.SetName(check, item.Title + "を選択");
                    check.Click += (_, _) => { Select(id, true); Selection(true); };
                    checks.Add((id, folderId, check));
                    var info = SetEntryInfo(item, recorded);
                    var art = AssetRow.Artwork(item, 44, initials.GetValueOrDefault(id));
                    var preview = InspectorRow(LibraryPages.Line(art, info, false), item.Title);
                    BindProductDrag(preview, item);
                    preview.Click += (_, _) =>
                    {
                        var additive = MultiKey();
                        if (additive || Down(VirtualKey.Shift))
                        {
                            Select(id, additive);
                            Selection(true);
                        }
                        else if (ProductPreviewActive)
                        {
                            if (selectedFolder == folderId) anchor = id;
                            ShowSetProduct(set, folderId, item);
                        }
                        else OpenProduct(id);
                    };
                    var menu = new MenuFlyout();
                    ActionItem(menu, "プレビューで見る", () => ShowSetProduct(set, folderId, item));
                    var setFiles = LibrarySearch.SetFiles.Capture(set, folderId, item);
                    AddSetFileActions(menu, item, setFiles, set.ReadOnly);
                    ActionItem(menu, "ファイルタブで見る", () => ShowSetProduct(set, folderId, item, Panel.Files));
                    ActionItem(menu, "商品ページを開く", () => OpenProduct(id));
                    ActionItem(menu, "BOOTH で開く", () => OpenBoothProduct(item), BoothProductUrl(item) != null);
                    var openProduct = new Button { Visibility = If(ProductPreviewActive) };
                    LibraryPages.IconButton(openProduct, item.Title + "の商品ページを開く", "\uE8A7");
                    openProduct.Click += (_, _) => OpenProduct(id);
                    BindSetPreview(preview, item, set, folderId, openProduct);
                    var itemActions = LibraryPages.Strip(openProduct);
                    Border? fileEditor = null;
                    if (!set.ReadOnly)
                    {
                        var editor = SetFileEditor(set, folderId, id, item, pos, recorded);
                        fileEditor = editor.View;
                        itemActions.Children.Add(editor.Toggle);
                        AddSetEditorToggle(menu, editor);
                        AddSetCopyMenu(menu, set, folderId, item);
                    }
                    ActionItem(menu, "商品名をコピー", () => CopyLibraryText("商品名", item.Title));
                    if (client.Host != null)
                        ActionItem(menu, "対応アバター・購入した版・本体登録", () => LiveWork("商品情報", () => EditProduct(item)));
                    ActionItem(menu, "分類を編集", async () => await Classify([item]));
                    if (!set.ReadOnly)
                    {
                        ProductOrderMenu(menu, set, folderId, id);
                        menu.Items.Add(new MenuFlyoutSeparator());
                        ActionItem(menu, "セットから外す", async () => await RemoveProducts(set, [item], folderId));
                    }
                    if (set.ReadOnly)
                        itemActions.Children.Add(ReadOnlySetUnity(menu, set, folderId, item, setFiles) ??
                            LiveButton("ファイル", () => ShowSetProduct(set, folderId, item, Panel.Files)));
                    else if (CanOfferFileShortcut(item))
                        itemActions.Children.Add(FileShortcut(item, setFiles: setFiles));
                    if (!set.ReadOnly)
                    {
                        var forget = LiveButton("外す", async () => await RemoveProducts(set, [item], folderId));
                        AutomationProperties.SetName(forget, item.Title + "を外す");
                        itemActions.Children.Add(forget);
                    }
                    var options = new Button();
                    LibraryPages.IconButton(options, item.Title + " の操作", "\uE712");
                    options.Flyout = menu;
                    itemActions.Children.Add(options);
                    var card = LibraryPages.Band(LibraryPages.Line(check, preview, false), itemActions, 680);
                    card.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent);
                    card.ContextFlyout = menu;
                    rows.Children.Add(card);
                    if (fileEditor != null)
                    {
                        fileEditor.ContextFlyout = menu;
                        rows.Children.Add(fileEditor);
                    }
                    if (!jumpingHere || jump != id) continue;
                    jump = null;
                    preview.Loaded += (_, _) => preview.DispatcherQueue.TryEnqueue(() =>
                    {
                        if (!preview.IsLoaded) return;
                        preview.Focus(FocusState.Programmatic);
                        preview.StartBringIntoView();
                    });
                }
                if (shown < ids.Length)
                {
                    moreRows.Content = $"さらに表示　残り {ids.Length - shown} 件";
                    rows.Children.Add(moreRows);
                }
            }
            moreRows.Click += (_, _) => Append();
            Append();
        }
        toggle.Click += (_, _) =>
        {
            if (filter.Visibility == Visibility.Visible)
            {
                query.Text = "";
                scope.SelectedIndex = genre.SelectedIndex = 0;
                filter.Visibility = Visibility.Collapsed;
            }
            else
            {
                filter.Visibility = Visibility.Visible;
                query.Focus(FocusState.Programmatic);
            }
        };
        var input = query.WatchFilter(text =>
        {
            if (text == workspace.Query || !ReferenceEquals(workspace.CurrentSet, set) || !query.IsLoaded) return;
            workspace.Query = text;
            Display(true);
        });
        scope.SelectionChanged += (_, _) =>
        {
            if (scope.SelectedIndex < 0 || !ReferenceEquals(workspace.CurrentSet, set)) return;
            workspace.Scope = (AssetScope)scope.SelectedIndex;
            Display(true);
        };
        genre.SelectionChanged += (_, _) =>
        {
            if (genre.SelectedIndex < 0 || !ReferenceEquals(workspace.CurrentSet, set)) return;
            workspace.Genre = genre.SelectedIndex == 0 ? "" : genres[genre.SelectedIndex - 1];
            Display(true);
        };
        page.KeyDown += (_, e) =>
        {
            if (e.Handled || input.Composing) return;
            if (MultiKey() && e.Key == VirtualKey.F)
            {
                filter.Visibility = Visibility.Visible;
                query.Focus(FocusState.Keyboard);
                query.SelectAll();
                e.Handled = true;
                return;
            }
            if (Ancestor<TextBox>(e.OriginalSource as DependencyObject) != null) return;
            if (MultiKey() && e.Key == VirtualKey.A)
                workspace.RestoreSelection(set.IdsIn(selectedFolder));
            else if (e.Key == VirtualKey.Escape && workspace.SelectedIds.Length > 0) workspace.ClearSelection();
            else return;
            Selection(true);
            e.Handled = true;
        };
        Display();
        return page;
    }
}
