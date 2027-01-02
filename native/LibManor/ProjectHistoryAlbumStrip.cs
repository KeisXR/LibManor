using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        private static FrameworkElement AlbumFilmstrip(JsonElement[] rows, int angle, Action<int> jump, out Action<int> highlight)
        {
            // The fixed pitch gives the scrollbar its full range immediately.
            // Only realize the viewport and one neighboring image on each side.
            const double pitch = 116;
            var strip = new Canvas { Width = pitch * rows.Length, Height = 116 };
            var scroll = new ScrollViewer
            {
                Content = strip, Height = 132,
                HorizontalScrollMode = ScrollMode.Enabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
                VerticalScrollMode = ScrollMode.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Disabled
            };
            AutomationProperties.SetName(scroll, "フィルムストリップ一覧");
            var visible = new Dictionary<int, Button>();
            int selected = -1;
            void Mark(int index, Button button)
            {
                bool active = selected == index;
                Highlight(button, active);
                button.IsTabStop = active;
                AutomationProperties.SetItemStatus(button, active ? "選択中" : "");
            }
            void Render()
            {
                if (scroll.ViewportWidth <= 0) return;
                int first = Math.Max(0, (int)Math.Floor(scroll.HorizontalOffset / pitch) - 1);
                int end = Math.Min(rows.Length, (int)Math.Ceiling((scroll.HorizontalOffset + scroll.ViewportWidth) / pitch) + 1);
                foreach (var index in visible.Keys.Where(i => i < first || i >= end).ToArray())
                {
                    strip.Children.Remove(visible[index]);
                    visible.Remove(index);
                }
                for (int i = first; i < end; ++i)
                {
                    if (visible.ContainsKey(i)) continue;
                    int index = i;
                    var button = AlbumThumbnail(rows[index], angle);
                    button.Click += (_, _) => jump(index);
                    Mark(index, button);
                    visible.Add(index, button);
                    Canvas.SetLeft(button, index * pitch + 3);
                    Canvas.SetTop(button, 2);
                    strip.Children.Add(button);
                }
            }
            void Reveal()
            {
                if (!scroll.IsLoaded || scroll.ViewportWidth <= 0 || selected < 0) return;
                double left = selected * pitch;
                double offset = scroll.HorizontalOffset;
                if (left < offset || left + pitch > offset + scroll.ViewportWidth)
                    scroll.ChangeView(Math.Clamp(left - (scroll.ViewportWidth - pitch) / 2, 0, scroll.ScrollableWidth),
                        null, null, true);
                Render();
            }
            // Scrolling previews the available dates. Only an explicit choice
            // changes the main photo, and never scroll the outer history page.
            scroll.ViewChanged += (_, _) => Render();
            scroll.Loaded += (_, _) => Reveal();
            scroll.SizeChanged += (_, _) => Reveal();
            highlight = index =>
            {
                int old = selected;
                selected = index;
                if (visible.TryGetValue(old, out var previous)) Mark(old, previous);
                if (visible.TryGetValue(index, out var current)) Mark(index, current);
                Reveal();
            };
            return scroll;
        }

        private static Button AlbumThumbnail(JsonElement item, int angle)
        {
            bool manual = item.Text("kind") == "manual_photo";
            bool empty = item.Flag("uncapturedPoint");
            bool face = !manual && angle == 1;
            string path = item.Text(face ? "faceCloseupThumbPath" : "fullBodyThumbPath");
            if (path == "") path = item.Text(face ? "fullBodyThumbPath" : "faceCloseupThumbPath");
            if (path == "") path = item.Text(face ? "faceCloseupPath" : "fullBodyPath");
            if (path == "") path = item.Text(face ? "fullBodyPath" : "faceCloseupPath");
            string flags = (empty ? "未撮影" : manual ? "写真" : "自動") +
                (item.Flag("starred") ? " ★" : "") + (item.Flag("protected") ? " 保護" : "");
            string date = HistoryTime(item.Text("capturedAt")).Split(' ')[0];
            string label = PhotoLabel(item) + "　" + flags;
            var body = new StackPanel { Spacing = 1 };
            body.Children.Add(HistoryVisualImage(empty ? "" : path, 58, label));
            body.Children.Add(InspectorNote(date));
            body.Children.Add(InspectorNote(flags));
            var button = new Button
            {
                Content = body, Width = 110, Height = 112, Padding = new(5, 3, 5, 3),
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            AutomationProperties.SetName(button, label + "　この時点へ");
            ToolTipService.SetToolTip(button, label);
            return button;
        }
    }
}
