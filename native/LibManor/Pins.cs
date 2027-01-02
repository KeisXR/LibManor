using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.ApplicationModel.DataTransfer;

namespace LibManor;

public sealed partial class MainPage
{
    private Asset[] dragging = [];
    private WeakReference<UIElement>? blockedProductDrag;

    // The pointer can already be outside a small checkbox or shortcut when
    // DragStarting fires. Remember the press, including handled button presses.
    private void RememberProductPress(object sender, PointerRoutedEventArgs e)
    {
        blockedProductDrag = null;
        if (e.OriginalSource is not DependencyObject source || Ancestor<ButtonBase>(source) is not { } button) return;
        for (DependencyObject? parent = button; parent != null; parent = VisualTreeHelper.GetParent(parent))
        {
            if (parent is not FrameworkElement { CanDrag: true, DataContext: AssetRow } row) continue;
            blockedProductDrag = new(row);
            return;
        }
    }

    private void StartProductDrag(UIElement sender, DragStartingEventArgs e)
    {
        if (blockedProductDrag is { } press && press.TryGetTarget(out var blocked) && blocked == sender)
        {
            e.Cancel = true;
            return;
        }
        if (sender is FrameworkElement { DataContext: AssetRow { SearchMatch: not null } hit })
        {
            StartSetDrag(e, hit.Item, [hit.Item], false);
            return;
        }
        if (sender is not FrameworkElement { DataContext: AssetRow row } || workspace.CurrentSet != null)
        {
            e.Cancel = true;
            return;
        }
        StartSetDrag(e, row.Item, workspace.IsSelected(row.Item.Id) ? workspace.Selected : [row.Item], true);
    }
    private void FinishProductDrag(UIElement sender, DropCompletedEventArgs e) => ClearProductDrag();
    private sealed record GenreDrag(LibraryClient Owner, LibraryState State, bool FromWorld);
    private GenreDrag? genreDrag;
    private StackPanel? otherGenres;
    private Control? highlightedGenre;
    private ScrollViewer? genreDragScroll;

    private bool CurrentGenreDrag() => genreDrag is { } drag && IsExplorer && workspace.CurrentSet == null &&
        drag.Owner == client && drag.State == workspace.State && drag.FromWorld == workspace.IsWorld;

    private void ClearGenreTargets()
    {
        if (genreDragScroll != null)
        {
            genreDragScroll.DragOver -= ScrollGenreDrag;
            genreDragScroll.ClearValue(AllowDropProperty);
            genreDragScroll = null;
        }
        if (highlightedGenre != null) Highlight(highlightedGenre, false);
        highlightedGenre = null;
        if (otherGenres == null) return;
        if (ReferenceEquals(Genres.Footer, otherGenres)) Genres.Footer = null;
        else if (Chips.Children.Contains(otherGenres)) Chips.Children.Remove(otherGenres);
        otherGenres = null;
    }

    private void ShowOtherGenres()
    {
        ClearGenreTargets();
        // Also scroll over the separators and filters, without accepting drops there.
        genreDragScroll = chips ? ChipScroll : Scroller(GenreBox);
        if (genreDragScroll != null)
        {
            genreDragScroll.AllowDrop = true;
            genreDragScroll.DragOver += ScrollGenreDrag;
        }
        if (client.Host == null) return;
        bool toWorld = !workspace.IsWorld;
        var choices = toWorld ? workspace.State.WorldGenres : workspace.State.AssetGenres;
        if (choices.Length == 0) return;
        var group = new StackPanel { Orientation = chips ? Orientation.Horizontal : Orientation.Vertical,
            Spacing = chips ? 4 : 0 };
        group.Children.Add(new Border { Background = SettingsBrush("RuleBrush"),
            Width = chips ? 1 : double.NaN, Height = chips ? double.NaN : 1, Margin = new(4, 6, 4, 6) });
        var heading = Label(toWorld ? "ワールド" : "アセット", 12);
        heading.Margin = new(8, 0, 8, 0);
        heading.Opacity = .75;
        heading.Visibility = If(chips || genreOpacity > 0);
        group.Children.Add(heading);
        foreach (var genre in choices)
        {
            var target = new Button { IsTabStop = false, HorizontalAlignment = HorizontalAlignment.Stretch };
            if (chips) target.Content = genre;
            else
            {
                target.Style = (Style)Resources["Quiet"];
                target.MinHeight = 0;
                target.Height = 29;
                target.Padding = new Thickness(8, 0, 8, 0);
                target.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                target.Content = GenreLine(genre, GenreGlyph(genre), null, temporary: true);
            }
            ToolTipService.SetToolTip(target, genre);
            GenreDrop(target, genre, toWorld);
            group.Children.Add(target);
        }
        // Keep the other kind out of the selectable list and the genre history.
        otherGenres = group;
        if (chips) Chips.Children.Add(group);
        else Genres.Footer = group;
    }

    private void ScrollGenreDrag(object sender, DragEventArgs e)
    {
        // The extra destinations can start beyond the viewport. The pointer
        // cannot operate the scrollbar while it is carrying a product.
        if (genreDragScroll is not { } view || !CurrentGenreDrag()) return;
        var point = e.GetPosition(view);
        double pos = chips ? point.X : point.Y;
        double size = chips ? view.ViewportWidth : view.ViewportHeight;
        double offset = chips ? view.HorizontalOffset : view.VerticalOffset;
        double extent = chips ? view.ScrollableWidth : view.ScrollableHeight;
        double next = Math.Clamp(offset + (pos < 24 ? -16 : pos > size - 24 ? 16 : 0), 0, extent);
        if (next == offset) return;
        if (chips) view.ChangeView(next, null, null, true);
        else view.ChangeView(null, next, null, true);
    }

    private void GenreDrop(Control target, string genre, bool toWorld)
    {
        bool CanMove(DragEventArgs e) => !busy && CurrentGenreDrag() && dragging.Length > 0 &&
            e.AllowedOperations.HasFlag(DataPackageOperation.Move);
        target.AllowDrop = true;
        target.DragOver += (_, e) =>
        {
            if (!CanMove(e)) return;
            e.AcceptedOperation = DataPackageOperation.Move;
            e.DragUIOverride.Caption = (toWorld ? "ワールド / " : "アセット / ") + genre;
            e.Handled = true;
            if (highlightedGenre != target)
            {
                if (highlightedGenre != null) Highlight(highlightedGenre, false);
                highlightedGenre = target;
                Highlight(target, true);
            }
            ScrollGenreDrag(target, e);
        };
        target.DragLeave += (_, _) =>
        {
            if (highlightedGenre != target) return;
            Highlight(target, false);
            highlightedGenre = null;
        };
        target.Drop += async (_, e) =>
        {
            if (!CanMove(e)) return;
            e.Handled = true;
            e.AcceptedOperation = DataPackageOperation.Move;
            var products = dragging;
            ClearProductDrag();
            await Classify(products, genre, toWorld);
        };
    }

    private async void DiscoverPinnedProjects()
    {
        var owner = client;
        if (owner.Host == null || prefs.Projects.Count == 0) return;
        try
        {
            var result = await owner.Discovery.ReadAsync(() => Request("projects"));
            if (result != null && owner == client && ready) Navigation();
        }
        catch (Exception)
        {
            if (owner != client || !ready || busy || Notice.IsOpen) return;
            LiveMessage("固定したプロジェクトを確認できませんでした。「固定項目を編集」から読み直せます。", InfoBarSeverity.Warning);
        }
    }

    private void OpenProjectPin(string id)
    {
        if (workspace.State.Projects.Any(p => p.Id == id))
        {
            OpenProject(id);
            return;
        }
        // A VCC-only shortcut can exist before the project page has ever
        // loaded. Resolve its ID again before enabling any project actions.
        var owner = client;
        var previous = route;
        LiveWork("プロジェクトを確認", async () =>
        {
            await DetectProjects();
            if (owner != client || previous != route) return;
            if (workspace.State.Projects.Any(p => p.Id == id)) OpenProject(id);
            else LiveMessage("このプロジェクトが見つかりません。「固定項目を編集」から読み直せます。", InfoBarSeverity.Warning);
        });
    }

    private bool editingPins;

    private void ManagePins() => ShowPinEditor(EditPins);

    // Let NavigationView finish its invocation before ShowAsync. Both rail
    // entries and the add button share one dialog slot.
    private async void ShowPinEditor(Func<Task> edit)
    {
        if (busy || editingPins) return;
        editingPins = true;
        var owner = client;
        try
        {
            await Task.Yield();
            if (IsLoaded && !busy && owner == client) await edit();
        }
        catch (System.Runtime.InteropServices.COMException)
        {
            if (IsLoaded && owner == client)
                LiveMessage("固定項目の編集を開けませんでした。ほかの画面を閉じてもう一度お試しください。", InfoBarSeverity.Warning);
        }
        finally { editingPins = false; }
    }

    private async Task EditPins()
    {
        var owner = client;
        var list = new StackPanel { Spacing = 6, MinWidth = 324, Padding = new Thickness(0, 0, 14, 0) };
        var avatarIds = new List<string>(prefs.Avatars);
        var projectIds = new List<string>(prefs.Projects);
        var changes = new List<(CheckBox Box, bool WasPinned, Func<Task<LibraryState>> Apply)>();
        void Group(string label)
        {
            var caption = Label(label, 12);
            caption.Opacity = .72;
            caption.Margin = new Thickness(0, 8, 0, 0);
            list.Children.Add(caption);
        }
        CheckBox Choice(string name, bool active, StackPanel? parent = null)
        {
            var box = new CheckBox { Content = Label(name), IsChecked = active, HorizontalAlignment = HorizontalAlignment.Stretch };
            (parent ?? list).Children.Add(box);
            return box;
        }
        CheckBox Local(string id, string name, List<string> order, StackPanel? parent = null)
        {
            var toggle = Choice(name, order.Contains(id), parent);
            toggle.Click += (_, _) =>
            {
                order.Remove(id);
                if (toggle.IsChecked == true) order.Add(id);
            };
            return toggle;
        }
        Group("プロジェクト");
        var projects = new StackPanel { Spacing = 4 };
        var status = InspectorNote("");
        var retry = new Button { Content = "読み直す", Visibility = If(owner.Host != null) };
        var search = new TextBox { PlaceholderText = "名前・パス・アバター・Unity の版" };
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(search, "固定するプロジェクトを絞り込む");
        list.Children.Add(LibraryPages.Line(search, retry));
        list.Children.Add(status);
        list.Children.Add(projects);
        bool closed = false;
        bool loaded = false;
        int unavailable = 0;
        void Filter()
        {
            var terms = new LibrarySearch(search.Text).Terms;
            foreach (var row in projects.Children.OfType<CheckBox>())
                row.Visibility = If(row.Tag is string index && terms.All(index.Contains));
            if (!loaded) return;
            bool empty = !projects.Children.OfType<CheckBox>().Any(box => box.Visibility == Visibility.Visible);
            status.Text = empty && terms.Length > 0 ? "該当するプロジェクトはありません。"
                : unavailable > 0 ? $"一覧にない固定先 {unavailable} 件は、再検出すると元の位置に戻ります。"
                : "表示できるプロジェクトはありません。";
            status.Visibility = If(empty || unavailable > 0);
        }
        search.TextChanged += (_, _) => Filter();
        retry.Click += async (_, _) => await LoadChoices();

        async Task LoadChoices()
        {
            loaded = false;
            retry.IsEnabled = false;
            status.Text = "プロジェクトを読み込んでいます…";
            status.Visibility = Visibility.Visible;
            var choices = workspace.State.Projects;
            if (owner.Host != null)
            {
                try
                {
                    await owner.Discovery.ReadAsync(() => Request("projects"));
                    if (owner != client || closed) return;
                    var latest = owner.Discovery.Latest;
                    if (latest == null) throw new InvalidOperationException();
                    choices = latest.Visible;
                    Navigation();
                }
                catch (Exception)
                {
                    if (owner != client || closed) return;
                    status.Text = "プロジェクトを確認できません。固定は保持しています。";
                    retry.IsEnabled = true;
                    return;
                }
            }
            projects.Children.Clear();
            unavailable = projectIds.Count(id => !choices.Any(p => p.Id == id));
            var hints = ProjectBrowseModel.FolderHints(choices);
            var avatars = workspace.State.Avatars.ToDictionary(a => a.Id);
            foreach (var project in choices)
            {
                var title = ProjectDiscovery.PinTitle(project, hints);
                var box = Local(project.Id, title, projectIds, projects);
                box.Tag = ProjectBrowseModel.Index(project, avatars);
                if (project.ProjectFolder.Length > 0) ToolTipService.SetToolTip(box, project.ProjectFolder);
            }
            retry.IsEnabled = loaded = true;
            Filter();
        }

        Group("アバター");
        foreach (var a in workspace.State.Avatars.Where(a => a.Owned)) Local(a.Id, a.Name, avatarIds);
        if (workspace.State.Sets.Any(s => !s.ReadOnly)) Group("マイセット");
        foreach (var set in workspace.State.Sets.Where(s => !s.ReadOnly))
            changes.Add((Choice(set.Name, set.Pinned), set.Pinned, () => client.PinAsync(set.Id)));
        Group("アセットのジャンル");
        var genres = owner.Host != null
            ? LibrarySearch.GenreLocations(workspace.State, false).Select(location => location.Genre)
            : workspace.State.Items.Select(a => a.Genre);
        foreach (var genre in genres.Concat(PinnedGenres).Distinct())
        {
            bool pinned = PinnedGenres.Contains(genre);
            var title = genre == "未分類" ? "ジャンル未設定" : genre;
            changes.Add((Choice(title, pinned), pinned, () => client.PinGenreAsync(genre)));
        }
        var dialog = Prompt("固定項目を編集", new ScrollViewer { MaxHeight = 380, Content = list }, "保存");
        dialog.Opened += async (_, _) => await LoadChoices();
        var accepted = await dialog.ShowAsync() == ContentDialogResult.Primary;
        closed = true;
        if (!accepted || owner != client || !TrySavePins(avatarIds, projectIds)) return;
        Navigation();
        foreach (var (box, wasPinned, apply) in changes)
            if (box.IsChecked != wasPinned && await Change(apply) == null) break;
    }
}
