using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Input;
using Windows.System;
using Windows.UI.Core;

namespace LibManor;

internal static partial class LibraryPages
{
    // Rust owns the family, generic and category rules. Preserve its order,
    // and keep this query independent of the compatible-items toolbar.
    private static FrameworkElement OtherOutfitSection(MainPage.AvatarItemContext context, Position pos, ScrollViewer page)
    {
        const string title = "ほかの衣装";
        var slot = new Border();
        // The body files and the outfit list arrive independently. Remember
        // the offset inside this section, not a clamped page offset while the
        // asynchronously populated part is still missing.
        double? restore = pos.OtherOffset;
        page.PointerPressed += (_, _) => restore = null;
        page.PointerWheelChanged += (_, _) => restore = null;
        double SectionTop() => slot.TransformToVisual(page).TransformPoint(new Windows.Foundation.Point()).Y;
        page.ViewChanged += (_, _) =>
        {
            if (!page.IsLoaded || !slot.IsLoaded || restore.HasValue || slot.ActualHeight <= 0 ||
                slot.Child is not Expander { IsExpanded: true }) return;
            var y = SectionTop();
            pos.OtherOffset = y <= 1 && y + slot.ActualHeight > 0 ? Math.Max(0, -y) : null;
        };
        int revision = 0;
        async void Read()
        {
            int ticket = ++revision;
            bool Current() => slot.IsLoaded && ticket == revision;
            Asset[] candidates;
            try { candidates = await context.OtherOutfits(); }
            catch
            {
                if (Current()) slot.Child = Link("ほかの衣装を読み直す", Read);
                return;
            }
            if (!Current()) return;
            if (candidates.Length == 0) { slot.Child = null; return; }
            var section = new Expander
            {
                Header = $"{title}　{candidates.Length} 件", HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            section.Expanding += (_, _) =>
            {
                pos.ExpandedSections.Add(title);
                section.Content ??= OtherOutfitList(context, pos, candidates);
                if (section.IsLoaded)
                    section.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
            };
            section.Collapsed += (_, _) =>
            {
                if (!section.IsExpanded)
                {
                    pos.ExpandedSections.Remove(title);
                    pos.OtherOffset = restore = null;
                }
            };
            if (pos.ExpandedSections.Contains(title))
            {
                section.Content = OtherOutfitList(context, pos, candidates);
                section.IsExpanded = true;
            }
            if (section.IsExpanded && restore.HasValue && slot.Visibility == Visibility.Visible)
            {
                section.Loaded += (_, _) => section.DispatcherQueue.TryEnqueue(
                    Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
                    {
                        if (!Current() || !section.IsLoaded || restore is not double offset) return;
                        restore = null;
                        if (!section.IsExpanded || slot.Visibility != Visibility.Visible) return;
                        page.UpdateLayout();
                        var target = page.VerticalOffset + SectionTop() + offset;
                        page.ChangeView(null, Math.Clamp(target, 0, page.ScrollableHeight), null, true);
                    });
            }
            else restore = null;
            slot.Child = section;
        }
        slot.Loaded += (_, _) => { if (slot.Child == null) Read(); };
        slot.Unloaded += (_, _) => revision++;
        return slot;
    }

    private static FrameworkElement OtherOutfitList(MainPage.AvatarItemContext context, Position pos, Asset[] candidates)
    {
        const int batch = 30;
        var note = Text("このアバターや共通素体への対応が登録されていない衣装です。対応の有無は商品ページで確認してください。もちふぃった～などで調整する衣装の候補としても使えます。", 13, true);
        note.TextWrapping = TextWrapping.Wrap;
        var search = new TextBox { Text = pos.OtherQuery, PlaceholderText = "商品名・ショップ名・商品IDで検索" };
        AutomationProperties.SetName(search, "ほかの衣装を検索");
        var count = Text("", 13, true);
        var empty = Text("該当する衣装はありません。", 14, true);
        var rows = new StackPanel { Spacing = 7 };
        var more = new Button { Content = "さらに表示" };
        AutomationProperties.SetName(more, "ほかの衣装をさらに表示");
        var index = candidates.Select(a => (Item: a, Text: Workspace.Fold($"{a.Title}\n{a.Shop}\n{a.Id}"))).ToArray();
        Asset[] matches = [];
        void Append()
        {
            int limit = Math.Min(matches.Length, pos.OtherLimit);
            while (rows.Children.Count < limit) rows.Children.Add(context.OtherCard(matches[rows.Children.Count]));
            count.Text = $"{matches.Length} 件中 {limit} 件を表示";
            empty.Visibility = matches.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
            more.Visibility = matches.Length > limit ? Visibility.Visible : Visibility.Collapsed;
        }
        void Draw()
        {
            var terms = new LibrarySearch(pos.OtherQuery).Terms;
            matches = index.Where(a => terms.All(a.Text.Contains)).Select(a => a.Item).ToArray();
            rows.Children.Clear();
            Append();
        }
        search.WatchFilter(text =>
        {
            if (pos.OtherQuery == text) return;
            pos.OtherQuery = text;
            pos.OtherOffset = null;
            pos.OtherLimit = batch;
            Draw();
        });
        more.Click += (_, _) =>
        {
            int first = rows.Children.Count;
            pos.OtherLimit += batch;
            Append();
            if (first < rows.Children.Count)
                rows.Children[first].StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
        };
        Draw();
        var list = new StackPanel { Spacing = 8, Children = { note, search, count, empty, rows, more } };
        list.KeyDown += (_, e) =>
        {
            if (e.Handled || e.Key != VirtualKey.F ||
                (InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control) & CoreVirtualKeyStates.Down) == 0) return;
            search.Focus(FocusState.Keyboard);
            search.SelectAll();
            e.Handled = true;
        };
        return list;
    }
}
