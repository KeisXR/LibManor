using System.Runtime.CompilerServices;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.System;
using Windows.UI.Core;
using static LibManor.BrowseControls;

namespace LibManor;

// ProjectsPage の一覧と ProjectDetailPage のうち、ローカルのカタログから確認できる情報。
internal static partial class ProjectPages
{
    private static CommandStrip ProjectToolbar(ProjectChoices kindsBar, ProjectChoices groupBar, ProjectChoices layoutBar)
    {
        var controls = new CommandStrip { Spacing = 8, SeparateLast = true };
        var switches = new CommandStrip { Spacing = 8 };
        switches.Children.Add(groupBar.Panel);
        switches.Children.Add(layoutBar.Panel);
        controls.Children.Add(kindsBar.Panel);
        controls.Children.Add(switches);
        return controls;
    }

    internal enum Section { Actions, Avatars, Saved, Contents, Manage, History, Row, Hidden, EditorHint, IndexProgress, SourceActions }
    internal sealed record HiddenInfo(UnityProject Project, (string Id, string Name)[] Avatars,
        Action Restore, Action? RevealFolder, Action<MenuFlyout> AddCopyCommands, Func<FrameworkElement> Contents,
        Action? Remove)
    {
        public string AvatarNames => string.Join("、", Avatars.Select(a => a.Name));
    }

    // The assets shortcut and each avatar chip are independent links in ProjectsPage.
    // Remember their identity across navigation, never the old page's controls.
    private readonly record struct RowLink(string ProjectId, Section Tab, string? AvatarId = null);

    private sealed class Options
    {
        public string Query = "";
        public int Kind;
        public bool Group, Cards, ShowHidden;
        public double Offset;
        public (string Id, double Fraction)? Anchor;
        public int Revision;
        public string? Project, Avatar, Focus;
        public RowLink? FocusLink;
        public Action<Action>? RefreshSearch;
        public (FocusState Focus, int Start, int Length)? SearchSelection;
        public Section Tab = Section.Avatars;
        public readonly ProjectHover Hover = new();
    }

    private static readonly ConditionalWeakTable<object, Options> Views = new();

    internal static void RefreshList(object context, Action refresh)
    {
        if (Views.TryGetValue(context, out var view) && view.RefreshSearch is { } update) update(refresh);
        else refresh();
    }

    internal static Section CurrentTab(object context, string id) =>
        Views.TryGetValue(context, out var view) && view.Project == id ? view.Tab : Section.Avatars;

    internal static void RestoreTab(object context, string id, Section tab)
    {
        var view = Views.GetValue(context, _ => new Options());
        if (view.Project != id) view.Avatar = null;
        view.Project = id;
        view.Tab = tab;
    }

    public static FrameworkElement Browse(LibraryState state, string? projectId, Action<string> open,
        Action back, Action<Avatar> openAvatar, Action<UnityProject> pin, Func<UnityProject, bool> pinned,
        bool? cards = null, Action<bool>? saveCards = null, Func<UnityProject?, Section, FrameworkElement>? tools = null,
        object? context = null, Action? rememberStep = null, Action<UnityProject, Avatar>? unlink = null,
        HistoryLinks? history = null, Action? historyBack = null)
    {
        var avatars = state.Avatars.ToDictionary(a => a.Id);
        // Resolve names before grouping or filtering. Hidden registrations
        // must not influence the caption of a visible project.
        var folderHints = ProjectBrowseModel.FolderHints(state.Projects);
        // Live detection replaces the snapshot but keeps the same library client.
        var view = Views.GetValue(context ?? state, _ => new Options());
        int revision = ++view.Revision;
        if (cards.HasValue) view.Cards = cards.Value;
        var header = new StackPanel { Spacing = 12, Margin = new Thickness(3, 0, 12, 0) };
        var body = new StackPanel { Spacing = 10, Margin = new Thickness(3, 3, 12, 18) };
        var scroller = new ScrollViewer
        {
            Content = body, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalContentAlignment = HorizontalAlignment.Stretch, HorizontalScrollMode = ScrollMode.Disabled
        };
        var root = new Grid { RowSpacing = 14 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = Star });
        // Routes captures the first ScrollViewer for back/forward. Insert the
        // body before the header even though the latter occupies the first row.
        Place(root, scroller, 0, 1);
        var headerScroll = new ScrollViewer
        {
            Content = header, VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalContentAlignment = HorizontalAlignment.Stretch, HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        AutomationProperties.SetName(headerScroll, "プロジェクトの操作");
        root.Children.Add(headerScroll);
        root.SizeChanged += (_, e) =>
        {
            // Reserve a two-line row when possible. On very short windows the
            // two independent viewports share the available height instead.
            double available = Math.Max(0, e.NewSize.Height - root.RowSpacing);
            headerScroll.MaxHeight = available - Math.Min(128, available * .6);
        };
        if (!string.IsNullOrEmpty(projectId))
        {
            var selected = state.Projects.FirstOrDefault(p => p.Id == projectId);
            if (selected == null && view.ShowHidden && view.Project == projectId &&
                tools?.Invoke(null, Section.Hidden).Tag is List<HiddenInfo> revealed &&
                revealed.Where(row => row.Project.Id == projectId).ToArray() is [var inspection] &&
                inspection.Project.State == "ok")
            {
                // A hidden registration must never acquire the normal detail actions.
                Detail(header, body, view, inspection.Project, null, avatars, back, openAvatar,
                    pin, pinned, null, rememberStep, null, inspection);
                return root;
            }
            Detail(header, body, view, selected, selected == null ? null : folderHints.GetValueOrDefault(selected),
                avatars, back, openAvatar, pin, pinned, tools, rememberStep, unlink, historyBack: historyBack);
            return root;
        }

        view.Hover.Attach(root, body);
        var title = Line(Star, GridLength.Auto);
        title.Children.Add(Text("プロジェクト", 20));
        if (state.Sample) Place(title, Text("見本", 12), 1);
        header.Children.Add(tools == null ? title : LibraryPages.Band(title, tools(null, Section.Actions), 486));
        if (tools != null) header.Children.Add(tools(null, Section.IndexProgress));
        var hidden = tools?.Invoke(null, Section.Hidden).Tag as List<HiddenInfo> ?? [];
        // A refreshed host listing may arrive before the visible page is
        // replaced. Never bind two different actions to one project id.
        var occupied = state.Projects.Select(p => p.Id).ToHashSet(StringComparer.Ordinal);
        var hiddenByProject = hidden.Where(info => info.Project.Id.Length > 0 && occupied.Add(info.Project.Id))
            .ToDictionary(info => info.Project);
        var hiddenIds = hiddenByProject.Keys.Select(p => p.Id).ToHashSet(StringComparer.Ordinal);
        int hiddenCount = hiddenByProject.Count;
        var source = tools != null && context is LibraryClient client ? client.Discovery.SourceFor(state.Projects) : null;
        void ShowSource(ProjectListSource origin)
        {
            // Keep manual registrations in view. A search with no matches (or
            // only hidden rows) still has the add/reload commands in the header.
            bool empty = state.Projects.Length == 0 && hiddenCount == 0;
            const string missing = "ALCOM / VCC の一覧が見つかりません。";
            const string addHint = "「フォルダを選んで追加」で個別に登録できます。";
            var path = string.IsNullOrWhiteSpace(origin.Path) ? "（不明）" : origin.Path;
            var prefix = origin.Found ? "ALCOM / VCC の一覧　" : empty ? "確認した場所　" : "";
            var location = Text(prefix + path, 12);
            location.IsTextSelectionEnabled = true;
            if (!origin.Found && !empty)
            {
                var details = new StackPanel { Spacing = 8, MaxWidth = 360 };
                details.Children.Add(Text("確認した場所", 14));
                details.Children.Add(location);
                details.Children.Add(Text(addHint, 12));
                var show = new Button
                {
                    Content = "確認した場所", Padding = new Thickness(8, 3, 8, 3),
                    Style = (Style)Application.Current.Resources["ProjectActionStyle"],
                    Flyout = new Flyout { Content = details }
                };
                AutomationProperties.SetHelpText(show, "ALCOM / VCC の一覧を探した場所を表示します。");
                var notice = Line(Star, GridLength.Auto);
                notice.HorizontalAlignment = HorizontalAlignment.Left;
                Place(notice, Text(missing, 12), 0);
                Place(notice, show, 1);
                body.Children.Add(notice);
                return;
            }
            if (!origin.Found) body.Children.Add(Text(missing + addHint));
            body.Children.Add(location);
            if (tools != null && empty)
                body.Children.Add(tools(null, Section.SourceActions));
        }
        var resume = view.SearchSelection;
        if (state.Projects.Length == 0 && hiddenCount == 0 && resume == null)
        {
            if (source != null)
            {
                if (source.Found)
                    body.Children.Add(Text("ALCOM / VCC にプロジェクトがありません。「フォルダを選んで追加」で個別に登録できます。", 16));
                ShowSource(source);
                return root;
            }
            body.Children.Add(Text("このライブラリに表示できるプロジェクトはありません。", 16));
            body.Children.Add(Text(tools == null ? "2.x のコピーまたは「インポート」の連携ライブラリでプロジェクトを確認できます。" : "「読み直す」で ALCOM / VCC を確認するか、「フォルダを選んで追加」から登録できます。", 13));
            return root;
        }

        if (tools?.Invoke(null, Section.EditorHint) is { Visibility: Visibility.Visible } hint)
            header.Children.Add(hint);
        // Keep the body first in the visual tree for Routes.Scroller, but
        // reach the filters before the results in the local tab sequence.
        headerScroll.TabIndex = 0;
        scroller.TabIndex = 1;
        headerScroll.IsTabStop = scroller.IsTabStop = false;
        var search = new TextBox { PlaceholderText = "名前・パス・アバター・Unity の版で絞り込む", Text = view.Query,
            Style = (Style)Application.Current.Resources["SearchField"], Height = 32, VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(search, "プロジェクトを絞り込む");
        AutomationProperties.SetHelpText(search, "↓ で一覧へ移動し、Shift+F10 でプロジェクトの操作を開きます。該当なしの場合は絞り込みの解除や非表示の確認に移動します。Esc で検索語を消去します。");
        var allProjects = state.Projects.Concat(hiddenByProject.Keys).ToArray();
        var hasDates = allProjects.Any(p => p.Modified > 0);
        UnityProject[] Shown() => view.ShowHidden ? allProjects : state.Projects;
        var kinds = tools != null || state.Projects.Any(p => p.Kind is "avatar" or "world")
            ? new[] { "", "avatar", "world" } : new[] { "", "linked", "unlinked" };
        bool Matches(UnityProject project, int filter) => kinds[filter] switch
        {
            "" => true,
            "linked" => project.AvatarIds.Length > 0,
            "unlinked" => project.AvatarIds.Length == 0,
            var kind => project.Kind == kind
        };
        var kindLabels = kinds.Select(kind => kind switch
        {
            "avatar" => "アバター", "world" => "ワールド", "linked" => "連携あり",
            "unlinked" => "未設定", _ => "すべて"
        }).ToArray();
        int[] KindCounts() => kinds.Select((_, i) => Shown().Count(p => Matches(p, i))).ToArray();
        var targets = new List<(string Id, FrameworkElement Entry, Button Button)>();
        Button? emptyTarget = null;
        var links = new Dictionary<RowLink, Button>();
        Button? LinkFor(string? id) => view.FocusLink is { } link && link.ProjectId == id
            ? links.GetValueOrDefault(link) : null;
        var rowStarts = new List<int>();
        int columns = 1, generation = 0, preferredColumn = -1, lastVertical = -1;
        int searchColumn = 0;
        bool composing = false;
        static bool Pressed(VirtualKey key) =>
            (InputKeyboardSource.GetKeyStateForCurrentThread(key) & CoreVirtualKeyStates.Down) != 0;
        static bool Modified() => Pressed(VirtualKey.Control) || Pressed(VirtualKey.Shift) ||
            Pressed(VirtualKey.Menu) || Pressed(VirtualKey.LeftWindows) || Pressed(VirtualKey.RightWindows);
        ToggleSwitch? reveal = null;
        var searchIndex = allProjects.ToDictionary(p => p.Id, p => ProjectBrowseModel.Index(p, avatars) +
            (hiddenByProject.TryGetValue(p, out var info) ? "\n" + Workspace.Fold(info.AvatarNames) : ""));
        var kindsBar = new ProjectChoices("プロジェクトの種類", kindLabels, view.Kind, counts: KindCounts());
        kindsBar.Changed += value => { if (view.Kind != value) { view.Kind = value; Change(); } };
        var groupBar = new ProjectChoices("表示のまとめ方", [hasDates || tools != null ? "更新順" : "名前順", "アバター別"],
            view.Group ? 1 : 0, value =>
            {
                if (view.Group == (value == 1)) return;
                var anchor = CaptureAnchor();
                view.Group = value == 1;
                Reflow(anchor);
            });
        var layoutBar = new ProjectChoices("表示形式", ["リスト", "カード"], view.Cards ? 1 : 0,
            value =>
            {
                if (view.Cards == (value == 1)) return;
                var anchor = CaptureAnchor();
                view.Cards = value == 1;
                saveCards?.Invoke(view.Cards);
                Reflow(anchor);
            }, ["\uE8FD", "\uE80A"]);
        header.Children.Add(ProjectToolbar(kindsBar, groupBar, layoutBar));
        if (hiddenCount == 0) header.Children.Add(search);
        else
        {
            string caption = $"隠したものも表示　{hiddenCount}";
            reveal = new ToggleSwitch { OnContent = caption, OffContent = caption, IsOn = view.ShowHidden };
            AutomationProperties.SetName(reveal, caption);
            reveal.Toggled += (_, _) =>
            {
                view.ShowHidden = reveal.IsOn;
                // A hidden row may disappear. Anchor to a surviving neighbour
                // before replacing the grid, even if that row has the focus.
                var anchor = CaptureAnchor();
                if (!view.ShowHidden && view.Focus is string focus && hiddenIds.Contains(focus))
                {
                    view.Focus = null;
                    view.FocusLink = null;
                }
                kindsBar.UpdateCounts(KindCounts());
                Reflow(anchor);
            };
            header.Children.Add(LibraryPages.Band(search, reveal, 440));
        }

        void Arrange(double width)
        {
            var next = Math.Max(1, (int)((width - 15 + 12) / (260 + 12)));
            if (next == columns) return;
            columns = next;
            if (view.Cards) Reflow(CaptureAnchor());
        }

        // Raw offsets no longer point to the same project after a column or
        // group change. Measure the whole project, not a button that moves
        // below the thumbnail when switching from a list to cards.
        (string? Id, double Fraction, bool Focus) CaptureAnchor()
        {
            (string? Id, double Fraction, bool Focus) anchor = default;
            if (!root.IsLoaded || scroller.ViewportHeight <= 0) return anchor;
            foreach (var (id, item, button) in targets)
            {
                if (!item.IsLoaded || item.ActualHeight <= 0) continue;
                var y = item.TransformToVisual(scroller).TransformPoint(default).Y;
                if (y >= scroller.ViewportHeight) break;
                if (y + item.ActualHeight <= 0 || (!view.ShowHidden && hiddenIds.Contains(id))) continue;
                bool focused = button.FocusState != FocusState.Unfocused ||
                    (LinkFor(id) is { } link && link.FocusState != FocusState.Unfocused);
                if (id == view.Focus && !focused && y >= 0 && y + item.ActualHeight <= scroller.ViewportHeight)
                    anchor = (id, y / Math.Max(1, scroller.ViewportHeight - item.ActualHeight), false);
                if (!focused && anchor.Id != null && (anchor.Fraction >= 0 || y < 0)) continue;
                anchor = (id, y / Math.Max(1, scroller.ViewportHeight - item.ActualHeight), focused);
                if (focused) break;
            }
            if (!anchor.Focus && scroller.VerticalOffset <= 1) return default;
            return anchor;
        }

        void Reflow((string? Id, double Fraction, bool Focus) anchor)
        {
            bool atTop = scroller.IsLoaded && scroller.VerticalOffset <= 1;
            Draw();
            if (anchor.Id != null) Restore(anchor.Id, Math.Clamp(anchor.Fraction, 0, 1), anchor.Focus, atTop);
            else if (atTop) scroller.ChangeView(null, 0, null, true);
        }

        void Restore(string? id, double? fraction, bool focus, bool atTop = false)
        {
            int ticket = generation;
            var saved = view.Offset;
            root.DispatcherQueue.TryEnqueue(() =>
            {
                if (!root.IsLoaded || revision != view.Revision || ticket != generation) return;
                scroller.UpdateLayout();
                var (_, item, button) = targets.FirstOrDefault(t => t.Id == id);
                double offset = atTop ? 0 : saved;
                if (!atTop && item != null && fraction.HasValue)
                {
                    var y = item.TransformToVisual(scroller).TransformPoint(default).Y;
                    offset = scroller.VerticalOffset + y - fraction.Value * Math.Max(0, scroller.ViewportHeight - item.ActualHeight);
                }
                if (focus && button != null)
                {
                    // If the shortcut disappeared, fall back to details or the menu.
                    // Never fall through to launch, unlink or unhide.
                    var link = LinkFor(id);
                    if (link == null || !link.Focus(FocusState.Keyboard)) button.Focus(FocusState.Keyboard);
                }
                scroller.ChangeView(null, Math.Clamp(offset, 0, scroller.ScrollableHeight), null, true);
                // A reflow can leave the same pixel offset and emit no ViewChanged.
                SaveAnchor();
            });
        }

        // Discovery and a live reload replace all the row objects. Keep only
        // the project id and where it was in the viewport, never a control.
        void SaveAnchor()
        {
            if (revision != view.Revision || !scroller.IsLoaded) return;
            var anchor = CaptureAnchor();
            view.Anchor = anchor.Id != null && scroller.VerticalOffset > 1
                ? (anchor.Id, Math.Clamp(anchor.Fraction, 0, 1)) : null;
        }

        void Remember(string id, Section? section = null)
        {
            view.Offset = scroller.VerticalOffset;
            view.Focus = view.Project = id;
            view.FocusLink = section == Section.Contents ? new RowLink(id, Section.Contents) : null;
            SaveAnchor();
        }

        void Change(bool animate = true)
        {
            view.Offset = 0;
            view.Anchor = null;
            view.Focus = view.Project = null;
            view.FocusLink = null;
            Draw();
            scroller.ChangeView(null, 0, null, true);
            if (animate) Motion.Enter(body);
        }

        void Draw()
        {
            generation++;
            searchColumn = 0;
            emptyTarget = null;
            preferredColumn = lastVertical = -1;
            targets.Clear();
            links.Clear();
            rowStarts.Clear();
            body.Children.Clear();
            var terms = new LibrarySearch(view.Query).Terms;
            var filtered = Shown().Where(p => Matches(p, view.Kind) && terms.All(searchIndex[p.Id].Contains));
            var groups = ProjectBrowseModel.Groups(filtered, avatars, view.Group, hasDates);
            if (source is { Found: false }) ShowSource(source);
            foreach (var group in groups)
            {
                if (group.Title.Length > 0)
                {
                    var heading = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
                    heading.Children.Add(Matched(group.Title, terms, 16));
                    heading.Children.Add(Text($"{group.Items.Length} 件", 12));
                    heading.Margin = new Thickness(0, targets.Count == 0 ? 0 : 14, 0, 0);
                    body.Children.Add(heading);
                }
                Render(group.Items, terms);
            }
            if (targets.Count == 0)
            {
                body.Children.Add(Text("当てはまるプロジェクトはありません。"));
                var actions = new CommandStrip { Spacing = 8 };
                int ticket = generation;
                bool Current() => revision == view.Revision && ticket == generation && !composing && search.Text == view.Query;
                void AddEmptyAction(string name, Action run)
                {
                    var button = Command(name, () => { if (Current()) run(); });
                    emptyTarget ??= button;
                    AutomationProperties.SetHelpText(button, "↑ で検索欄に戻ります。");
                    button.PreviewKeyDown += (_, e) =>
                    {
                        if (e.Handled || e.Key != VirtualKey.Up || Modified() || !Current()) return;
                        e.Handled = search.Focus(FocusState.Keyboard);
                    };
                    actions.Children.Add(button);
                }
                if (view.Query.Length > 0 || view.Kind != 0)
                    AddEmptyAction("絞り込みを解除", () =>
                    {
                        view.Kind = 0;
                        kindsBar.Mark(0);
                        view.Query = "";
                        search.Text = "";
                        Change();
                        search.Focus(FocusState.Keyboard);
                    });
                if (reveal is { IsOn: false } toggle)
                    AddEmptyAction($"隠したものも表示　{hiddenCount}", () =>
                    {
                        toggle.IsOn = true;
                        search.Focus(FocusState.Keyboard);
                    });
                body.Children.Add(actions);
            }
            if (source is { Found: true }) ShowSource(source);
        }

        void Render(IEnumerable<UnityProject> projects, string[] terms)
        {
            var grid = new Grid { ColumnSpacing = 12, RowSpacing = view.Cards ? 12 : 8 };
            var width = view.Cards ? columns : 1;
            for (var i = 0; i < width; ++i) grid.ColumnDefinitions.Add(new ColumnDefinition { Width = Star });
            var n = 0;
            foreach (var project in projects)
            {
                int ticket = generation;
                void RegisterLink(Button target, RowLink identity)
                {
                    links[identity] = target;
                    target.GotFocus += (_, _) =>
                    {
                        if (revision != view.Revision || ticket != generation) return;
                        view.Focus = project.Id;
                        view.FocusLink = identity;
                        SaveAnchor();
                    };
                }
                void FollowAvatar(Avatar avatar)
                {
                    view.Offset = scroller.VerticalOffset;
                    view.Focus = project.Id;
                    view.FocusLink = new RowLink(project.Id, Section.Avatars, avatar.Id);
                    SaveAnchor();
                    openAvatar(avatar);
                }
                void Inspect(Section section)
                {
                    Remember(project.Id, section);
                    view.Tab = section;
                    open(project.Id);
                }
                Button button;
                var entry = hiddenByProject.TryGetValue(project, out var hiddenRow)
                    ? HiddenEntry(hiddenRow, avatars, view.Cards, terms, FollowAvatar, Inspect,
                        view.Hover, RegisterLink, out button)
                    : Entry(project, avatars, view.Cards, terms, pinned(project), tools?.Invoke(project, Section.Row) as Button,
                        Inspect, () => { Remember(project.Id); pin(project); }, FollowAvatar,
                        unlink == null ? null : avatar => { Remember(project.Id); unlink(project, avatar); },
                        history, view.Hover, folderHints.GetValueOrDefault(project), RegisterLink, out button);
                if (n % width == 0)
                {
                    rowStarts.Add(targets.Count);
                    grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                }
                Place(grid, entry, n % width, n / width);
                ++n;
                var position = targets.Count;
                targets.Add((project.Id, entry, button));
                // Like ProjectsPage's entryMenuProps, anchor the context menu
                // to the row even when a child action has focus. Using the ⋯
                // button as Target would select its separate overflow order.
                if (entry.ContextFlyout is MenuFlyout menu)
                {
                    entry.PreviewKeyDown += (_, e) =>
                    {
                        if (e.Handled || (e.Key != VirtualKey.Application &&
                            !(e.Key == VirtualKey.F10 && Pressed(VirtualKey.Shift))) ||
                            Pressed(VirtualKey.Control) || Pressed(VirtualKey.Menu) ||
                            Pressed(VirtualKey.LeftWindows) || Pressed(VirtualKey.RightWindows)) return;
                        e.Handled = true;
                        if (!entry.IsLoaded || menu.IsOpen || composing || search.Text != view.Query ||
                            revision != view.Revision || ticket != generation ||
                            position >= targets.Count || targets[position].Entry != entry) return;
                        menu.ShowAt(entry);
                    };
                    entry.Unloaded += (_, _) => { if (menu.IsOpen) menu.Hide(); };
                }
                entry.KeyDown += (_, e) =>
                {
                    if (e.Handled || composing || Pressed(VirtualKey.Menu) ||
                        revision != view.Revision || ticket != generation ||
                        position >= targets.Count || targets[position].Button != button)
                        return;
                    if (button.FocusState == FocusState.Unfocused &&
                        (LinkFor(project.Id) is not { } link || link.FocusState == FocusState.Unfocused)) return;
                    bool vertical = e.Key is VirtualKey.Up or VirtualKey.Down;
                    if (!vertical || position != lastVertical) preferredColumn = -1;
                    int destination = e.Key switch
                    {
                        VirtualKey.Up or VirtualKey.Down => ProjectBrowseModel.Vertical(rowStarts, targets.Count,
                            position, e.Key == VirtualKey.Up ? -1 : 1, ref preferredColumn),
                        VirtualKey.Left when view.Cards => position - 1,
                        VirtualKey.Right when view.Cards => position + 1,
                        VirtualKey.Home => 0,
                        VirtualKey.End => targets.Count - 1,
                        _ => -1
                    };
                    if (destination < 0 && e.Key == VirtualKey.Up && !Modified())
                    {
                        // Up from the first row returns to the query. Down
                        // returns to the same card until the results change.
                        e.Handled = search.Focus(FocusState.Keyboard);
                        if (e.Handled) searchColumn = position;
                        return;
                    }
                    if (destination < 0 || destination >= targets.Count) return;
                    lastVertical = vertical ? destination : -1;
                    e.Handled = true;
                    targets[destination].Button.Focus(FocusState.Keyboard);
                };
                button.GotFocus += (_, _) =>
                {
                    if (revision != view.Revision || ticket != generation) return;
                    view.FocusLink = null;
                    view.Focus = project.Id;
                    SaveAnchor();
                };
            }
            body.Children.Add(grid);
        }

        void ApplySearch()
        {
            if (revision != view.Revision || composing || view.Query == search.Text) return;
            view.Query = search.Text;
            Change(false);
        }
        // ReloadLive has already received the new data. Keep the actual IME
        // client mounted until conversion ends, then replace only this page.
        Action? pendingRefresh = null;
        void RefreshSearch(Action refresh)
        {
            if (revision != view.Revision || !root.IsLoaded)
            {
                refresh();
                return;
            }
            if (composing)
            {
                pendingRefresh = refresh;
                return;
            }
            pendingRefresh = null;
            // TextChanged may still be in the queue when discovery completes.
            ApplySearch();
            if (search.FocusState != FocusState.Unfocused)
            {
                view.SearchSelection = (search.FocusState, search.SelectionStart, search.SelectionLength);
                view.Focus = null;
                view.FocusLink = null;
            }
            try { refresh(); }
            finally { view.SearchSelection = null; }
        }
        void EndComposition()
        {
            composing = false;
            ApplySearch();
            if (pendingRefresh == null) return;
            // Let the editor finish updating the committed text and caret.
            root.DispatcherQueue.TryEnqueue(() =>
            {
                if (revision == view.Revision && root.IsLoaded && pendingRefresh is { } refresh)
                    RefreshSearch(refresh);
            });
        }
#if WINDOWS
        search.TextCompositionStarted += (_, _) => composing = true;
        search.TextCompositionEnded += (_, _) => EndComposition();
#endif
        search.TextChanged += (_, _) => ApplySearch();
        search.GotFocus += (_, _) =>
        {
            if (headerScroll.ScrollableHeight > 0)
                search.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
        };
        search.LostFocus += (_, _) =>
        {
            searchColumn = 0;
            if (composing) EndComposition();
        };
        search.Loaded += (_, _) =>
        {
            if (revision != view.Revision || resume is not { } selection) return;
            resume = null;
            if (!composing && search.Text == view.Query && search.Focus(selection.Focus))
                search.Select(selection.Start, selection.Length);
        };
        // Handle Down before the TextBox or header ScrollViewer consumes it.
        search.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || revision != view.Revision || composing || e.Key != VirtualKey.Down || Modified() ||
                search.Text != view.Query) return;
            if (targets.Count == 0)
            {
                if (emptyTarget is { IsLoaded: true } action) e.Handled = action.Focus(FocusState.Keyboard);
                return;
            }
            if (searchColumn >= targets.Count) return;
            e.Handled = targets[searchColumn].Button.Focus(FocusState.Keyboard);
        };
        root.KeyDown += (_, e) =>
        {
            if (e.Handled || composing) return;
            if (e.Key == VirtualKey.F && Pressed(VirtualKey.Control) &&
                !Pressed(VirtualKey.Menu) && !Pressed(VirtualKey.Shift))
            {
                search.Focus(FocusState.Keyboard);
                search.SelectAll();
                e.Handled = true;
            }
            else if (e.Key == VirtualKey.Escape && search.FocusState != FocusState.Unfocused && search.Text.Length > 0)
            {
                search.Text = "";
                e.Handled = true;
            }
        };
        root.SizeChanged += (_, e) => Arrange(e.NewSize.Width);
        scroller.ViewChanged += (_, e) =>
        {
            if (!scroller.IsLoaded || revision != view.Revision) return;
            view.Offset = scroller.VerticalOffset;
            if (!e.IsIntermediate) SaveAnchor();
        };
        root.Loaded += (_, _) =>
        {
            if (revision != view.Revision) return;
            view.RefreshSearch = RefreshSearch;
            if (view.Anchor is { } anchor && view.Offset > 1)
                Restore(anchor.Id, anchor.Fraction, anchor.Id == view.Focus);
            else if (view.Offset > 0 || view.Focus != null) Restore(view.Focus, null, view.Focus != null);
        };
        root.Unloaded += (_, _) =>
        {
            pendingRefresh = null;
            if (view.RefreshSearch == RefreshSearch) view.RefreshSearch = null;
        };
        Draw();
        return root;
    }
}
