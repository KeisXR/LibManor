using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private SetEditUndo? editUndo;
    private AssetSet? indicatorSet;
    private bool syncingEditFolder;

    // The editor belongs to the main page. Closing or unpinning the inspector
    // must not hide it, and browsing a different set must not retarget it.
    private void SyncSetIndicator()
    {
        var state = workspace.State;
        var set = editingSetId == null ? null : state.Sets.FirstOrDefault(s => !s.ReadOnly && s.Id == editingSetId);
        int index = editingFolderId == null || set == null ? -1 : Array.FindIndex(set.Folders, f => f.Id == editingFolderId);
        if (set == null || (editingFolderId != null && index < 0))
        {
            if (editingSetId != null) RestorePanelAfterEdit();
            editingSetId = editingFolderId = null;
            editUndo = null;
            if (indicatorSet == null) return;
            indicatorSet = null;
            SetIndicator.Visibility = Visibility.Collapsed;
            EditCover.Child = null;
            EditFolder.Items.Clear();
            EditMessage.Text = EditTitle.Text = "";
            ToolTipService.SetToolTip(EditUndo, null);
            return;
        }
        if (editUndo != null && !editUndo.Matches(client, set, editingFolderId)) editUndo = null;
        syncingEditFolder = true;
        try
        {
            if (!ReferenceEquals(indicatorSet, set))
            {
                indicatorSet = set;
                EditTitle.Text = set.Name;
                AutomationProperties.SetName(EditLink, set.Name + "の詳細を開く");
                ToolTipService.SetToolTip(EditLink, set.Name + "の詳細を開く");
                var products = state.Items.Concat(state.Worlds).ToLookup(a => a.Id);
                EditCover.Child = LibraryPages.Cover(set, set.Ids.SelectMany(id => products[id]), 26);
                EditFolder.Items.Clear();
                EditFolder.Visibility = If(set.Folders.Length > 0);
                if (set.Folders.Length > 0)
                {
                    EditFolder.Items.Add(new ComboBoxItem { Content = $"セット直下　{set.RootIds.Length} 点" });
                    foreach (var folder in set.Folders)
                        EditFolder.Items.Add(new ComboBoxItem { Tag = folder.Id, Content = $"{folder.Name}　{folder.Ids.Length} 点" });
                }
            }
            if (set.Folders.Length > 0)
            {
                EditFolder.SelectedIndex = index + 1;
                ToolTipService.SetToolTip(EditFolder, (EditFolder.SelectedItem as ComboBoxItem)?.Content);
            }
        }
        finally { syncingEditFolder = false; }
        EditMessage.Text = editUndo?.Message ?? "";
        EditUndo.Visibility = If(editUndo != null);
        ToolTipService.SetToolTip(EditUndo, editUndo?.Message);
        AutomationProperties.SetHelpText(EditUndo, EditMessage.Text);
        SetIndicator.Visibility = Visibility.Visible;
        FitSetIndicator(IndicatorContent.ActualWidth);
    }

    private void SizeSetIndicator(object sender, SizeChangedEventArgs e) => FitSetIndicator(e.NewSize.Width);

    private void FitSetIndicator(double width)
    {
        if (width <= 0) return;
        EditCover.Visibility = If(width > 455);
        EditCaption.Visibility = If(width > 365);
        EditMessage.Visibility = If(width > 650 && editUndo != null);
        bool wrap = width < 310 && editUndo != null;
        EditFolder.Width = Math.Clamp(width * (width > 455 || wrap ? .34 : .28), 82, 212);
        // Keep the selector adjacent to the title. Only the feedback column
        // stretches. Leave both actions reachable even for a 120-character name.
        var actions = wrap ? 0 : editUndo == null ? 56 : 144;
        var selector = EditFolder.Visibility == Visibility.Visible ? EditFolder.Width : 0;
        var available = width - selector - actions - IndicatorContent.ColumnSpacing * 3;
        EditIdentityColumn.MaxWidth = Math.Clamp(available, 40, Math.Max(176, width * .38));
        Grid.SetRow(EditActions, wrap ? 1 : 0);
        Grid.SetColumn(EditActions, wrap ? 0 : 3);
        Grid.SetColumnSpan(EditActions, wrap ? 4 : 1);
        EditActions.Margin = wrap ? new Thickness(0, 4, 0, 0) : new Thickness(0);
    }

    private void ChangeEditFolder(object sender, SelectionChangedEventArgs e)
    {
        if (syncingEditFolder || indicatorSet == null || EditFolder.SelectedItem is not ComboBoxItem item) return;
        SelectEditSection(indicatorSet, item.Tag as string);
        ToolTipService.SetToolTip(EditFolder, item.Content);
    }

    private void OpenEditingSet(object sender, RoutedEventArgs e)
    {
        if (!busy && indicatorSet is { } set && workspace.State.Sets.Contains(set)) OpenSet(set.Id);
    }

    private void FinishFromIndicator(object sender, RoutedEventArgs e) => EndEditing();

    private async void UndoEditingChange(object sender, RoutedEventArgs e)
    {
        if (busy || editUndo is not { } undo || indicatorSet is not { } set) return;
        if (!undo.Matches(client, set, editingFolderId) || !workspace.State.Sets.Contains(set))
        {
            SyncSetIndicator();
            return;
        }
        editUndo = null;
        SyncSetIndicator();
        if (await Change(() => client.UndoSetChangeAsync(undo.SetId, undo.Revision)) != null)
            LiveMessage("セットの変更を元に戻しました。");
    }
}
