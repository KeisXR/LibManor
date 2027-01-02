using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        private async Task OpenFullPhoto(JsonElement item)
        {
            string id = item.Text("visualId");
            if (!Active || id.Length == 0 || item.Flag("uncapturedPoint")) return;
            var paths = await Send("visualFullCache", new JsonObject { ["visualId"] = id, ["confirmed"] = true });
            if (!Active) return;
            if (id != paths.Text("visualId"))
                throw new InvalidOperationException("選んだ写真を確認できません。一覧を更新してください。");

            var full = paths.Text(item.Text("kind") == "manual_photo" ? "manualPath" : "fullBodyPath");
            var face = paths.Text("facePath");
            if (full.Length == 0 && face.Length == 0)
                throw new InvalidOperationException("この時点の写真は保存されていません。");

            var root = page.XamlRoot;
            var content = new StackPanel { Spacing = 12 };
            var viewport = new ScrollViewer
            {
                HorizontalScrollMode = ScrollMode.Enabled, VerticalScrollMode = ScrollMode.Enabled,
                HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
                ZoomMode = ZoomMode.Enabled, MinZoomFactor = 1, MaxZoomFactor = 4
            };
            var zoom = new Button { Content = "100 %" };
            var smaller = new Button { Content = "−" };
            var larger = new Button { Content = "＋" };
            AutomationProperties.SetName(smaller, "写真を縮小");
            AutomationProperties.SetName(larger, "写真を拡大");
            AutomationProperties.SetName(zoom, "全体を表示");
            ToolTipService.SetToolTip(zoom, "全体を表示");
            void Scale(float factor)
            {
                // Keep the visible centre still when zooming with buttons.
                float next = Math.Clamp(factor, 1f, 4f);
                double ratio = next / viewport.ZoomFactor;
                double Offset(double position, double extent) =>
                    Math.Max(0, (position + extent / 2) * ratio - extent / 2);
                viewport.ChangeView(Offset(viewport.HorizontalOffset, viewport.ViewportWidth),
                    Offset(viewport.VerticalOffset, viewport.ViewportHeight), next, true);
            }
            void UpdateZoom()
            {
                zoom.Content = $"{viewport.ZoomFactor * 100:0} %";
                smaller.IsEnabled = viewport.ZoomFactor > 1;
                larger.IsEnabled = viewport.ZoomFactor < 4;
            }
            viewport.ViewChanged += (_, _) => UpdateZoom();
            smaller.Click += (_, _) => Scale(viewport.ZoomFactor - .5f);
            larger.Click += (_, _) => Scale(viewport.ZoomFactor + .5f);
            zoom.Click += (_, _) => Scale(1);
            UpdateZoom();
            void Fit(XamlRoot sender, XamlRootChangedEventArgs? _)
            {
                // Leave room for the title, commands, margins and close button
                // so the dialog itself never needs to scroll at normal scale.
                content.Width = Math.Clamp(sender.Size.Width - 152, 252, 872);
                viewport.Height = Math.Clamp(sender.Size.Height - (content.Width < 420 ? 405 : 355), 140, 760);
                if (viewport.Content is FrameworkElement frame)
                {
                    frame.Width = content.Width;
                    frame.Height = viewport.Height;
                }
            }
            Fit(root, null);
            void Show(int angle)
            {
                bool close = angle == 1;
                var frame = HistoryVisualImage(close ? face : full, viewport.Height, PhotoLabel(item));
                frame.Width = content.Width;
                viewport.Content = frame;
                if (viewport.IsLoaded) viewport.ChangeView(0, 0, 1, true);
            }
            var tools = new CommandStrip { Spacing = 6 };
            tools.Children.Add(smaller);
            tools.Children.Add(zoom);
            tools.Children.Add(larger);
            int initial = full == "" || face != "" && photoAngle == 1 ? 1 : 0;
            FrameworkElement selector = full.Length > 0 && face.Length > 0
                ? LibraryPages.Choices("撮影アングル", ["全身", "顔アップ"], initial, Show)
                : InspectorNote(item.Text("kind") == "manual_photo" ? project.Name : initial == 1 ? "顔アップ" : "全身");
            content.Children.Add(LibraryPages.Band(selector, tools, 420));
            content.Children.Add(viewport);
            Show(initial);
            var dialog = new ContentDialog
            {
                Title = PhotoLabel(item), Content = content, CloseButtonText = "閉じる", XamlRoot = page.XamlRoot
            };
            dialog.Resources["ContentDialogMaxWidth"] = 936d;
            root.Changed += Fit;
            try { await dialog.ShowAsync(); }
            finally { root.Changed -= Fit; }
        }
    }
}
