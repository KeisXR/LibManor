using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // A BOOTH product can occur in multiple orders and variations. History
    // entries retain only these row and action keys, never controls or prices.
    private readonly record struct PurchaseRowKey(string Order, long Item = 0, string Product = "");
    private sealed record PurchaseFocus(PurchaseRowKey Row, string Action);

    private sealed class PurchaseNavigation
    {
        private readonly Dictionary<Button, PurchaseFocus> actions = new();
        private readonly List<Button> stops = new();
        private readonly OrderFilter filter;
        private readonly ScrollViewer page;
        private TextBox? search;
        private FilterInput? input;
        private int interaction;
        internal int Interaction => interaction;
        internal string? RenderedSearch;

        internal PurchaseNavigation(ScrollViewer page, OrderFilter filter)
        {
            this.page = page;
            this.filter = filter;
            page.PreviewKeyDown += Keys;
            page.AddHandler(UIElement.PointerPressedEvent,
                new PointerEventHandler((_, _) => interaction++), true);
            page.AddHandler(UIElement.PointerWheelChangedEvent,
                new PointerEventHandler((_, _) => interaction++), true);
            page.GotFocus += (_, e) =>
            {
                var button = Ancestor<Button>(e.OriginalSource as DependencyObject);
                filter.Focused = button?.FocusState == FocusState.Keyboard && actions.TryGetValue(button, out var spot)
                    ? spot : null;
            };
        }

        internal void Clear()
        {
            actions.Clear();
            stops.Clear();
            RenderedSearch = null;
            filter.Focused = null;
        }

        internal void Add(Button button, PurchaseRowKey key, string action, bool stop = false)
        {
            actions.Add(button, new(key, action));
            if (stop) stops.Add(button);
        }

        internal void BindSearch(TextBox box, FilterInput query, Func<Task> refresh)
        {
            search = box;
            input = query;
            const string help = "↓ で最初の注文へ移動、↑↓ で注文と明細を移動、Shift+F10 で操作、Ctrl+F で検索";
            ToolTipService.SetToolTip(box, help);
            AutomationProperties.SetHelpText(box, help);
            box.PreviewKeyDown += async (_, e) =>
            {
                if (e.Handled || e.Key != VirtualKey.Down || MultiKey() || Down(VirtualKey.Menu) ||
                    Down(VirtualKey.Shift) || query.Composing || box.Text != query.Text) return;
                e.Handled = true;
                int before = interaction;
                // A committed query may still be waiting for its debounce.
                // Invalidate that search before moving focus to the new rows.
                if (RenderedSearch != filter.Search) await refresh();
                if (interaction != before || !box.IsLoaded || box.FocusState == FocusState.Unfocused ||
                    query.Composing || box.Text != query.Text || RenderedSearch != query.Text.Trim()) return;
                if (stops.FirstOrDefault() is not { } first) return;
                // The host reply can precede Loaded on the newly inserted order.
                if (!first.IsLoaded) page.UpdateLayout();
                if (first.IsLoaded && interaction == before && box.FocusState != FocusState.Unfocused)
                    first.Focus(FocusState.Keyboard);
            };
        }

        private void Keys(object sender, KeyRoutedEventArgs e)
        {
            interaction++;
            if (e.Handled || input?.Composing == true || Down(VirtualKey.Menu) || Down(VirtualKey.Shift) ||
                e.OriginalSource is not DependencyObject source) return;
            // A keyboard invocation can navigate before WinUI reports the
            // final focus state to the parent ScrollViewer.
            if (!MultiKey() && e.Key is VirtualKey.Enter or VirtualKey.Space &&
                Ancestor<Button>(source) is { } pressed && actions.TryGetValue(pressed, out var invoked))
                filter.Focused = invoked;
            if (MultiKey())
            {
                if (e.Key != VirtualKey.F || search is not { IsLoaded: true } ||
                    Ancestor<TextBox>(source) is { } field && field != search || Ancestor<ComboBox>(source) != null) return;
                e.Handled = search.Focus(FocusState.Keyboard);
                if (e.Handled) search.SelectAll();
                return;
            }
            if (e.Key is not (VirtualKey.Up or VirtualKey.Down) ||
                Ancestor<Button>(source) is not { } button || !actions.TryGetValue(button, out var spot)) return;
            int index = stops.FindIndex(stop => actions[stop].Row == spot.Row);
            if (index < 0) return;
            int next = index + (e.Key == VirtualKey.Up ? -1 : 1);
            if (next < 0 && search is { IsLoaded: true }) e.Handled = search.Focus(FocusState.Keyboard);
            else if (next >= 0 && next < stops.Count) e.Handled = stops[next].Focus(FocusState.Keyboard);
        }

        internal void Restore(PurchaseFocus? saved, int before = 0)
        {
            if (saved == null || interaction != before || !page.IsLoaded) return;
            var original = actions.FirstOrDefault(entry => entry.Value == saved).Key;
            if (original == null) return;
            // An order at the top of the list has no saved scroll offset.
            // In that case there is no offset restore to force a layout pass,
            // and a queued callback alone may run before the new row loads.
            if (original.IsLoaded) QueueRestore();
            else original.Loaded += Ready;
            void Ready(object sender, RoutedEventArgs args)
            {
                original.Loaded -= Ready;
                QueueRestore();
            }
            void QueueRestore() => page.DispatcherQueue.TryEnqueue(() =>
            {
                if (interaction == before && page.IsLoaded && original.IsLoaded && original.IsEnabled &&
                    actions.TryGetValue(original, out var active) && active == saved)
                    original.Focus(FocusState.Keyboard);
            });
        }
    }
}
