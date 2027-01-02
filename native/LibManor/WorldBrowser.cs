using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // GenreBrowser is a single-product browser. Keep the explorer as a separate
    // management view so that batch actions never operate on invisible checks.
    private bool regularWorldManagement, linkedWorldManagement;
    private bool manageWorlds
    {
        get => ProductLink ? linkedWorldManagement : regularWorldManagement;
        set { if (ProductLink) linkedWorldManagement = value; else regularWorldManagement = value; }
    }
    private bool WorldCards => route.Kind == Screen.Worlds && !manageWorlds;
    private bool worldPreviewActive;

    private void ChangeWorldView(object sender, RoutedEventArgs e)
    {
        if (!ready || route.Kind != Screen.Worlds) return;
        var focus = workspace.SelectedIds.FirstOrDefault();
        bool manage = ReferenceEquals(sender, WorldManage);
        // Only an immediate round trip to the same card can restore a batch.
        // A changed preview or search must not bring back unrelated checks.
        Entry? previous = null;
        if (manage && history.TryPeek(out var last) && last.ManageWorlds && last.Route == route &&
            last.Genre == workspace.Genre && last.Query == workspace.Query &&
            last.Selected.FirstOrDefault() == focus &&
            (last.Avatar == "" || workspace.Source.Any(item => item.AvatarKeys.Contains(last.Avatar))))
            previous = last;
        var position = CapturePosition();
        if (previous != null && (previous.Scope != workspace.Scope || previous.Avatar != workspace.Avatar))
            position = previous.Position;
        Navigate(route, () =>
        {
            manageWorlds = manage;
            filtersOpen = false;
            if (previous != null)
            {
                workspace.ApplyFilters(previous.Genre, previous.Avatar, previous.Query, previous.Scope);
                workspace.Sort = previous.Sort;
                workspace.RestoreSelection(previous.Selected, previous.SelectionAnchor);
            }
            else if (!manageWorlds)
            {
                workspace.ApplyFilters(workspace.Genre, query: workspace.Query);
                workspace.Sort = AssetSort.Title;
                if (focus != null) workspace.Select(focus);
            }
        }, position);
        (WorldCards ? WorldManage : WorldBrowse).Focus(FocusState.Programmatic);
    }

    private void DrawWorldHeading()
    {
        if (workspace.SelectedIds is [var first, _, ..]) workspace.Select(first);
        var genre = workspace.Genre;
        WorldResult.Text = $"{(genre == "" ? "すべて" : genre)}　{rows.Count:N0} 件";
        WorldNotice.Text = genre switch
        {
            "無料" => "ダウンロードされていない無料のワールドです。ファイルが手元に来ると、各ジャンルに移ります。手動で移動した商品は、移動先のジャンルに残ります。",
            "未分類" => "ジャンルが決まっていないワールドの商品です。確認画面や再分類でジャンルが付くと、各ジャンルに移ります。",
            _ => ""
        };
        WorldNotice.Visibility = If(WorldNotice.Text.Length != 0);
        if (workspace.Source.Length == 0)
            EmptyText.Text = "ワールドの商品はまだありません。インポートして分類すると、ジャンル別に表示されます。";
        else if (genre != "" && !workspace.Source.Any(a => a.Genre == genre))
            EmptyText.Text = $"「{genre}」の商品はまだありません。";
        else if (rows.Count == 0)
            EmptyText.Text = "条件に合う商品はありません。";
        RefreshWorldPreview();
    }

    private void SyncWorldSelection()
    {
        foreach (var row in rows) row.Mark(ProductPreviewActive && workspace.IsSelected(row.Item.Id));
    }

    private void RefreshWorldPreview()
    {
        bool active = ProductPreviewActive;
        Highlight(WorldPreview, active);
        if (worldPreviewActive == active) return;
        worldPreviewActive = active;
        SyncWorldSelection();
    }

    private void WorldClicked(object sender, ItemClickEventArgs e)
    {
        if (!WorldCards || !ProductPreviewActive || e.ClickedItem is not AssetRow row) return;
        SelectProduct(row.Item.Id, false, false);
        if (WorldList.ContainerFromItem(row) is Control item) item.Focus(FocusState.Pointer);
    }

    private void WorldKeys(KeyRoutedEventArgs e, AssetRow? row)
    {
        if (MultiKey()) return;
        if (row != null && (e.Key == VirtualKey.Enter || e.Key == VirtualKey.Space && ProductPreviewActive))
            SelectProduct(row.Item.Id, false, false, keyboard: true, force: e.Key == VirtualKey.Enter);
        else if (ProductPreviewActive && e.Key is VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right)
        {
            var id = workspace.NextPreviewId(pendingFocus ?? row?.Item.Id ?? workspace.SelectedIds.FirstOrDefault(), e.Key is VirtualKey.Down or VirtualKey.Right);
            if (id == null) return;
            SelectProduct(id, false, false, keyboard: true);
            FocusRow(id);
        }
        else return;
        e.Handled = true;
    }
}
