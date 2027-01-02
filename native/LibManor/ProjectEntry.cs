using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Windows.ApplicationModel.DataTransfer;
using Microsoft.UI.Xaml.Controls.Primitives;
using static LibManor.BrowseControls;

namespace LibManor;

internal static partial class ProjectPages
{
    private const string TrialHistoryLabel = "試用版の改変履歴を開く";

    internal sealed record RowCommands(MenuFlyoutItemBase? Open, MenuFlyoutItemBase? Rescan,
        MenuFlyoutItemBase? Folder, MenuFlyoutItemBase[] Copies);

    // Keep one set of handlers (including the live avatar submenu) per row.
    // Only the presentation changes when the user switches between ⋯ and right-click.
    private static void OrderCommands(MenuFlyout menu, Button more, RowCommands actions,
        MenuFlyoutItem? detail, MenuFlyoutItem? installed)
    {
        var context = menu.Items.ToList();
        if (actions.Folder != null && actions.Rescan != null)
        {
            context.Remove(actions.Folder);
            context.Insert(context.IndexOf(actions.Rescan), actions.Folder);
        }
        if (actions.Rescan != null)
            context.Insert(context.IndexOf(actions.Rescan), new MenuFlyoutSeparator());

        var overflow = menu.Items.ToList();
        var shortcuts = new[] { installed, actions.Open, actions.Rescan }.OfType<MenuFlyoutItemBase>()
            .Concat(actions.Copies).ToArray();
        foreach (var item in shortcuts) overflow.Remove(item);
        if (actions.Folder != null)
        {
            overflow.Remove(actions.Folder);
            overflow.Insert(overflow.FindIndex(item => item is MenuFlyoutSeparator) + 1, actions.Folder);
        }
        overflow.InsertRange(overflow.FindLastIndex(item => item is MenuFlyoutSeparator) + 1, shortcuts);

        bool? previous = null;
        menu.Opening += (_, _) =>
        {
            bool fromMore = menu.Target == more;
            if (previous == fromMore) return;
            previous = fromMore;
            if (detail != null) detail.Text = fromMore ? "中身を見る" : "詳細を開く（中身を見る）";
            menu.Items.Clear();
            foreach (var item in fromMore ? overflow : context)
            {
                if (item is MenuFlyoutSeparator && (menu.Items.Count == 0 || menu.Items[^1] is MenuFlyoutSeparator)) continue;
                menu.Items.Add(item);
            }
        };
    }

    // Samples and offline catalogues can have avatar links but no discovery state.
    private static bool CanInspect(UnityProject project, bool offline) =>
        project.State == "ok" || (offline && project.State == "");

    private static Button ProjectMenuButton(UnityProject project, MenuFlyout menu)
    {
        // Keep the trailing menu distinct from the bordered secondary actions.
        // A transparent fill still receives presses anywhere in the square.
        var more = new Button
        {
            Content = Icon("\uE712", 15), Flyout = menu,
            Width = 30, Height = 30, MinWidth = 0, MinHeight = 0,
            Padding = new(0), BorderThickness = new(0), Background = Ink(0),
            CornerRadius = new(6), VerticalAlignment = VerticalAlignment.Center
        };
        AutomationProperties.SetName(more, project.Name + " の操作");
        ToolTipService.SetToolTip(more, "その他の操作");
        return more;
    }

    private static FrameworkElement Entry(UnityProject project, Dictionary<string, Avatar> avatars,
        bool card, string[] terms, bool pinned, Button? launch, Action<Section> navigate, Action pin, Action<Avatar> openAvatar,
        Action<Avatar>? unlink, HistoryLinks? history, ProjectHover tracker, string? folderHint,
        Action<Button, RowLink> registerLink, out Button keyboardTarget)
    {
        var frame = new Grid();
        bool canInspect = CanInspect(project, offline: launch == null);
        var opener = canInspect ? Command(project.Name, () => navigate(Section.Avatars))
            : new Button { IsTabStop = false, IsHitTestVisible = false };
        if (!canInspect)
        {
            // Retain the surface for painting. The frame handles right-clicks
            // even in the empty space around the row's remaining actions.
            frame.Background = Ink(0);
            AutomationProperties.SetAccessibilityView(opener, AccessibilityView.Raw);
        }
        opener.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        opener.VerticalContentAlignment = VerticalAlignment.Stretch;
        opener.Padding = new Thickness(0);
        opener.CornerRadius = new CornerRadius(12);
        opener.Style = (Style)Application.Current.Resources["SurfaceButtonStyle"];
        opener.HorizontalAlignment = HorizontalAlignment.Stretch;
        opener.VerticalAlignment = VerticalAlignment.Stretch;
        frame.Children.Add(opener);
        var related = project.AvatarIds.Select(id => avatars.GetValueOrDefault(id)).OfType<Avatar>().ToArray();
        var meta = Text(Metadata(project, showTime: false, card: card, listing: true), 12);
        var pinText = pinned ? "固定を解除" : "よく使う項目に固定";
        var menu = launch?.ContextFlyout as MenuFlyout ?? new MenuFlyout();
        void Item(string label, string glyph, Action action)
        {
            var item = new MenuFlyoutItem { Text = label, Icon = Icon(glyph, 16) };
            item.Click += (_, _) => action();
            menu.Items.Add(item);
        }
        MenuFlyoutItem? detail = null, installed = null, historyItem = null;
        void First(string label, string glyph, Section section)
        {
            var item = new MenuFlyoutItem { Text = label, Icon = Icon(glyph, 16) };
            item.Click += (_, _) => navigate(section);
            if (section == Section.Avatars) detail = item;
            if (section == Section.Contents) installed = item;
            if (section == Section.History) historyItem = item;
            menu.Items.Insert(0, item);
        }
        if (DesktopHost.IsTrial && launch != null && project.State == "ok")
            First("改変履歴を開く", "\uE81C", Section.History);
        if (launch != null && project.State == "ok")
            First("導入済みアセットを見る", "\uE8B7", Section.Contents);
        if (canInspect) First("詳細を開く（中身を見る）", "\uE8A7", Section.Avatars);
        var tools = menu.Items.OfType<MenuFlyoutSubItem>().FirstOrDefault(item => item.Text == "その他の操作")
            ?? new MenuFlyoutSubItem { Text = "その他の操作" };
        if (menu.Items.Contains(tools)) menu.Items.Remove(tools);
        if (tools.Items.Count > 0) tools.Items.Insert(0, new MenuFlyoutSeparator());
        foreach (var avatar in related.Reverse())
        {
            var link = new MenuFlyoutItem { Text = avatar.Name + " を開く", Icon = Icon("\uE77B", 16) };
            link.Click += (_, _) => openAvatar(avatar);
            tools.Items.Insert(0, link);
        }
        var pinItem = new MenuFlyoutItem { Text = pinText, Icon = Icon(pinned ? "\uE77A" : "\uE840", 16) };
        pinItem.Click += (_, _) => pin();
        tools.Items.Insert(0, pinItem);
        // A sample or an offline copy only has a display name to offer.
        if (launch == null)
        {
            var copyVersion = 0;
            Item("プロジェクト名をコピー", "\uE8C8", async () =>
            {
                var version = ++copyVersion;
                try
                {
                    var data = new DataPackage();
                    data.SetText(project.Name);
                    Clipboard.SetContent(data);
                    meta.Text = "プロジェクト名をコピーしました";
                }
                catch (Exception) { meta.Text = "コピーできませんでした"; }
                await Task.Delay(1800);
                if (copyVersion == version && meta.IsLoaded) meta.Text = Metadata(project, showTime: false, card: card, listing: true);
            });
        }
        menu.Items.Add(new MenuFlyoutSeparator());
        if (launch != null) Item("管理", "\uE713", () => navigate(Section.Manage));
        menu.Items.Add(tools);
        // The inline links and history button are siblings of the opener.
        // Let their context requests bubble to the common row.
        frame.ContextFlyout = menu;
        opener.ContextFlyout = menu;
        var more = ProjectMenuButton(project, menu);
        if (launch?.Tag is RowCommands commands) OrderCommands(menu, more, commands, detail, installed);
        void OfferTrialHistory(string hint, Action open)
        {
            if (historyItem is not { } original) return;
            var trial = new MenuFlyoutItem { Text = TrialHistoryLabel, Icon = Icon("\uE81C", 16) };
            AutomationProperties.SetHelpText(trial, hint);
            ToolTipService.SetToolTip(trial, hint);
            trial.Click += (_, _) => open();
            // OrderCommands rebuilds the menu when switching between ⋯ and
            // right-click. Never move a command under the pointer mid-open.
            menu.Opening += (_, _) =>
            {
                if (menu.Items.Contains(trial)) return;
                int index = menu.Items.IndexOf(original);
                if (index >= 0) menu.Items.Insert(index + 1, trial);
            };
        }
        if (!string.IsNullOrEmpty(folderHint))
        {
            var caption = $"{project.Name}（{folderHint}）";
            if (canInspect) AutomationProperties.SetName(opener, caption);
            AutomationProperties.SetName(more, caption + " の操作");
        }
        // Arrow keys and focus restoration must still reach recovery actions.
        keyboardTarget = canInspect ? opener : more;
        if (!canInspect) more.ContextFlyout = menu;
        // The whole native Button remains behind the content. Only the links and
        // actions hit-test above it, so entering them never flashes the row.
        opener.Content = null;
        string Description() => string.Join("\n", new[] { project.Name, InspectionDisplay.Label(project.ProjectFolder),
            Metadata(project), string.Join("、", related.Select(a => a.Name)), PictureSource(project, related) }
            .Where(t => t.Length > 0));
        // Keep complete details for screen readers. Pointer hints are local to
        // the name and thumbnail and must not change after a scan.
        FrameworkElement surface = canInspect ? opener : frame;
        var description = Description();
        AutomationProperties.SetHelpText(keyboardTarget, description);
        void UpdateScanTime()
        {
            var next = Description();
            if (description == next) return;
            description = next;
            AutomationProperties.SetHelpText(surface, description);
            if (!canInspect) AutomationProperties.SetHelpText(more, description);
        }
        frame.Loaded += (_, _) =>
        {
            project.ScannedAtChanged += UpdateScanTime;
            UpdateScanTime();
        };
        frame.Unloaded += (_, _) => project.ScannedAtChanged -= UpdateScanTime;
        var hints = FillEntry(frame, project, avatars, related, terms, card, pinned, meta, launch, more,
            navigate, openAvatar, unlink, OfferTrialHistory, history, folderHint, registerLink);
        var hover = KeepRowHover(frame, opener, hints, tracker.Pointer);
        tracker.Register(frame, hover);
#if LIBMANOR_TRIAL_SMOKE
        MainPage.WatchProjectHover(frame, opener);
#endif
        return frame;
    }

    private static void Detail(StackPanel header, StackPanel body, Options view, UnityProject? project, string? folderHint,
        Dictionary<string, Avatar> avatars, Action back, Action<Avatar> openAvatar,
        Action<UnityProject> pin, Func<UnityProject, bool> pinned, Func<UnityProject?, Section, FrameworkElement>? tools,
        Action? rememberStep, Action<UnityProject, Avatar>? unlink, HiddenInfo? inspection = null,
        Action? historyBack = null)
    {
        var previous = historyBack == null ? Command("プロジェクト一覧へ戻る", back, "\uE72B")
            : Command("改変履歴一覧へ戻る", historyBack, "\uE72B");
        previous.HorizontalAlignment = HorizontalAlignment.Left;
        header.Children.Add(previous);
        if (project == null)
        {
            if (tools != null) header.Children.Add(tools(null, Section.Actions));
            body.Children.Add(Text("このライブラリにプロジェクトが見つかりません。"));
            return;
        }

        var heading = Line(GridLength.Auto, Star, GridLength.Auto);
        heading.Children.Add(Thumbnail(project, avatars, false, 80));
        var info = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 4 };
        var name = Text(string.IsNullOrEmpty(folderHint) ? project.Name : $"{project.Name}（{folderHint}）", 22);
        var path = InspectionDisplay.Label(project.ProjectFolder);
        if (path.Length > 0)
        {
            ToolTipService.SetToolTip(name, path);
            AutomationProperties.SetHelpText(name, path);
        }
        info.Children.Add(name);
        info.Children.Add(Text(Metadata(project, showTime: false, hidden: inspection != null), 13));
        Place(heading, info, 1);
        if (inspection != null)
        {
            var hiddenBadge = ProjectBadge("隠しています");
            hiddenBadge.HorizontalAlignment = HorizontalAlignment.Left;
            info.Children.Add(hiddenBadge);
            if (path.Length > 0) info.Children.Add(Text(path, 12));
            if (inspection.RevealFolder is { } reveal)
            {
                var folder = Command("フォルダを表示", reveal);
                AutomationProperties.SetName(folder, project.Name + " のフォルダを表示");
                folder.HorizontalAlignment = HorizontalAlignment.Left;
                info.Children.Add(folder);
            }
            var restore = Command("非表示を解除", inspection.Restore);
            AutomationProperties.SetName(restore, project.Name + " の非表示を解除");
            Place(heading, restore, 2);
            header.Children.Add(heading);
        }
        else
        {
            var toggle = new ToggleButton
            {
                IsChecked = pinned(project), Content = IconLabel("\uE840", "固定"),
                VerticalAlignment = VerticalAlignment.Center
            };
            AutomationProperties.SetName(toggle, project.Name + " をよく使う項目に固定");
            ToolTipService.SetToolTip(toggle, pinned(project) ? "固定を解除" : "よく使う項目に固定");
            toggle.Click += (_, _) => pin(project);
            Place(heading, toggle, 2);
            if (tools == null) header.Children.Add(heading);
            else
            {
                // Keep Unity launch alongside the title. Moving registration controls to 管理
                // keeps this row stable when switching between the two main views.
                toggle.Visibility = Visibility.Collapsed;
                header.Children.Add(LibraryPages.Band(heading, tools(project, Section.Actions), 405));
            }
        }
        if (view.Project != project.Id)
        {
            view.Tab = Section.Avatars;
            view.Avatar = null;
        }
        view.Project = project.Id;
        var sections = new List<(Section Tab, string Label)>();
        bool canInspect = CanInspect(project, offline: tools == null);
        if (canInspect && project.Kind != "world")
            sections.Add((Section.Avatars, inspection == null ? "改変アバター" : "関連アバター"));
        if (canInspect && (tools != null || inspection != null)) sections.Add((Section.Contents, "導入済みアセット"));
        if (inspection == null) sections.Add((Section.Manage, "管理"));
        if (DesktopHost.IsTrial && tools != null && project.State == "ok") sections.Add((Section.History, "改変履歴"));
        var selected = Math.Max(0, sections.FindIndex(s => s.Tab == view.Tab));
        view.Tab = sections[selected].Tab;
        var tabs = new Choices("プロジェクトの内容", sections.Select(s => s.Label).ToArray(),
            true, selected);
        tabs.Changed += i =>
        {
            if (view.Tab == sections[i].Tab) return;
            rememberStep?.Invoke();
            view.Tab = sections[i].Tab;
            Draw();
            Motion.Enter(body);
        };
        if (sections.Count > 1) header.Children.Add(tabs.Panel);
        header.Loaded += (_, _) =>
        {
            project.InstalledCountChanged += UpdateLabels;
            UpdateLabels();
        };
        header.Unloaded += (_, _) => project.InstalledCountChanged -= UpdateLabels;

        void UpdateLabels()
        {
            for (int i = 0; i < sections.Count; ++i)
            {
                var (section, label) = sections[i];
                if (section == Section.Contents && project.InstalledCount is long count) label += $"　{count:N0}";
                if (section == Section.Manage && project.BridgeNeedsRepair) label += "　拡張の参照切れ";
                var item = tabs.Panel.Items[i];
                if (item.Text == label) continue;
                item.Text = label;
                AutomationProperties.SetHelpText(item, label);
            }
        }

        void Draw()
        {
            body.Children.Clear();
            if (view.Tab is Section.Contents or Section.History)
            {
                if (inspection != null) body.Children.Add(inspection.Contents());
                else if (tools != null) body.Children.Add(tools(project, view.Tab));
                return;
            }
            if (view.Tab == Section.Manage)
            {
                body.Children.Add(Text("プロジェクト", 17));
                if (tools != null)
                {
                    body.Children.Add(tools(project, view.Tab));
                    body.Children.Add(Command(pinned(project) ? "固定を解除" : "よく使う項目に固定", () => pin(project)));
                }
                body.Children.Add(Text(project.Manual ? "手で追加したプロジェクトです。" : "ライブラリに登録済みです。"));
                if (!sections.Any(s => s.Tab == Section.History))
                    body.Children.Add(Text("改変履歴は 2.x で確認できます。", 13));
                if (project.Kind == "world") return;
                body.Children.Add(Text("対象アバター", 17));
            }
            else if (tools != null)
            {
                body.Children.Add(tools(project, Section.Saved));
                return;
            }
            else body.Children.Add(Text("関連付けたアバターとその対応アセットをライブラリで確認できます。", 13));
            if (tools != null) body.Children.Add(tools(project, Section.Avatars));
            if (project.AvatarIds.Length == 0)
            {
                body.Children.Add(Text("関連付けたアバターはありません。"));
                return;
            }
            foreach (var id in project.AvatarIds)
            {
                if (!avatars.TryGetValue(id, out var avatar))
                {
                    body.Children.Add(Text("ライブラリに登録のないアバター", 13));
                    continue;
                }
                var link = Command(avatar.Name, () =>
                {
                    view.Avatar = avatar.Id;
                    openAvatar(avatar);
                });
                link.HorizontalAlignment = link.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                link.Padding = new Thickness(14, 10, 14, 10);
                var line = Line(GridLength.Auto, Star, GridLength.Auto);
                line.Children.Add(Icon("\uE77B", 20));
                var text = new StackPanel { Spacing = 3 };
                text.Children.Add(Text(avatar.Name, 15));
                text.Children.Add(Text(string.Join("・", new[] { avatar.Owned ? "所持" : "未所持", avatar.Body }
                    .Where(t => t.Length > 0)), 12));
                Place(line, text, 1);
                Place(line, Icon("\uE76C", 12), 2);
                link.Content = line;
                if (id == view.Avatar)
                {
                    view.Avatar = null;
                    link.Loaded += (_, _) => link.Focus(FocusState.Keyboard);
                }
                if (view.Tab != Section.Manage || unlink == null)
                {
                    body.Children.Add(link);
                    continue;
                }
                // Keep the avatar link and its undoable removal as distinct
                // keyboard targets, just like the chips on the project list.
                var remove = new Button { VerticalAlignment = VerticalAlignment.Center };
                LibraryPages.IconButton(remove, $"{project.Name} から {avatar.Name} の結び付けを外す", "\uE711");
                remove.Click += (_, _) => unlink(project, avatar);
                body.Children.Add(LibraryPages.Line(link, remove));
            }
        }
        Draw();
    }
}
