using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Runtime.CompilerServices;
using Windows.ApplicationModel.DataTransfer;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record DropDestination(AssetSet? Set, string? FolderId, string Caption);
    private readonly ConditionalWeakTable<FrameworkElement, DropDestination> dropDestinations = new();

    private void BindProductDrag(FrameworkElement row, Asset item)
    {
        row.CanDrag = true;
        row.DragStarting += (_, args) => StartSetDrag(args, item, [item], false);
        row.DropCompleted += FinishProductDrag;
    }

    private void StartSetDrag(DragStartingEventArgs args, Asset source, Asset[] items, bool allowGenre)
    {
        ClearProductDrag();
        if (busy || items.Length == 0) { args.Cancel = true; return; }
        dragging = items;
        // Only a marker crosses the native drag boundary. The IDs stay in memory.
        args.Data.SetText("LibManor");
        args.AllowedOperations = DataPackageOperation.Copy | (allowGenre ? DataPackageOperation.Move : DataPackageOperation.None);
        var state = workspace.State;
        if (allowGenre && IsExplorer && workspace.CurrentSet == null)
        {
            genreDrag = new(client, state, workspace.IsWorld);
            ShowOtherGenres();
        }
        var avatarId = route.Kind == Screen.Avatar ? route.Key : null;
        var compatible = state.Live ? source.AvatarKeys : state.Avatars.Where(a => source.AvatarKeys.Contains(a.Name)).Select(a => a.Id);
        var targets = Workspace.DropTargets(state.Sets, editingSetId, avatarId, compatible,
            Stage.ActualWidth - InspectorColumn.ActualWidth);
        SetTrayLabel.Text = items.Length == 1 ? "セットに追加" : $"セットに追加　{items.Length}件";
        void Tile(string name, string sub, AssetSet? set, string? folderId)
        {
            var labels = new StackPanel { Spacing = 3 };
            labels.Children.Add(Label(name, 13));
            var hint = Label(sub, 12);
            hint.Opacity = .75;
            labels.Children.Add(hint);
            var tile = new Border
            {
                Background = (Brush)Application.Current.Resources["SelectedBrush"],
                Padding = new Thickness(8), CornerRadius = new CornerRadius(6), Child = labels
            };
            ToolTipService.SetToolTip(tile, name);
            SetDestinations.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            Grid.SetColumn(tile, SetDestinations.Children.Count);
            SetDestinations.Children.Add(tile);
            BindSetDrop(tile, set, folderId);
        }
        foreach (var set in targets)
        {
            bool editing = set.Id == editingSetId;
            var folder = editing ? set.Folders.FirstOrDefault(f => f.Id == editingFolderId) : null;
            var included = set.IdsIn(folder?.Id).ToHashSet();
            var hint = editing ? "編集中" : set.AvatarIds.Length == 0 ? "汎用" : state.AvatarLabel(set.AvatarIds[0]);
            if (items.All(a => included.Contains(a.Id))) hint = editing ? "編集中・追加済み" : "追加済み";
            Tile(folder == null ? set.Name : $"{set.Name} / {folder.Name}", hint, set, folder?.Id);
        }
        Tile(targets.Length > 0 ? "新規セット・ほか" : "新規セット",
            targets.Length > 0 ? "検索して選ぶ" : "作成して追加", null, null);
        SetTray.Visibility = Visibility.Visible;
    }

    private void ClearProductDrag()
    {
        dragging = [];
        genreDrag = null;
        ClearGenreTargets();
        SetTray.Visibility = Visibility.Collapsed;
        SetDestinations.Children.Clear();
        SetDestinations.ColumnDefinitions.Clear();
    }

    private void BindSetDrop(FrameworkElement target, AssetSet? set, string? folderId = null)
    {
        // The pinned editor reuses its container across renders.
        if (!dropDestinations.Remove(target))
        {
            target.DragOver += OverSet;
            target.DragLeave += LeaveSet;
            target.Drop += DropOnSet;
        }
        target.AllowDrop = set?.ReadOnly != true;
        var folder = set?.Folders.FirstOrDefault(f => f.Id == folderId);
        var name = folder == null ? set?.Name : $"{set!.Name} / {folder.Name}";
        dropDestinations.Add(target, new(set, folderId, name == null ? "追加先を選ぶ" : $"「{name}」に追加"));
    }

    private void OverSet(object sender, DragEventArgs e)
    {
        if (busy || dragging.Length == 0 || sender is not FrameworkElement element ||
            !dropDestinations.TryGetValue(element, out var target) || target.Set?.ReadOnly == true) return;
        e.AcceptedOperation = DataPackageOperation.Copy;
        e.DragUIOverride.Caption = target.Caption;
        e.Handled = true;
        element.Opacity = .72;
    }

    private void LeaveSet(object sender, DragEventArgs e)
    {
        if (sender is FrameworkElement element && dragging.Length > 0) element.ClearValue(OpacityProperty);
    }

    private async void DropOnSet(object sender, DragEventArgs e)
    {
        if (sender is not FrameworkElement element || dragging.Length == 0 ||
            !dropDestinations.TryGetValue(element, out var target)) return;
        element.ClearValue(OpacityProperty);
        var selected = dragging;
        e.AcceptedOperation = DataPackageOperation.Copy;
        e.Handled = true;
        ClearProductDrag();
        if (target.Set == null) await AddItems(selected);
        else await AddProductsToSet(target.Set, target.FolderId, selected);
    }

    private async Task AddProductsToSet(AssetSet set, string? folderId, Asset[] selected, bool selectionBar = false)
    {
        if (busy || set.ReadOnly || selected.Length == 0) return;
        var folder = set.Folders.FirstOrDefault(f => f.Id == folderId);
        if (folderId != null && folder == null)
        {
            LiveMessage("追加先のフォルダを選び直してください。", InfoBarSeverity.Warning);
            return;
        }
        var name = folder == null ? set.Name : $"{set.Name} / {folder.Name}";
        var included = set.IdsIn(folderId).ToHashSet();
        var ids = selected.Select(a => a.Id).Where(id => included.Add(id)).ToArray();
        if (ids.Length == 0) { LiveMessage($"「{name}」に追加済みです。"); return; }
        if (await Change(() => client.AddAsync(set.Id, ids, folderId)) is { } state)
            SetChangeNotice(state, folderId, ids, name, added: true, selectionBar: selectionBar);
    }
}
