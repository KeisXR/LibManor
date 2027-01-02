using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private bool filtersOpen, updatingFilters;
    private string? cursor;
    private ListViewBase ActiveList => WorldCards ? WorldList : grid ? Tiles : Rows;
    private TextBox ExplorerSearch => WorldCards ? WorldSearch : Search;

    private static bool MultiKey() =>
        Down(VirtualKey.Control) || Down(VirtualKey.LeftWindows) || Down(VirtualKey.RightWindows);

    private static T? Ancestor<T>(DependencyObject? element) where T : DependencyObject
    {
        while (element != null)
        {
            if (element is T value) return value;
            element = VisualTreeHelper.GetParent(element);
        }
        return null;
    }

    private void OnKey(object sender, KeyRoutedEventArgs e)
    {
        if (!ready || InRecovery || e.Handled || e.OriginalSource is not DependencyObject source) return;
        bool ctrl = MultiKey(), shift = Down(VirtualKey.Shift), alt = Down(VirtualKey.Menu);
        var field = Ancestor<TextBox>(source);
        if ((field == GlobalSearch && composingSearch) || (field == ExplorerSearch && ExplorerInput.Composing)) return;
        if (Ancestor<ContentDialog>(source) != null || Ancestor<ComboBox>(source)?.IsDropDownOpen == true) return;
        if (ctrl && !alt && shift && e.Key == VirtualKey.B) ToggleDetails(PanelLauncher, e);
        else if (ctrl && !alt && !shift && e.Key == VirtualKey.K)
        {
            enterSearchResults = null;
            GlobalSearch.Focus(FocusState.Keyboard);
            GlobalSearch.SelectAll();
        }
        else if (ctrl && !alt && !shift && (int)e.Key == 188) Navigate(new(Screen.Settings));
        else if (ctrl && !alt && !shift && e.Key == VirtualKey.F && IsExplorer)
        {
            ExplorerSearch.Focus(FocusState.Keyboard);
            ExplorerSearch.SelectAll();
        }
        else if (alt && !ctrl && e.Key == VirtualKey.Left || e.Key == VirtualKey.GoBack) Back();
        else if (alt && !ctrl && e.Key == VirtualKey.Right || e.Key == VirtualKey.GoForward) Restore(future, history);
        else if (e.Key == VirtualKey.Escape && filtersOpen && IsExplorer &&
                 (Ancestor<ComboBox>(source) is { } combo && (combo == TargetAvatar || combo == Scope) ||
                  Ancestor<Grid>(source) == FilterBar || Ancestor<Button>(source) is { } button &&
                  (button == Filters || button == ClearFilterButton)))
        {
            FilterAvatar(sender, e);
            Filters.Focus(FocusState.Keyboard);
        }
        else if (e.Key == VirtualKey.Escape && field != null && (field == ExplorerSearch || field == GlobalSearch))
        {
            if (field.Text.Length != 0) field.Text = "";
            else if (IsExplorer) FocusRow(cursor);
        }
        else if (field != null) return;
        else if (e.Key == VirtualKey.Escape && route.Kind == Screen.Assets)
        {
            // Keep the selection and unrelated tabs. Filters and text input
            // handle Escape first, including during an IME composition.
            if (!details || isFloating) return;
            if (maximized) MaximizeDetails(sender, e);
            else if (ProductPreviewActive && !(editingSetId != null && editorPinned)) CloseDetails(sender, e);
            else return;
        }
        else if (e.Key == VirtualKey.Escape && details && !isFloating && (maximized || editingSetId == null))
        {
            if (maximized) MaximizeDetails(sender, e);
            else CloseDetails(sender, e);
        }
        else if (e.Key == VirtualKey.Escape && IsExplorer && workspace.SelectedIds.Length > 0) Clear(sender, e);
        else return;
        e.Handled = true;
    }

    private void MouseNavigation(object sender, PointerRoutedEventArgs e)
    {
        if (InRecovery || !ready) return;
        var buttons = e.GetCurrentPoint(Root).Properties;
        if (buttons.IsXButton1Pressed) Back();
        else if (buttons.IsXButton2Pressed) Restore(future, history);
        else return;
        e.Handled = true;
    }

    private static bool ProductMenuKey(KeyRoutedEventArgs e) =>
        (e.Key == VirtualKey.Application || e.Key == VirtualKey.F10 && Down(VirtualKey.Shift)) &&
        !MultiKey() && !Down(VirtualKey.Menu);

    // Only fall back to the product menu when the originating control doesn't
    // own the gesture. A button's ordinary left-click Flyout is independent.
    private static bool ChildOwnsContext(DependencyObject source, FrameworkElement root)
    {
        for (DependencyObject? child = source; child != null && child != root; child = VisualTreeHelper.GetParent(child))
        {
            if (child is TextBox or PasswordBox or RichEditBox or ComboBox or
                TextBlock { IsTextSelectionEnabled: true } or RichTextBlock { IsTextSelectionEnabled: true } or
                UIElement { ContextFlyout: not null }) return true;
        }
        return false;
    }

    private void ListKeys(object sender, KeyRoutedEventArgs e)
    {
        if (!ready || InRecovery || !IsExplorer || maximized || e.Handled ||
            !ReferenceEquals(sender, ActiveList) || rows.Count == 0 || Down(VirtualKey.Menu) || e.OriginalSource is not DependencyObject source) return;
        bool context = ProductMenuKey(e);
        if (!context && Ancestor<ButtonBase>(source) != null) return;
        var container = Ancestor<ListViewItem>(source) as Control ?? Ancestor<GridViewItem>(source);
        var row = container == null ? null : ActiveList.ItemFromContainer(container) as AssetRow;
        if (context)
        {
            if (container == null || row == null || ChildOwnsContext(source, container)) return;
            e.Handled = true;
            ShowProductMenu(Ancestor<ButtonBase>(source) ?? container, row.Item);
            return;
        }
        if (WorldCards)
        {
            WorldKeys(e, row);
            return;
        }
        var id = pendingFocus ?? row?.Item.Id ?? cursor ?? workspace.SelectedIds.FirstOrDefault();
        bool shift = Down(VirtualKey.Shift), ctrl = MultiKey();
        if (ctrl && e.Key == VirtualKey.A) { workspace.SelectAll(); UpdateSelection(); }
        else if (e.Key is VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right)
        {
            var next = workspace.NextPreviewId(id, e.Key is VirtualKey.Down or VirtualKey.Right);
            if (next == null) return;
            SelectProduct(next, ctrl, shift, keyboard: true);
            FocusRow(next);
        }
        else if (id != null && e.Key == VirtualKey.Space) SelectProduct(id, true, shift);
        // Enter is a row click. Only an explicit preview command should switch tabs.
        else if (id != null && e.Key == VirtualKey.Enter) SelectProduct(id, ctrl, shift);
        else return;
        e.Handled = true;
    }

    private void SelectProduct(string id, bool toggle, bool range, bool keyboard = false, bool force = false)
    {
        cursor = id;
        workspace.Select(id, toggle, range);
        bool reordered = false;
        if (!toggle && !range)
        {
            reordered = workspace.Visit(id);
            if (force || !details && AutoShow.IsChecked == true) OpenPanel(Panel.Preview, false);
            SchedulePreferences();
        }
        if (reordered)
        {
            DisplayRows();
            if (!keyboard) FocusRow(id);
        }
        else UpdateSelection();
    }

    private void FadeList() => Motion.Enter(ActiveList);

    private void EnterPage() => Motion.Enter(IsExplorer ? Explorer : PageHost, y: 4, duration: 180);
    private void ImportFromList(object sender, RoutedEventArgs e) => Navigate(new(Screen.Import));
    private void FilterAvatar(object sender, RoutedEventArgs e)
    {
        filtersOpen = !filtersOpen;
        if (filtersOpen) KeepVisibleSelection();
        UpdateFilters();
        if (filtersOpen)
        {
            Motion.Enter(FilterBar, y: -4, duration: 120);
            (ProductLink ? TargetAvatar : Scope).Focus(FocusState.Programmatic);
        }
    }

    private int CurrentScope => (int)workspace.Scope;
    private string[] avatarKeys = [];

    private void UpdateFilters()
    {
        updatingFilters = true;
        try
        {
            FilterBar.Visibility = If(filtersOpen);
            Scope.Visibility = If(!ProductLink);
            Highlight(Filters, filtersOpen || CurrentScope != 0 || workspace.Avatar != "");
            Scope.SelectedIndex = CurrentScope;
            ScopeBadge.Visibility = If(CurrentScope != 0);
            ScopeBadge.Content = $"{(Scope.SelectedItem as ComboBoxItem)?.Content}　×";
            if (!filtersOpen) return;
            avatarKeys = ["", .. workspace.Source
                .Where(a => workspace.Genre == "" || workspace.Genre == a.Genre)
                .SelectMany(a => a.AvatarKeys).Append(workspace.Avatar).Where(key => key.Length > 0)
                .Distinct().OrderBy(workspace.State.AvatarLabel)];
            TargetAvatar.ItemsSource = avatarKeys.Select(key => key == "" ? "すべての対応アバター" : workspace.State.AvatarLabel(key)).ToArray();
            TargetAvatar.SelectedIndex = Math.Max(0, Array.IndexOf(avatarKeys, workspace.Avatar));
            TargetAvatar.IsEnabled = avatarKeys.Length > 1;
        }
        finally { updatingFilters = false; }
    }

    private void ClearScope(object sender, RoutedEventArgs e) => ApplyScope(0);
    private void ApplyScope(int index) => Navigate(route, () =>
    {
        workspace.Scope = (AssetScope)index;
    });
    private void ScopeChanged(object sender, SelectionChangedEventArgs e)
    {
        if (ready && !ProductLink && !updatingFilters && Scope.SelectedIndex >= 0 && Scope.SelectedIndex != CurrentScope)
            ApplyScope(Scope.SelectedIndex);
    }
    private void AvatarChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!ready || updatingFilters || TargetAvatar.SelectedIndex < 0) return;
        if (TargetAvatar.SelectedIndex >= avatarKeys.Length) return;
        var avatar = avatarKeys[TargetAvatar.SelectedIndex];
        if (workspace.Avatar != avatar) Navigate(route, () => workspace.Avatar = avatar);
    }
    private void ClearFilters(object sender, RoutedEventArgs e) =>
        Navigate(route, () => workspace.ApplyFilters(workspace.Genre));
}
