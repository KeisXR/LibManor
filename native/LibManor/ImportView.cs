using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    // Keep the guide open through the first import, including the refresh that
    // replaces the page. A new visit chooses first/repeat from the saved count.
    private sealed class ImportView(Route owner, bool first)
    {
        public readonly Route Owner = owner;
        public bool First = first, Manage, Free, Full;
        public bool ExtractAfter = true, GuideAfterJson, Empty;
        public string JsonDetails = "";
        private LocalImportReceipt? localResult;
        public LocalImportReceipt? LocalResult
        {
            get => localResult;
            set
            {
                localResult = value;
                // Registering files rebuilds the page and its ScrollViewer.
                // Return to this receipt once, never on a later status poll.
                if (value != null && GuideAfterJson && !First && !Manage && Target == "")
                    Target = "import-existing-files";
            }
        }
        public int Step = 1;
        public int Filter;
        public string Query = "";
        public int ManagedLimit = 40;
        public string? ManagedProduct;
        public string Json = "", Url = "", LastJson = "", Target = "";
        public string LastWalk { get; private set; } = "";
        public bool WalkIncomplete { get; private set; }
        public int WalkRevision { get; private set; }
        public readonly HashSet<string> Expanded = [];

        public void RecordWalk(string receipt, bool incomplete)
        {
            LastWalk = receipt;
            WalkIncomplete = incomplete;
            WalkRevision++;
            Full = false;
            if (First) Step = incomplete ? 1 : 2;
        }

        public void Go(string key)
        {
            Target = key;
            Manage = key is "import-manage" or "import-exclusions" or "import-reclassify-all" or "import-other"
                or "import-json" or "import-thumbnails" or "import-pairing-code" or "import-extension-help";
            if (key != "" && key != "import-booth") First = false;
            if (key is "import-manage" or "import-exclusions") Expanded.Add("import-exclusions");
            if (key is "import-reclassify-all" or "import-json" or "import-extension-help") Expanded.Add(key);
            if (key == "import-free-product") Free = true;
            if (key == "import-full-confirm") Full = true;
        }
    }

    private ImportView? importView;
    private sealed record ImportPageContext(ScrollViewer Page, Func<Task> Back)
    {
        public string? Version;
        public bool OpenPairing, Reading;
    }

    private void LiveImport(ScrollViewer page, StackPanel fields, Func<Task> back)
    {
        fields.Tag = new ImportPageContext(page, back);
        fields.Spacing = 16;
        fields.Children.Add(BrowseControls.Text("インポート", 23));
        fields.Children.Add(BrowseControls.Text("読み込み状況を確認中", 13));
        fields.Loaded += (_, _) => { boothPanel = fields; RefreshBooth(); };
        fields.Unloaded += (_, _) =>
        {
            if (boothPanel == fields) boothPanel = null;
            if (route.Kind != Screen.Import) importView = null;
        };
    }

    private void DrawImport(StackPanel body, JsonElement status, int watched, int pending)
    {
        var context = (ImportPageContext)body.Tag;
        var work = ClassificationWork.Read(status);
        bool newVisit = importView == null || !ReferenceEquals(importView.Owner, route);
        if (newVisit)
        {
            importView = new ImportView(route, status.Number("products") == 0);
            importView.Go(route.Key == "import-classification" && !work.Pending ? "import-reclassify-all" : route.Key);
        }
        var view = importView!;
        if (context.OpenPairing)
        {
            context.OpenPairing = false;
            view.Go("import-pairing-code");
            context.Version = null;
        }
        view.Empty = status.Number("products") == 0;
        liveFolder = status.Text("folder");
        var info = status.GetProperty("integration");
        bool listening = status.Flag("listening");
        bool connected = listening && info.Flag("extensionBridgeConnected");
        bool paired = connected || info.Flag("paired");
        ShowBridge(connected, paired);
        string connection = !listening ? "受信停止中" : connected ? "拡張接続中" : paired ? "ペアリング済み" : "未接続";
        // A cancelled walk or a failed reply can leave the library entirely unchanged.
        var version = status.GetRawText() + "/" + watched + "/" + pending + "/" + checkingAssets + "/" + view.WalkRevision;
        if (context.Version == version) return; // keep focus and drafts during duplicate bridge events
        context.Version = version;

        void Draw(bool reset = false)
        {
            var offset = newVisit || reset ? 0 : context.Page.VerticalOffset;
            body.Children.Clear();
            var title = new StackPanel { Spacing = 3 };
            title.Children.Add(BrowseControls.Text("インポート", 23));
            var receipt = info.TryGetProperty("extensionImport", out var previous) ? previous : default;
            string when = ImportTime(receipt.Text("at"));
            title.Children.Add(BrowseControls.Text(view.First
                ? "初回のみ BOOTH の全商品を取り込みます。次回からは新しい商品だけを取り込めます。"
                : $"登録済み {status.Number("products"):N0} 商品" + (when == "" ? "" : $" ・最終更新 {when}"), 13));
            var contents = new StackPanel { Spacing = 16 };
            void Go(string key)
            {
                if (busy) return;
                view.First = false;
                view.Go(key);
                Draw(reset: true);
            }
            void Guide()
            {
                if (busy) return;
                view.First = true;
                view.Step = 1;
                view.Manage = false;
                Draw(reset: true);
            }
            void ShowTab()
            {
                contents.Children.Clear();
                if (view.Manage)
                {
                    ImportManagement(contents, view, status, connected, Guide, context.Back);
                    return;
                }
                if (status.Number("classificationCount") is > 0 and var count)
                    contents.Children.Add(ImportRow(BrowseControls.Text($"取得した商品が {count:N0} 件、分類を待っています。"),
                        Operation("分類を確認", ReviewClassification)));
                if (work.Pending)
                {
                    var show = ImportLink("未分類の商品を見る", () =>
                    {
                        view.Query = "";
                        view.Filter = 2;
                        Go("import-exclusions");
                    });
                    var classify = ClassificationButton(work.Action, work.Target);
                    ImportPrimary(classify);
                    var hint = ImportRow(BrowseControls.Text(work.Hint), work.Unclassified > 0
                        ? ImportButtons(show, classify) : ImportButtons(classify));
                    hint.Tag = "import-classification";
                    contents.Children.Add(hint);
                }
                if (view.First)
                    ImportFirst(contents, view, status, connection, connected, paired, Go);
                else
                {
                    ImportBooth(contents, view, status, connection, connected, paired, watched, pending, Go);
                    ImportLocalFiles(contents, status, Go, view);
                }
            }
            if (view.First)
                body.Children.Add(ImportRow(title, ImportLink("更新メニューへ切替", () => Go("")), 460));
            else
            {
                var tabs = new SelectorBar { VerticalAlignment = VerticalAlignment.Center };
                AutomationProperties.SetName(tabs, "インポートの表示");
                tabs.Items.Add(new SelectorBarItem { Text = "取り込み・更新" });
                tabs.Items.Add(new SelectorBarItem { Text = "管理・詳細" });
                tabs.SelectedItem = tabs.Items[view.Manage ? 1 : 0];
                tabs.SelectionChanged += (_, _) =>
                {
                    if (!tabs.IsLoaded || tabs.SelectedItem == null) return;
                    view.Manage = tabs.SelectedItem == tabs.Items[1];
                    ShowTab();
                    context.Page.ChangeView(null, 0, null, true);
                };
                body.Children.Add(ImportRow(title, tabs, 480));
            }
            body.Children.Add(contents);
            ShowTab();
            var target = view.Target;
            view.Target = "";
            var first = view.First;
            void Jump()
            {
                if (!body.IsLoaded || !contents.IsLoaded) return;
                context.Page.UpdateLayout();
                if (target == "" || first)
                {
                    if (reset || offset > 0) context.Page.ChangeView(null, offset, null, true);
                    return;
                }
                var anchor = ImportAnchor(contents, target);
                if (anchor == null) return;
                var y = anchor.TransformToVisual(body).TransformPoint(new Windows.Foundation.Point(0, 0)).Y;
                context.Page.ChangeView(null, Math.Max(0, y - 12), null, true);
            }
            if (contents.IsLoaded) DispatcherQueue.TryEnqueue(Jump);
            else contents.Loaded += (_, _) => DispatcherQueue.TryEnqueue(Jump);
        }
        Draw();
    }

    private static string ImportTime(string text) =>
        DateTimeOffset.TryParse(text, out var time) ? time.ToLocalTime().ToString("yyyy/MM/dd H:mm") : "";

    private static FrameworkElement? ImportAnchor(FrameworkElement item, string key)
    {
        if (item.Tag as string == key) return item;
        if (item is Microsoft.UI.Xaml.Controls.Panel container)
            foreach (var child in container.Children.OfType<FrameworkElement>())
                if (ImportAnchor(child, key) is { } match) return match;
        if (item is Border { Child: FrameworkElement inner }) return ImportAnchor(inner, key);
        return null;
    }

    private static Brush ImportBrush(string key) => (Brush)Application.Current.Resources[key];

    private static StackPanel ImportCard(StackPanel parent, string key)
    {
        var content = new StackPanel { Spacing = 12 };
        parent.Children.Add(new Border
        {
            Tag = key, BorderBrush = ImportBrush("RuleBrush"), BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(10), Padding = new Thickness(16), Child = content
        });
        return content;
    }

    private static Border ImportDivider() => new() { Background = ImportBrush("RuleBrush"), Height = 1 };

    // Stack actions below their labels when the right panel leaves little room.
    private static Grid ImportRow(FrameworkElement label, FrameworkElement action, int minWidth = 520) =>
        LibraryPages.Band(label, action, minWidth);

    private static StackPanel ImportButtons(params Button[] actions)
    {
        var panel = LiveLine(actions);
        panel.HorizontalAlignment = HorizontalAlignment.Stretch;
        double needed = 0;
        panel.SizeChanged += (_, e) =>
        {
            // The second column of a wide Band measures to its contents.
            // Only wrap for a constrained full-width row.
            if (panel.Orientation == Orientation.Horizontal)
                needed = actions.Sum(b => b.DesiredSize.Width) + panel.Spacing * (actions.Length - 1);
            bool auto = panel.Parent is Grid && Grid.GetColumnSpan(panel) == 1;
            panel.Orientation = !auto && e.NewSize.Width + 1 < needed ? Orientation.Vertical : Orientation.Horizontal;
        };
        return panel;
    }

    private Button ImportLink(string label, Action run)
    {
        var link = LiveButton(label, run);
        link.Style = (Style)Resources["Quiet"];
        return link;
    }

    private static Button ImportPrimary(Button action)
    {
        action.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
        return action;
    }

    private static Expander ImportDisclosure(ImportView view, string key, string header, FrameworkElement contents)
    {
        var section = new Expander
        {
            Header = header, Content = contents, IsExpanded = view.Expanded.Contains(key), Tag = key,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        section.Expanding += (_, _) => view.Expanded.Add(key);
        section.Collapsed += (_, _) => view.Expanded.Remove(key);
        return section;
    }
}
