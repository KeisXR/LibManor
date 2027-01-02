using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using static LibManor.BrowseControls;

namespace LibManor;

internal static partial class ProjectPages
{
    private static string PictureSource(UnityProject project, Avatar[] related) =>
        project.Thumbnail != null ? project.ThumbnailSource switch
        {
            "unity" => "Unity 拡張で取得",
            "unity_manual" => "Unity で撮影",
            _ => "手動設定"
        } : related.Any(a => !string.IsNullOrWhiteSpace(a.Thumbnail)) ? "アバター画像" : "サムネイル未設定";

    private static Border ProjectBadge(string label, bool overlay = false, bool running = false)
    {
        var text = Text(label, 12);
        text.Opacity = running ? 1 : .87;
        if (running) text.Foreground = (Brush)Application.Current.Resources["GoodBrush"];
        return new Border
        {
            Background = overlay ? (Brush)Application.Current.Resources["PageBrush"] : Ink(28),
            Child = text, Padding = new(7, 2, 7, 2), CornerRadius = new(5), IsHitTestVisible = false,
            VerticalAlignment = VerticalAlignment.Center
        };
    }

    private static void ShowRunning(bool card, CommandStrip heading, Grid picture)
    {
        var color = (Brush)Application.Current.Resources["GoodBrush"];
        var label = Text("開いています", 12);
        label.Foreground = color;
        label.FontWeight = FontWeights.SemiBold;
        label.Opacity = 1;
        var status = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = card ? 6 : 5, IsHitTestVisible = false
        };
        status.Children.Add(new Border
        {
            Width = 7, Height = 7, CornerRadius = new(4), Background = color,
            VerticalAlignment = VerticalAlignment.Center
        });
        status.Children.Add(label);
        if (!card)
        {
            heading.Children.Add(status);
            return;
        }
        picture.Children.Add(new Border
        {
            Child = status, Background = (Brush)Application.Current.Resources["PageBrush"],
            HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top,
            Padding = new(10, 2, 10, 2), Margin = new(8), CornerRadius = new(5)
        });
    }

    private static Button AvatarLink(Avatar avatar, string[] terms, Style actionStyle, Action open)
    {
        var link = Command(avatar.Name, open);
        link.Style = actionStyle;
        var name = Matched(avatar.Name, terms, 12);
        name.MaxLines = 1;
        name.Opacity = 1;
        name.IsHitTestVisible = false;
        link.Content = name;
        link.Padding = new(8, 2, 8, 2);
        link.MinHeight = 23;
        link.MaxWidth = 146;
        AutomationProperties.SetName(link, avatar.Name + " を開く");
        ToolTipService.SetToolTip(link, avatar.Name + " を開く");
        return link;
    }

    // Do not make the image or name a second hit target over the row button.
    // Let its existing hover owner clear the hint on exit, transfer and unload.
    private static Action<bool> BindProjectHints(Grid frame, Grid picture, TextBlock title,
        bool card, string path, string source)
    {
        Border? attribution = null;
        if (card)
        {
            attribution = ProjectBadge(source, overlay: true);
            attribution.HorizontalAlignment = HorizontalAlignment.Right;
            attribution.VerticalAlignment = VerticalAlignment.Bottom;
            attribution.Margin = new(8);
            attribution.Opacity = 0;
            picture.Children.Add(attribution);
        }

        ToolTip? tip = null;
        string current = "";
        void Show(string text)
        {
            if (current == text) return;
            current = text;
            if (text.Length == 0)
            {
                ToolTipService.SetToolTip(frame, null);
                return;
            }
            tip ??= new ToolTip { IsHitTestVisible = false };
            tip.Content = text;
            if (!ReferenceEquals(ToolTipService.GetToolTip(frame), tip)) ToolTipService.SetToolTip(frame, tip);
        }
        void PointAt(object sender, PointerRoutedEventArgs e)
        {
            if (!frame.IsLoaded || e.Pointer.IsInContact ||
                e.Pointer.PointerDeviceType == Microsoft.UI.Input.PointerDeviceType.Touch) return;
            Show(Inside(title, e) ? path : !card && Inside(picture, e) ? source : "");
        }
        frame.AddHandler(UIElement.PointerEnteredEvent, new PointerEventHandler(PointAt), true);
        frame.AddHandler(UIElement.PointerMovedEvent, new PointerEventHandler(PointAt), true);
        return hovering =>
        {
            if (attribution != null) attribution.Opacity = hovering ? 1 : 0;
            if (!hovering) Show("");
        };
    }

    // The WinUI outline occupies one pixel on each side of the 12 × 6 inset.
    private static void SizeProjectCommand(Button button)
    {
        button.Padding = new(11, 5, 11, 5);
        button.MinHeight = 32;
        button.VerticalAlignment = VerticalAlignment.Center;
    }

    private static void StyleProjectFooter(Grid footer)
    {
        footer.BorderBrush = Ink(40);
        footer.BorderThickness = new(0, 1, 0, 0);
        footer.Margin = new(12, 0, 12, 12);
        footer.Padding = new(0, 8, 0, 0);
    }

    // Hidden projects participate in the same layout and arrow navigation,
    // but only the explicit restore command changes their visibility.
    private static FrameworkElement HiddenEntry(HiddenInfo info, Dictionary<string, Avatar> avatars,
        bool card, string[] terms, Action<Avatar> openAvatar, Action<Section> inspect,
        ProjectHover tracker, Action<Button, RowLink> registerLink, out Button keyboardTarget)
    {
        var project = info.Project;
        var actionStyle = (Style)Application.Current.Resources["ProjectActionStyle"];
        var restore = Command("一覧に戻す", info.Restore);
        restore.Style = actionStyle;
        SizeProjectCommand(restore);
        AutomationProperties.SetName(restore, project.Name + " を一覧に戻す");
        var menu = new MenuFlyout();
        void Add(string caption, Action handle)
        {
            var item = new MenuFlyoutItem { Text = caption };
            item.Click += (_, _) => handle();
            menu.Items.Add(item);
        }
        var actions = new Grid { HorizontalAlignment = card ? HorizontalAlignment.Stretch : HorizontalAlignment.Right };
        var commands = new CommandStrip { Spacing = 4 };
        actions.Children.Add(commands);
        Button? opener = null;
        if (project.State == "ok")
        {
            void Detail() => inspect(Section.Avatars);
            void Contents() => inspect(Section.Contents);
            Add("詳細を開く（中身を見る）", Detail);
            Add("導入済みアセットを見る", Contents);
            if (info.RevealFolder is { } reveal) Add("フォルダを表示", reveal);
            menu.Items.Add(new MenuFlyoutSeparator());
            var installed = Command("導入済みアセット", Contents);
            registerLink(installed, new RowLink(project.Id, Section.Contents));
            installed.Style = actionStyle;
            SizeProjectCommand(installed);
            AutomationProperties.SetName(installed, project.Name + " の導入済みアセットを確認");
            commands.Children.Add(installed);
            opener = Command(project.Name, Detail);
            opener.Style = (Style)Application.Current.Resources["SurfaceButtonStyle"];
            opener.HorizontalAlignment = HorizontalAlignment.Stretch;
            opener.VerticalAlignment = VerticalAlignment.Stretch;
            opener.CornerRadius = new(12);
            opener.Padding = new(0);
            opener.Content = null;
            opener.ContextFlyout = menu;
            AutomationProperties.SetHelpText(opener, "隠しています　" + Metadata(project, showTime: false, hidden: true)
                + "\n" + InspectionDisplay.Label(project.ProjectFolder));
        }
        info.AddCopyCommands(menu);
        menu.Items.Add(new MenuFlyoutSeparator());
        Add("一覧に戻す", info.Restore);
        if (info.Remove is { } remove) Add("一覧から消す", remove);
        var more = ProjectMenuButton(project, menu);
        if (opener == null) more.ContextFlyout = menu;
        more.Style = restore.Style;
        // Wrap the pair together, just like Open and More on visible cards.
        var trailing = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = 4, HorizontalAlignment = HorizontalAlignment.Right
        };
        trailing.Children.Add(restore);
        trailing.Children.Add(more);
        commands.Children.Add(trailing);
        var summary = new StackPanel { Spacing = card ? 6 : 3, VerticalAlignment = VerticalAlignment.Center };
        var heading = new CommandStrip { Spacing = 6 };
        var title = Matched(project.Name, terms, 15);
        title.IsHitTestVisible = false;
        heading.Children.Add(title);
        var picture = new Grid { IsHitTestVisible = false };
        if (project.Running == "open") ShowRunning(card, heading, picture);
        if (card && project.State == "ok") heading.Children.Add(ProjectBadge(Kind(project)));
        summary.Children.Add(heading);
        var metadata = Metadata(project, showTime: false, card: card, listing: true, hidden: true);
        if (metadata.Length > 0)
        {
            var message = Matched(metadata, terms, 12);
            message.IsHitTestVisible = false;
            summary.Children.Add(message);
        }
        var flags = card ? new CommandStrip { Spacing = 6 } : heading;
        if (project.Manual) flags.Children.Add(ProjectBadge("手で追加"));
        if (project.Source == "linked") flags.Children.Add(ProjectBadge("ALCOM の一覧に無し"));
        flags.Children.Add(ProjectBadge("隠しています"));
        if (project.State == "ok" && project.BridgeNeedsRepair)
            flags.Children.Insert(card ? 0 : flags.Children.Count, ProjectBadge("Unity 拡張の参照切れ"));
        if (card) summary.Children.Add(flags);
        // If the avatar disappeared while away, don't move Enter to the restore action.
        keyboardTarget = opener ?? more;
        var tags = card ? new CommandStrip { Spacing = 6 } : heading;
        foreach (var (id, name) in info.Avatars)
        {
            if (id.Length == 0 || !avatars.TryGetValue(id, out var avatar))
            {
                if (name.Length > 0)
                {
                    var unresolved = Matched(name, terms, 12);
                    unresolved.IsHitTestVisible = false;
                    tags.Children.Add(unresolved);
                }
                continue;
            }
            var link = AvatarLink(avatar, terms, actionStyle, () => openAvatar(avatar));
            tags.Children.Add(link);
            registerLink(link, new RowLink(project.Id, Section.Avatars, id));
        }
        if (card && tags.Children.Count > 0) summary.Children.Add(tags);
        if (card && project.Version.Length > 0)
            summary.Children.Add(new TextBlock { Text = "Unity " + project.Version, FontSize = 12, Opacity = .71, IsHitTestVisible = false });
        var path = InspectionDisplay.Label(project.ProjectFolder);
        if (path.Length > 0)
        {
            var detail = Matched(path, terms, 12);
            detail.MaxLines = 1;
            detail.TextTrimming = TextTrimming.CharacterEllipsis;
            if (opener == null) ToolTipService.SetToolTip(detail, path);
            else detail.IsHitTestVisible = false;
            summary.Children.Add(detail);
        }
        picture.Children.Insert(0, Thumbnail(project, avatars, card, card ? 260 : 84));
        var frame = new Border
        {
            BorderBrush = Ink(40), BorderThickness = new(1), CornerRadius = new(12),
            Background = opener == null ? Ink(0) : null, ContextFlyout = menu
        };
        if (card)
        {
            var tile = new Grid { RowSpacing = 10 };
            tile.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            tile.RowDefinitions.Add(new RowDefinition { Height = Star });
            tile.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            tile.Children.Add(picture);
            summary.Margin = new(12, 0, 12, 0);
            summary.VerticalAlignment = VerticalAlignment.Top;
            Place(tile, summary, 0, 1);
            StyleProjectFooter(actions);
            Place(tile, actions, 0, 2);
            frame.Child = tile;
        }
        else
        {
            frame.Padding = new(12, 8, 12, 8);
            frame.Child = LibraryPages.Band(LibraryPages.Line(picture, summary, false), actions, 500);
        }
        if (opener == null)
        {
            // Like a missing visible project, the row can paint but cannot open.
            opener = new Button { IsTabStop = false, IsHitTestVisible = false,
                Style = (Style)Application.Current.Resources["SurfaceButtonStyle"],
                HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch,
                CornerRadius = new(12), Padding = new(0) };
            AutomationProperties.SetAccessibilityView(opener, Microsoft.UI.Xaml.Automation.Peers.AccessibilityView.Raw);
        }
        var surface = new Grid { ContextFlyout = menu };
        surface.Children.Add(opener);
        surface.Children.Add(frame);
        var related = project.AvatarIds.Select(id => avatars.GetValueOrDefault(id)).OfType<Avatar>().ToArray();
        var hints = BindProjectHints(surface, picture, title, card, path, PictureSource(project, related));
        tracker.Register(surface, KeepRowHover(surface, opener, hints, tracker.Pointer));
#if LIBMANOR_TRIAL_SMOKE
        MainPage.WatchProjectHover(surface, opener);
#endif
        return surface;
    }

    private static Action<bool> FillEntry(Grid frame, UnityProject project, Dictionary<string, Avatar> avatars,
        Avatar[] related, string[] terms, bool card, bool pinned, TextBlock meta, Button? launch,
        Button more, Action<Section> navigate, Action<Avatar> openAvatar, Action<Avatar>? unlink,
        Action<string, Action> offerTrialHistory, HistoryLinks? history, string? folderHint,
        Action<Button, RowLink> registerLink)
    {
        var actionStyle = (Style)Application.Current.Resources["ProjectActionStyle"];
        var heading = new CommandStrip { Spacing = 6 };
        var title = Matched(project.Name, terms, 15);
        title.IsHitTestVisible = false;
        heading.Children.Add(title);
        if (!string.IsNullOrEmpty(folderHint))
        {
            // Keep the distinguishing part visible even if the name ellipsizes.
            var folder = Matched($"（{folderHint}）", terms, 13);
            folder.IsHitTestVisible = false;
            heading.Children.Add(folder);
        }
        if (pinned)
        {
            var mark = Icon("\uE840", 14);
            mark.IsHitTestVisible = false;
            AutomationProperties.SetName(mark, "固定済み");
            heading.Children.Add(mark);
        }

        var picture = new Grid { IsHitTestVisible = false };
        var titleLine = Line(Star, GridLength.Auto);
        titleLine.ColumnSpacing = 8;
        titleLine.Children.Add(heading);
        picture.Children.Add(Thumbnail(project, avatars, card, card ? 260 : 84));
        if (project.Running == "open") ShowRunning(card, heading, picture);
        if (card)
        {
            if (project.State == "ok")
            {
                var kind = ProjectBadge(Kind(project));
                kind.Padding = new(5, 2, 5, 2);
                kind.HorizontalAlignment = HorizontalAlignment.Right;
                kind.VerticalAlignment = VerticalAlignment.Top;
                Place(titleLine, kind, 1);
            }
        }

        var content = new StackPanel { Spacing = card ? 6 : 3, VerticalAlignment = VerticalAlignment.Center };
        content.Children.Add(titleLine);
        meta.IsHitTestVisible = false;
        if (meta.Text.Length > 0) content.Children.Add(meta);

        // Cards put status flags before the source and avatar chips on their own line.
        // Rows keep all three inline after the project name, with the source first.
        var flags = card ? new CommandStrip { Spacing = 6 } : heading;
        if (project.Manual) flags.Children.Add(ProjectBadge("手で追加"));
        if (project.Source == "linked") flags.Children.Add(ProjectBadge("ALCOM の一覧に無し"));
        int historyIndex = card ? 0 : flags.Children.Count;
        if (project.State == "ok" && project.BridgeNeedsRepair)
            flags.Children.Insert(historyIndex, ProjectBadge("Unity 拡張の参照切れ"));
        if (card)
        {
            if (flags.Children.Count == 0) flags.Visibility = Visibility.Collapsed;
            content.Children.Add(flags);
        }
        var tags = card && related.Length > 0 ? new CommandStrip { Spacing = 6 } : heading;
        foreach (var avatar in related)
        {
            var link = AvatarLink(avatar, terms, actionStyle, () => openAvatar(avatar));
            registerLink(link, new RowLink(project.Id, Section.Avatars, avatar.Id));
            if (unlink == null)
            {
                tags.Children.Add(link);
                continue;
            }
            // Keep both targets together when the tags wrap on a narrow card.
            var chip = Line(Star, GridLength.Auto);
            chip.ColumnSpacing = 0;
            link.MinHeight = 24;
            link.CornerRadius = new(5, 0, 0, 5);
            link.BorderThickness = new(1, 1, 0, 1);
            chip.Children.Add(link);
            var remove = Command($"{project.Name} から {avatar.Name} の結び付けを外す", () => unlink(avatar));
            remove.Style = actionStyle;
            remove.Content = Icon("\uE711", 10);
            remove.CornerRadius = new(0, 5, 5, 0);
            remove.Padding = new(6, 2, 6, 2);
            remove.MinWidth = remove.MinHeight = 24;
            ToolTipService.SetToolTip(remove, avatar.Name + " の結び付けを外す");
            Place(chip, remove, 1);
            tags.Children.Add(chip);
        }
        if (card && related.Length > 0) content.Children.Add(tags);
        if (card && project.Version != "")
            content.Children.Add(new TextBlock { Text = "Unity " + project.Version, FontSize = 12, Opacity = .71, IsHitTestVisible = false });

        var actions = Line(card ? Star : GridLength.Auto, GridLength.Auto, GridLength.Auto);
        actions.VerticalAlignment = VerticalAlignment.Center;
        actions.ColumnSpacing = 4;
        if (launch == null)
        {
            if (CanInspect(project, offline: true)) actions.Children.Add(Command("詳細", () => navigate(Section.Avatars)));
        }
        else
        {
            if (project.State == "ok")
            {
                var installed = Command("導入済みアセット", () => navigate(Section.Contents));
                registerLink(installed, new RowLink(project.Id, Section.Contents));
                var caption = Text("", 13);
                caption.TextWrapping = TextWrapping.NoWrap;
                caption.TextTrimming = TextTrimming.CharacterEllipsis;
                caption.Opacity = 1;
                // Only the caption may ellipsize. Keep the count visible alongside it.
                var countLabel = Text("", 12);
                countLabel.TextWrapping = TextWrapping.NoWrap;
                var installedBody = Line(Star, GridLength.Auto);
                installedBody.ColumnSpacing = 0;
                installedBody.IsHitTestVisible = false;
                installedBody.Children.Add(caption);
                Place(installedBody, countLabel, 1);
                installed.Content = installedBody;
                SizeProjectCommand(installed);
                var installedHint = new ToolTip { IsHitTestVisible = false };
                ToolTipService.SetToolTip(installed, installedHint);
                bool compact = false;
                void UpdateInstalled()
                {
                    string count = project.InstalledCount is long n ? $"{n:N0}" : "";
                    string label = compact ? "導入済み" : "導入済みアセット";
                    if (caption.Text == label && countLabel.Text == count) return;
                    caption.Text = label;
                    countLabel.Text = count;
                    countLabel.Margin = new(count == "" ? 0 : 8, 0, 0, 0);
                    string hint = "導入済みアセットを確認" + (count == "" ? "" : $"（一部導入済みを含む {count} 件）");
                    AutomationProperties.SetName(installed, project.Name + " の" + hint);
                    installedHint.Content = hint;
                }
                UpdateInstalled();
                // Observe for the lifetime of the row. A ContentDialog can
                // deliver an unload for its initial layout after the row is
                // already visible in the popup. Recheck after that transition.
                bool observing = false;
                void ObserveInstalled()
                {
                    if (observing || !frame.IsLoaded) return;
                    observing = true;
                    project.InstalledCountChanged += UpdateInstalled;
                    UpdateInstalled();
                }
                frame.Loaded += (_, _) => ObserveInstalled();
                frame.Unloaded += (_, _) =>
                {
                    if (observing)
                    {
                        observing = false;
                        project.InstalledCountChanged -= UpdateInstalled;
                    }
                    frame.DispatcherQueue.TryEnqueue(ObserveInstalled);
                };
                installed.Style = actionStyle;
                var shortcuts = Line(GridLength.Auto, Star);
                shortcuts.ColumnSpacing = 0;
                Place(shortcuts, installed, 1);
                actions.Children.Add(shortcuts);
                bool wrapped = false;
                if (card) installed.HorizontalAlignment = HorizontalAlignment.Left;
                else shortcuts.HorizontalAlignment = HorizontalAlignment.Right;
                actions.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                actions.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                launch.SizeChanged += (_, _) => FitInstalled();
                more.SizeChanged += (_, _) => FitInstalled();
                actions.SizeChanged += (_, _) => FitInstalled();
                // Measure the allocated column, independent of which caption is showing.
                void FitInstalled()
                {
                    double available = shortcuts.ColumnDefinitions[1].ActualWidth;
                    // A right-aligned list group measures to its own caption.
                    // Read the outer slot so a wider row can expand it again.
                    if (!card) available = actions.ColumnDefinitions[0].ActualWidth - shortcuts.ColumnDefinitions[0].ActualWidth;
                    double insets = installed.Padding.Left + installed.Padding.Right
                        + installed.BorderThickness.Left + installed.BorderThickness.Right
                        + countLabel.ActualWidth + countLabel.Margin.Left;
                    bool constrained = actions.ColumnDefinitions[0].Width.GridUnitType == GridUnitType.Star;
                    bool narrow = false;
                    if (card || wrapped || (constrained && available < "導入済みアセット".Length * caption.FontSize + insets))
                    {
                        if (actions.ActualWidth <= 0 || launch.ActualWidth <= 0 || more.ActualWidth <= 0) return;
                        var layout = ProjectBrowseModel.CardFooter(actions.ActualWidth, shortcuts.ColumnDefinitions[0].ActualWidth,
                            launch.ActualWidth + more.ActualWidth + 2 * actions.ColumnSpacing, insets, caption.FontSize);
                        // A list returning to a wide Auto column must first
                        // unwrap to measure both groups at their natural width.
                        if (!constrained) layout = (false, false);
                        if (wrapped != layout.Wrap)
                        {
                            wrapped = layout.Wrap;
                            actions.RowSpacing = wrapped ? 6 : 0;
                            Grid.SetColumnSpan(shortcuts, wrapped ? 3 : 1);
                            Grid.SetRow(launch, wrapped ? 1 : 0);
                            Grid.SetRow(more, wrapped ? 1 : 0);
                        }
                        narrow = layout.Compact;
                    }
                    if (compact == narrow) return;
                    compact = narrow;
                    UpdateInstalled();
                }
                shortcuts.SizeChanged += (_, _) => FitInstalled();
                countLabel.SizeChanged += (_, _) => FitInstalled();
                history?.Attach(shortcuts, project.Id, status =>
                {
                    flags.Children.Insert(historyIndex, ProjectBadge("履歴 " + status, running: status == "記録中"));
                    flags.Visibility = Visibility.Visible;
                    void OpenTrialHistory()
                    {
                        if (!shortcuts.IsLoaded) return;
                        if (history.Select(project.Id)) navigate(Section.History);
                    }
                    var hint = $"{TrialHistoryLabel}（{status}）";
                    offerTrialHistory(hint, OpenTrialHistory);
                    var button = Command("履歴", OpenTrialHistory);
                    button.Style = actionStyle;
                    SizeProjectCommand(button);
                    button.Margin = new(0, 0, 4, 0);
                    AutomationProperties.SetName(button, project.Name + "　" + hint);
                    ToolTipService.SetToolTip(button, hint);
                    button.SizeChanged += (_, _) => FitInstalled();
                    shortcuts.Children.Insert(0, button);
                });
            }
            SizeProjectCommand(launch);
            Place(actions, launch, 1);
        }
        Place(actions, more, 2);
        foreach (var button in actions.Children.OfType<Button>()) button.Style = actionStyle;

        if (card)
        {
            var tile = new Grid { RowSpacing = 10, Margin = new(1) };
            tile.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            tile.RowDefinitions.Add(new RowDefinition { Height = Star });
            tile.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            tile.Children.Add(picture);
            content.Margin = new(12, 0, 12, 0);
            content.VerticalAlignment = VerticalAlignment.Top;
            Place(tile, content, 0, 1);
            var footer = new Grid();
            StyleProjectFooter(footer);
            footer.Children.Add(actions);
            Place(tile, footer, 0, 2);
            frame.Children.Add(tile);
        }
        else
        {
            var row = Line(GridLength.Auto, Star, GridLength.Auto);
            row.Margin = new(12, 8, 12, 8);
            row.ColumnSpacing = 12;
            row.RowSpacing = 6;
            row.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            row.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            picture.VerticalAlignment = VerticalAlignment.Center;
            row.Children.Add(picture);
            Place(row, content, 1);
            Place(row, actions, 2);
            actions.HorizontalAlignment = HorizontalAlignment.Right;
            row.SizeChanged += (_, e) =>
            {
                bool narrow = e.NewSize.Width < 560;
                Grid.SetColumnSpan(content, narrow ? 2 : 1);
                Grid.SetRow(actions, narrow ? 1 : 0);
                Grid.SetColumn(actions, narrow ? 0 : 2);
                Grid.SetColumnSpan(actions, narrow ? 3 : 1);
                // In a second row, give the count only the space left by launch
                // and the menu. An Auto column would measure it without a limit.
                actions.HorizontalAlignment = narrow ? HorizontalAlignment.Stretch : HorizontalAlignment.Right;
                actions.ColumnDefinitions[0].Width = narrow ? Star : GridLength.Auto;
            };
            frame.Children.Add(row);
        }
        return BindProjectHints(frame, picture, title, card, InspectionDisplay.Label(project.ProjectFolder),
            PictureSource(project, related));
    }
}
