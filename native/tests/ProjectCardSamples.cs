#if LIBMANOR_TRIAL_SMOKE
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Windows.Foundation;
using static LibManor.BrowseControls;

namespace LibManor;

public sealed partial class MainPage
{
    private void ProjectCardSamples(MenuFlyout menu) =>
        ActionItem(menu, "プロジェクトカードの幅見本", async () =>
        {
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot, Title = "プロジェクトカードの幅見本", CloseButtonText = "閉じる",
                Content = new ScrollViewer
                {
                    Content = ProjectPages.CardSamples(), MaxHeight = 650,
                    HorizontalScrollMode = ScrollMode.Enabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto
                }
            };
            dialog.Resources["ContentDialogMaxWidth"] = 780d;
            await dialog.ShowAsync();
        });
}

internal static partial class ProjectPages
{
#if WINDOWS
    // Exercise the same measured groups in a constrained viewport. A switch
    // must be reachable over its icon and label, not just its outside margin.
    private static void AddToolbarSample(StackPanel page)
    {
        var kinds = new ProjectChoices("種類", ["すべて", "アバター", "ワールド"], 0, counts: [26, 19, 6]);
        var grouping = new ProjectChoices("まとめ方", ["更新順", "アバター別"], 0);
        var layout = new ProjectChoices("表示形式", ["リスト", "カード"], 1, icons: ["\uE8FD", "\uE80A"]);
        var toolbar = ProjectToolbar(kinds, grouping, layout);
        toolbar.HorizontalAlignment = HorizontalAlignment.Left;
        toolbar.Width = 680;
        var status = Text("切り替えを計測中…", 12);
        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        tools.Children.Add(Command("切り替え欄の幅を変更", () =>
            toolbar.Width = toolbar.Width switch { 680 => 440, 440 => 280, _ => 680 }));
        tools.Children.Add(status);
        page.Children.Add(tools);
        page.Children.Add(toolbar);
        void Measure()
        {
            if (!toolbar.IsLoaded) return;
            var buttons = new[] { kinds, grouping, layout }.SelectMany(group =>
                ((CommandStrip)(group.Panel is Border frame ? frame.Child : group.Panel))
                    .Children.OfType<RadioButton>()).ToArray();
            var bounds = buttons.Select(b => b.TransformToVisual(toolbar).TransformBounds(
                new Rect(0, 0, b.ActualWidth, b.ActualHeight))).ToArray();
            bool fits = bounds.Length == 7 && buttons.Count(b => b.IsChecked == true && b.IsTabStop) == 3;
            int hits = 0;
            for (int i = 0; i < buttons.Length; i++)
            {
                var r = bounds[i];
                fits &= r.Width > 0 && r.Height > 0 && r.Left >= -1 && r.Right <= toolbar.ActualWidth + 1 &&
                    r.Bottom <= toolbar.ActualHeight + 1 && !bounds.Take(i).Any(p =>
                        p.Right > r.Left + 1 && r.Right > p.Left + 1 && p.Bottom > r.Top + 1 && r.Bottom > p.Top + 1);
                foreach (var ratio in new[] { .22, .65 })
                {
                    var point = buttons[i].TransformToVisual(null).TransformPoint(new Point(r.Width * ratio, r.Height / 2));
                    if (HitRow(buttons[i], toolbar, point)) hits++;
                }
            }
            var lines = bounds.Select(r => Math.Round(r.Top / 10)).Distinct().Count();
            status.Text = $"幅 {toolbar.ActualWidth:0}　{lines} 段　操作位置 {hits}/14　" +
                (fits && hits == 14 ? "収まり良好" : "要確認");
        }
        void Queue() => toolbar.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
        {
            if (!toolbar.IsLoaded) return;
            toolbar.UpdateLayout();
            Measure();
        });
        toolbar.Loaded += (_, _) => Queue();
        toolbar.SizeChanged += (_, _) => Queue();
        foreach (var group in new[] { kinds, grouping, layout }) group.Changed += _ => Queue();
    }
#endif

    internal static FrameworkElement CardSamples()
    {
        const long large = 12345;
        var page = new StackPanel { Spacing = 8 };
        var cards = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 14 };
        var hover = new ProjectHover();
        hover.Attach(page, cards);
        var history = new HistoryLinks(new Lazy<Task<Dictionary<string, string>>>(() =>
            Task.FromResult(new Dictionary<string, string> { ["A"] = "記録中", ["B"] = "記録中" })), _ => false);

        (UnityProject Project, FrameworkElement Card, Func<string> Measure) Example(string id, double width)
        {
            var project = new UnityProject
            {
                Id = id, Name = $"幅の見本 {id}", State = "ok", Kind = "avatar", Source = "alcom",
                Version = "2022.3.22f1", Running = "open", InstalledCount = large
            };
            var launch = new Button { Content = "開いています", IsEnabled = false };
            Button? link = null;
            // Use the real entry, including the deferred history link and count subscription.
            // No live project, editor, file operation or registration is attached.
            var card = Entry(project, new(), true, [], false, launch, _ => { }, () => { }, _ => { },
                null, history, hover, null, (button, key) =>
                {
                    if (key.Tab == Section.Contents) link = button;
                }, out _);
            card.Width = width;
            card.VerticalAlignment = VerticalAlignment.Top;
            card.IsHitTestVisible = false;
            cards.Children.Add(card);

            Rect Bounds(FrameworkElement control) => control.TransformToVisual(card).TransformBounds(
                new Rect(0, 0, control.ActualWidth, control.ActualHeight));
            string Measure()
            {
                if (!card.IsLoaded || link is not { IsLoaded: true } installed ||
                    installed.Parent is not Grid shortcuts || launch.Parent is not Grid actions ||
                    shortcuts.Children.OfType<Button>().FirstOrDefault(b => b != installed) is not { } log ||
                    actions.Children.OfType<Button>().FirstOrDefault(b => b != launch) is not { } more ||
                    installed.Content is not Grid content || content.Children.Count != 2 ||
                    content.Children[0] is not TextBlock caption || content.Children[1] is not TextBlock count ||
                    count.ActualWidth <= 0 || log.ActualWidth <= 0 || !more.IsLoaded)
                    return $"{id}　計測待ち";
                // Measure the rendered control positions independently of CardFooter and Grid.Row.
                var h = Bounds(log);
                var i = Bounds(installed);
                var u = Bounds(launch);
                var m = Bounds(more);
                bool wrapped = u.Top >= i.Bottom - 1;
                bool fits = h.Right <= i.Left + 1 && (wrapped || i.Right <= u.Left + 1) && u.Right <= m.Left + 1 &&
                    Math.Abs(u.Top - m.Top) <= 2 && !caption.IsTextTrimmed && count.Text == $"{project.InstalledCount:N0}" &&
                    Math.Abs(card.ActualWidth - card.Width) <= 1 &&
                    Bounds(count).Right <= i.Right + 1 && new[] { h, i, u, m }.All(r => r.Width > 0 && r.Height > 0 &&
                        r.Left >= -1 && r.Right <= card.ActualWidth + 1 && r.Top >= -1 && r.Bottom <= card.ActualHeight + 1);
                return $"{id}　幅 {card.ActualWidth:0}　{(wrapped ? "2 段" : "1 段")}　{caption.Text} {count.Text}　" +
                    $"ボタン幅 {i.Width:0}　{(fits ? "収まり良好" : "要確認")}";
            }
            return (project, card, Measure);
        }

        var a = Example("A", 260);
        var b = Example("B", 408);
        var report = Text("計測待ち", 13);
        var status = Text("", 12);
        int changes = 0;
        bool queued = false;
        void Report()
        {
            if (!page.IsLoaded) return;
            page.UpdateLayout();
            var next = a.Measure() + "\n" + b.Measure();
            if (report.Text != next) report.Text = next;
            status.Text = $"操作 {changes} 回　指定 A {a.Card.Width:0} / B {b.Card.Width:0}　各 {a.Project.InstalledCount:N0} 件";
        }
        // The two widths swap without changing the overall page width. Measure
        // directly on each click and again after the footer's SizeChanged pass.
        void QueueReport()
        {
            if (queued || !page.IsLoaded) return;
            queued = page.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
            {
                queued = false;
                Report();
            });
        }
        void Changed()
        {
            changes++;
            Report();
            QueueReport();
        }
        var controls = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        controls.Children.Add(Command("幅を入れ替える", () =>
        {
            (a.Card.Width, b.Card.Width) = (b.Card.Width, a.Card.Width);
            Changed();
        }));
        controls.Children.Add(Command("件数を切り替える", () =>
        {
            a.Project.InstalledCount = b.Project.InstalledCount = a.Project.InstalledCount == large ? 7 : large;
            Changed();
        }));
        controls.Children.Add(status);
        page.Children.Add(controls);
        page.Children.Add(report);
#if WINDOWS
        AddToolbarSample(page);
#endif
        page.Children.Add(cards);
        page.Loaded += (_, _) => QueueReport();
        a.Card.SizeChanged += (_, _) => QueueReport();
        b.Card.SizeChanged += (_, _) => QueueReport();
        return page;
    }
}
#endif
