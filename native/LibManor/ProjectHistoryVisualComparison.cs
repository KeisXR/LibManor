using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using System.Text.Json;
using Windows.Foundation;

namespace LibManor;

public sealed partial class MainPage
{
    private static FrameworkElement HistoryVisualImage(string? path, double height, string label)
    {
        var frame = new Border { Height = height, Background = BrowseControls.Ink(15), CornerRadius = new CornerRadius(6) };
        AutomationProperties.SetName(frame, label);
        void Unavailable()
        {
            var text = InspectorNote(string.IsNullOrEmpty(path) ? "画像なし" : "画像を読み込めません");
            text.TextAlignment = TextAlignment.Center;
            text.VerticalAlignment = VerticalAlignment.Center;
            frame.Child = text;
        }
        if (HistoryVisualDisplay.CacheImage(path, DesktopHost.TrialDirectory) is not { } uri)
        {
            Unavailable();
            return frame;
        }
        var image = new Image { Stretch = Stretch.Uniform };
        AutomationProperties.SetName(image, label);
        image.ImageFailed += (_, _) => Unavailable();
        image.Source = new BitmapImage { DecodePixelHeight = height < 160 ? (int)(height * 2) : 1440, UriSource = uri };
        frame.Child = image;
        return frame;
    }

    private sealed class VisualComparisonOptions
    {
        internal bool Overlay = true, Face;
        internal double Boundary = 50, Zoom = 100;
    }

    private static FrameworkElement HistoryVisualComparison(JsonElement data, VisualComparisonOptions options)
    {
        var body = new StackPanel { Spacing = 8 };
        var full = HistoryVisualDisplay.Images(data, false);
        var face = HistoryVisualDisplay.Images(data, true);
        var left = data.GetProperty("left");
        var right = data.GetProperty("right");
        bool hasFace = face.Left.Length + face.Right.Length > 0;
        bool close = hasFace && (options.Face || full.Left.Length + full.Right.Length == 0);
        var mode = new BrowseControls.Choices("比較モード", ["スライダー", "左右並列"], false, 0);
        var angle = new BrowseControls.Choices("表示アングル", ["全身", "顔アップ"], false, close ? 1 : 0);
        angle.Panel.Items[1].IsEnabled = hasFace;
        body.Children.Add(LibraryPages.Band(mode.Panel, angle.Panel, 420));
        var dates = BrowseControls.Line(BrowseControls.Star, BrowseControls.Star);
        dates.ColumnSpacing = 6;
        static TextBlock Caption(string side, JsonElement item)
        {
            string generation = item.TryGetProperty("generation", out var n) && n.ValueKind == JsonValueKind.Number &&
                n.TryGetInt64(out long id) ? $"世代 {id}" : "写真";
            return InspectorNote($"{side}　{generation}\n{HistoryTime(item.Text("capturedAt"))}");
        }
        BrowseControls.Place(dates, Caption("左", left), 0);
        BrowseControls.Place(dates, Caption("右", right), 1);
        body.Children.Add(dates);

        var stage = new Grid { Height = 290, Background = BrowseControls.Ink(16) };
        var split = new Slider { Minimum = 0, Maximum = 100, Value = options.Boundary, StepFrequency = 1, SmallChange = 1 };
        AutomationProperties.SetName(split, "比較スライダー");
        body.Children.Add(stage);
        body.Children.Add(split);
        var zoom = BrowseControls.Line(GridLength.Auto, BrowseControls.Star, GridLength.Auto);
        zoom.ColumnSpacing = 8;
        var scaleLabel = InspectorNote("100%");
        scaleLabel.VerticalAlignment = VerticalAlignment.Center;
        var scale = new Slider { Minimum = 100, Maximum = 400, Value = options.Zoom, StepFrequency = 10, SmallChange = 10 };
        AutomationProperties.SetName(scale, "左右の画像を連動して拡大");
        var reset = new Button { Content = "リセット" };
        BrowseControls.Place(zoom, scaleLabel, 0);
        BrowseControls.Place(zoom, scale, 1);
        BrowseControls.Place(zoom, reset, 2);
        body.Children.Add(zoom);
        var help = InspectorNote("");
        body.Children.Add(help);
        foreach (var warning in HistoryVisualDisplay.Lines(data, "warnings")) body.Children.Add(InspectorNote(warning));

        // Only the viewport is clipped. Both originals use the same transform and
        // stay in the tree while dragging, including during a resize.
        var frames = new List<(Grid Viewport, CompositeTransform Transform)>();
        var handle = new Border
        {
            HorizontalAlignment = HorizontalAlignment.Left, Width = 2,
            Background = (Brush)Application.Current.Resources["TextFillColorPrimaryBrush"],
            IsHitTestVisible = false
        };
        bool overlay = false;
        bool incomplete = false;
        double x = 0, y = 0;
        void Layout()
        {
            if (frames.Count != 2 || frames.Any(f => f.Viewport.ActualWidth <= 0)) return;
            double factor = scale.Value / 100;
            double width = frames[0].Viewport.ActualWidth;
            double boundary = width * split.Value / 100;
            x = Math.Clamp(x, -width * (factor - 1) / 2, width * (factor - 1) / 2);
            y = Math.Clamp(y, -stage.Height * (factor - 1) / 2, stage.Height * (factor - 1) / 2);
            for (int i = 0; i < 2; ++i)
            {
                var (viewport, transform) = frames[i];
                transform.ScaleX = transform.ScaleY = factor;
                transform.TranslateX = x;
                transform.TranslateY = y;
                double start = overlay && i == 1 ? boundary : 0;
                double end = overlay && i == 0 ? boundary : viewport.ActualWidth;
                viewport.Clip = new RectangleGeometry { Rect = new Rect(start, 0, Math.Max(0, end - start), stage.Height) };
            }
            handle.Margin = new Thickness(Math.Clamp(boundary - 1, 0, Math.Max(0, width - 2)), 0, 0, 0);
            scaleLabel.Text = $"{scale.Value:0}%";
            reset.IsEnabled = factor > 1;
        }
        void Draw()
        {
            var paths = close ? face : full;
            incomplete = paths.Left == "" || paths.Right == "";
            overlay = !incomplete && options.Overlay;
            stage.Children.Clear();
            stage.ColumnDefinitions.Clear();
            frames.Clear();
            stage.ColumnSpacing = overlay ? 0 : 6;
            if (!overlay)
            {
                stage.ColumnDefinitions.Add(new ColumnDefinition());
                stage.ColumnDefinitions.Add(new ColumnDefinition());
            }
            x = y = 0;
            void Add(string path, int index, string caption)
            {
                var visual = HistoryVisualImage(path, stage.Height, caption);
                var transform = new CompositeTransform();
                visual.RenderTransformOrigin = new Point(.5, .5);
                visual.RenderTransform = transform;
                var viewport = new Grid { Children = { visual } };
                // A mode change replaces both viewports without resizing the stage.
                // Clip after their new columns are actually measured.
                viewport.SizeChanged += (_, _) => Layout();
                frames.Add((viewport, transform));
                BrowseControls.Place(stage, viewport, overlay ? 0 : index);
            }
            Add(paths.Left, 0, close ? "左の顔アップ" : "左の全身");
            Add(paths.Right, 1, close ? "右の顔アップ" : "右の全身");
            if (overlay) stage.Children.Add(handle);
            split.Visibility = If(overlay);
            mode.Mark(overlay ? 0 : 1);
            mode.Panel.Items[0].IsEnabled = !incomplete;
            zoom.Visibility = If(paths.Left.Length + paths.Right.Length > 0);
            help.Text = incomplete ? "画像が揃っていないため、左右に分けて表示しています。" :
                overlay ? "画像をドラッグして境界を移動。左右並列では拡大した画像を一緒に動かせます。" :
                "拡大すると、左右の画像を同時にドラッグできます。";
            Layout();
        }
        uint? pointer = null;
        Point previous = default;
        void Drag(Point at)
        {
            if (overlay) split.Value = Math.Clamp(100 * at.X / Math.Max(1, stage.ActualWidth), 0, 100);
            else
            {
                x += at.X - previous.X;
                y += at.Y - previous.Y;
                Layout();
            }
            previous = at;
        }
        stage.PointerPressed += (_, e) =>
        {
            var at = e.GetCurrentPoint(stage);
            if (pointer != null || !at.Properties.IsLeftButtonPressed || (!overlay && scale.Value == 100)
                || !stage.CapturePointer(e.Pointer)) return;
            pointer = e.Pointer.PointerId;
            previous = at.Position;
            Drag(previous);
            e.Handled = true;
        };
        stage.PointerMoved += (_, e) =>
        {
            if (pointer == e.Pointer.PointerId) Drag(e.GetCurrentPoint(stage).Position);
        };
        void Release(object sender, PointerRoutedEventArgs e)
        {
            if (pointer != e.Pointer.PointerId) return;
            pointer = null;
            stage.ReleasePointerCapture(e.Pointer);
        }
        stage.PointerReleased += Release;
        stage.PointerCanceled += Release;
        stage.PointerCaptureLost += (_, _) => pointer = null;
        stage.DoubleTapped += (_, e) => { scale.Value = scale.Value > 100 ? 100 : 200; e.Handled = true; };
        stage.PointerWheelChanged += (_, e) =>
        {
            var wheel = e.GetCurrentPoint(stage).Properties.MouseWheelDelta;
            double next = Math.Clamp(scale.Value + Math.Sign(wheel) * 20, 100, 400);
            if (next == scale.Value) return;
            scale.Value = next;
            e.Handled = true;
        };
        stage.SizeChanged += (_, _) => Layout();
        scale.ValueChanged += (_, _) => { options.Zoom = scale.Value; Layout(); };
        split.ValueChanged += (_, _) => { options.Boundary = split.Value; Layout(); };
        reset.Click += (_, _) => scale.Value = 100;
        mode.Changed += n => { options.Overlay = n == 0; Draw(); };
        angle.Changed += n => { options.Face = close = n == 1; Draw(); };
        Draw();

        if (data.TryGetProperty("structuredDiff", out var changes) && changes.ValueKind == JsonValueKind.Object)
            VisualChanges(body, changes);
        return body;
    }

    private static void VisualChanges(StackPanel body, JsonElement changes)
    {
        body.Children.Add(InspectorHeading("設定の変更点", 16));
        foreach (var warning in HistoryVisualDisplay.Lines(changes, "unstructuredChanges"))
            body.Children.Add(InspectorNote(warning));
        if (changes.Text("incompleteReason") is { Length: > 0 } reason) body.Children.Add(InspectorNote(reason));

        void Section(string title, string name, string label, string path)
        {
            var items = changes.Rows(name);
            if (items.Length == 0) return;
            var list = new StackPanel { Spacing = 8 };
            var rows = new StackPanel { Spacing = 8 };
            list.Children.Add(rows);
            var more = new Button { Content = "続きを表示" };
            list.Children.Add(more);
            int index = 0;
            void Next()
            {
                int end = Math.Min(items.Length, index + 20);
                while (index < end)
                {
                    var item = items[index++];
                    string caption = item.Text(label) is { Length: > 0 } value ? value : item.Text(path);
                    string change = item.Text("change") switch
                    {
                        "added" => "追加", "removed" or "deleted" => "削除", _ => "変更"
                    };
                    rows.Children.Add(InspectorHeading($"{change}　{caption}"));
                    if (item.Text(path) is { Length: > 0 } source && source != caption)
                        rows.Children.Add(InspectorNote(source));
                    foreach (var line in HistoryVisualDisplay.Changes(item)) rows.Children.Add(Paragraph(line, 13));
                }
                more.Visibility = If(index < items.Length);
            }
            more.Click += (_, _) => Next();
            var group = new Expander
            {
                Header = $"{title}　{items.Length:N0} 件", Content = list,
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            group.Expanding += (_, _) => { if (index == 0) Next(); };
            body.Children.Add(group);
        }
        Section("マテリアル", "materials", "materialName", "materialPath");
        Section("テクスチャ", "textures", "name", "texturePath");
        Section("シェーダー", "shaders", "shaderName", "shaderName");
    }
}
