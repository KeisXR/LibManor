using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private async void EditSetFolder(AssetSet set, AssetSetFolder? folder = null)
    {
        if (busy || set.ReadOnly) return;
        var name = new TextBox { Text = folder?.Name ?? "", Header = "フォルダ名", MaxLength = 120, MinWidth = 260 };
        var dialog = Prompt(folder == null ? "フォルダを追加" : "フォルダ名を変更", name, folder == null ? "追加" : "変更");
        void Check() => dialog.IsPrimaryButtonEnabled = name.Text.Trim().Length > 0 && name.Text.Trim() != folder?.Name;
        name.TextChanged += (_, _) => Check();
        name.Loaded += (_, _) => { name.Focus(FocusState.Programmatic); name.SelectAll(); };
        Check();
        if (await dialog.ShowAsync() == ContentDialogResult.Primary)
            await Change(() => client.SetFolderAsync(set.Id, folder?.Id, name.Text.Trim()));
    }

    private bool EditingFolder(AssetSet set, AssetSetFolder folder) =>
        editingSetId == set.Id && editingFolderId == folder.Id;

    private void FolderActions(FrameworkElement anchor, AssetSet set, AssetSetFolder folder, bool compact)
    {
        if (set.ReadOnly || busy || !workspace.State.Sets.Contains(set)) return;
        var menu = new MenuFlyout();
        if (EditingFolder(set, folder)) ActionItem(menu, "編集を完了", EndEditing);
        else ActionItem(menu, "商品を追加", () => BeginEditing(set, folder.Id, stayOnPage: compact));
        ActionItem(menu, "フォルダ名を変更", () => EditSetFolder(set, folder));
        if (!folder.ParentDeleted && folder.ParentId is { } id)
        {
            var parent = workspace.State.Sets.FirstOrDefault(s => s.Id == id);
            ActionItem(menu, "差分・同期", () => CompareSet(set, folder), parent is { ReadOnly: false });
            ActionItem(menu, "派生元を開く", () => OpenSet(id), parent != null);
            ActionItem(menu, "切り離す", () => DetachSet(set, folder));
        }
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "フォルダを削除", async () => await RemoveFolder(set, folder));
        menu.ShowAt(anchor);
    }

    private async Task RemoveFolder(AssetSet set, AssetSetFolder folder)
    {
        var owner = client;
        bool Current() => !busy && owner == client && !set.ReadOnly && workspace.State.Sets.Contains(set)
            && set.Folders.Any(f => ReferenceEquals(f, folder));
        if (!Current()) return;
        var files = folder.FilesByProduct.Values.Sum(names => names.Length);
        var message = $"「{set.Name}」の「{folder.Name}」を削除します。";
        if (folder.Ids.Length > 0)
            message += $"\nこのフォルダの商品 {folder.Ids.Length:N0} 点と使用ファイルの指定 {files:N0} 件がセットから外れます。";
        message += "\n\nライブラリの商品と実ファイル、ほかの場所の登録は残ります。";
        if (folder.ParentId != null) message += "派生元のセットも残ります。";
        if (await Prompt("フォルダを削除しますか？", message, "削除", true).ShowAsync()
            != ContentDialogResult.Primary || !Current()) return;
        var result = await Change(() => owner.RemoveFolderAsync(set.Id, folder));
        if (result == null || owner != client) return;
        libraryView.CollapsedSetFolders.RemoveWhere(key => key.Set == set.Id && key.Folder == folder.Id);
        if (EditingFolder(set, folder)) EndEditing();
    }

    private void ProductOrderMenu(MenuFlyout menu, AssetSet set, string? folderId, string id,
        SetBrowseIndex.GenreEntry? grouped = null)
    {
        if (set.ReadOnly) return;
        string[] ids = set.IdsIn(folderId);
        int index = Array.IndexOf(ids, id);
        if (index < 0) return;
        menu.Items.Add(new MenuFlyoutSeparator());
        async Task Move(string? target, int? position = null)
        {
            if (!workspace.State.Sets.Contains(set)) return;
            if (route == new Route(Screen.Set, set.Id))
            {
                libraryView.SetProduct = id;
                libraryView.SetProductFolder = target;
            }
            var result = await Change(() => client.MoveSetProductAsync(set.Id, id, folderId, target, position));
            if (result == null) libraryView.SetProduct = libraryView.SetProductFolder = null;
        }
        int above = grouped?.Above ?? index - 1;
        int below = grouped?.Below ?? index + 1;
        ActionItem(menu, "上へ移動", async () => await Move(folderId, above), above >= 0);
        ActionItem(menu, "下へ移動", async () => await Move(folderId, below), below >= 0 && below < ids.Length);
        if (set.Folders.Length == 0) return;
        var targets = new MenuFlyoutSubItem { Text = "移動先を選択" };
        void Destination(string? target, string label)
        {
            if (folderId == target) return;
            var exists = set.IdsIn(target).Contains(id);
            var button = new MenuFlyoutItem { Text = exists ? $"{label}（追加済み）" : label, IsEnabled = !exists };
            button.Click += async (_, _) => await Move(target);
            targets.Items.Add(button);
        }
        Destination(null, "セット直下");
        foreach (var folder in set.Folders) Destination(folder.Id, folder.Name);
        menu.Items.Add(targets);
    }

    private FrameworkElement FolderSection(AssetSet set, AssetSetFolder folder, bool compact,
        StackPanel contents, Action? onCollapse = null)
    {
        var section = new StackPanel { Spacing = compact ? 3 : 8 };
        var key = (set.Id, folder.Id, compact);
        var chevron = BrowseControls.Icon("\uE70D", 11);
        var icons = LibraryPages.Strip(chevron, BrowseControls.Icon("\uE8B7", compact ? 14 : 16));
        var title = Label(folder.Name, compact ? 14 : 17);
        var count = Label($"{folder.Ids.Length}点", 12);
        count.Opacity = .8;
        var titleRow = LibraryPages.Line(icons, LibraryPages.Line(title, count), false);
        titleRow.IsHitTestVisible = false;
        var toggle = new Button
        {
            Style = (Style)Application.Current.Resources["InlineActionStyle"],
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            MinWidth = 0, MinHeight = 32, Content = titleRow, Padding = new(4, 2, 6, 2)
        };
        void Show(bool expanded)
        {
            chevron.Glyph = expanded ? "\uE70D" : "\uE76C";
            contents.Visibility = If(expanded);
            var action = expanded ? "を折りたたむ" : "を展開";
            AutomationProperties.SetName(toggle, folder.Name + action);
            AutomationProperties.SetItemStatus(toggle, $"{folder.Ids.Length}点" + (expanded ? "　展開中" : "　折りたたみ中"));
            ToolTipService.SetToolTip(toggle, folder.Name + action);
        }
        Show(!libraryView.CollapsedSetFolders.Contains(key));
        toggle.Click += (_, _) =>
        {
            bool expand = contents.Visibility == Visibility.Collapsed;
            if (expand) libraryView.CollapsedSetFolders.Remove(key);
            else libraryView.CollapsedSetFolders.Add(key);
            Show(expand);
            if (!expand) onCollapse?.Invoke();
        };
        var details = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        details.Children.Add(toggle);
        var editingBadge = CardBadge("編集中");
        editingBadge.Visibility = Visibility.Collapsed;
        var badges = new CommandStrip { Spacing = 5, Visibility = If(folder.Pending > 0), Children = { editingBadge } };
        if (folder.Pending > 0) badges.Children.Add(CardBadge($"派生元の更新 {folder.Pending} 件"));
        details.Children.Add(badges);
        var parent = folder.ParentDeleted ? null : workspace.State.Sets.FirstOrDefault(s => s.Id == folder.ParentId);
        if (parent != null)
        {
            var origin = FileLink("派生元　" + parent.Name, () => OpenSet(parent.Id));
            origin.FontSize = 12;
            origin.Padding = new(4, 1, 4, 1);
            origin.MinHeight = 24;
            AutomationProperties.SetName(origin, "派生元「" + parent.Name + "」を開く");
            ToolTipService.SetToolTip(origin, parent.Name);
            details.Children.Add(origin);
        }
        else if (folder.ParentDeleted || folder.ParentId != null)
        {
            var origin = Label(folder.ParentDeleted ? "派生元のセットは削除されました" :
                "派生元のセットが見つかりません", 12);
            origin.Opacity = .75;
            ToolTipService.SetToolTip(origin, origin.Text);
            details.Children.Add(origin);
        }
        if (set.ReadOnly)
        {
            section.Children.Add(details);
            section.Children.Add(contents);
            return section;
        }
        var actions = new CommandStrip { Spacing = 4 };
        var add = LiveButton(compact ? "＋" : "商品を追加", () => BeginEditing(set, folder.Id, stayOnPage: compact));
        var finish = LibraryPages.AccentButton("編集を完了", EndEditing);
        AutomationProperties.SetName(add, folder.Name + " に商品を追加");
        ToolTipService.SetToolTip(add, folder.Name + " に商品を追加");
        AutomationProperties.SetName(finish, folder.Name + " の編集を完了");
        ToolTipService.SetToolTip(finish, folder.Name + " の編集を完了");
        actions.Children.Add(add);
        actions.Children.Add(finish);
        TrackSetEditing(actions, () =>
        {
            bool editing = EditingFolder(set, folder);
            badges.Visibility = If(editing || folder.Pending > 0);
            editingBadge.Visibility = finish.Visibility = If(editing);
            add.Visibility = If(!editing);
        });
        if (parent != null)
        {
            var label = "差分・同期" + (folder.Pending > 0 ? $"  {folder.Pending} 件" : "");
            var sync = LiveButton(label, () => CompareSet(set, folder));
            sync.IsEnabled = !parent.ReadOnly;
            AutomationProperties.SetName(sync, folder.Name + " の" + label);
            ToolTipService.SetToolTip(sync, parent.ReadOnly ? "派生元が閲覧専用です" : $"「{parent.Name}」と変更を比較");
            actions.Children.Add(sync);
        }
        var more = new Button();
        LibraryPages.IconButton(more, folder.Name + " の操作", "\uE712");
        more.Click += (_, _) => FolderActions(more, set, folder, compact);
        actions.Children.Add(more);
        var header = LibraryPages.Band(details, actions, parent != null ? (compact ? 425 : 520) : (compact ? 310 : 390));
        header.RightTapped += (_, e) =>
        {
            e.Handled = true;
            FolderActions(toggle, set, folder, compact);
        };
        header.KeyDown += (_, e) =>
        {
            if (e.Handled || !ProductMenuKey(e)) return;
            e.Handled = true;
            if (!e.KeyStatus.WasKeyDown) FolderActions(toggle, set, folder, compact);
        };
        section.Children.Add(header);
        section.Children.Add(contents);
        BindSetDrop(section, set, folder.Id);
        return section;
    }
}
