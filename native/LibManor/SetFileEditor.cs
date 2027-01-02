using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

public sealed partial class MainPage
{
    // The same product can occur at the root and in several independent folders.
    // Keep expanded rows open when a successful mutation refreshes the snapshot.
    private readonly HashSet<(string Set, string? Folder, string Product)> expandedSetFiles = [];
    private readonly Dictionary<(string Set, string? Folder, string Product), (string Query, bool OnlyRecorded)> setFileFilters = [];

    private FrameworkElement SetEntryInfo(Asset item, string[] recorded)
    {
        var info = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 2 };
        var heading = new CommandStrip { Spacing = 6 };
        var title = InspectorHeading(item.Title);
        title.IsTextSelectionEnabled = false;
        heading.Children.Add(title);
        if (item.IsAdult)
        {
            var adult = CardBadge("R-18");
            if (adult.Child is TextBlock label &&
                Application.Current.Resources.TryGetValue("SystemFillColorCriticalBrush", out var color) &&
                color is Brush brush) label.Foreground = brush;
            heading.Children.Add(adult);
        }
        if (item.Unpublished) heading.Children.Add(CardBadge("非公開"));
        info.Children.Add(heading);
        var meta = InspectorNote(string.Join("　", new[] { item.Shop, item.Genre, item.Status }
            .Where(s => !string.IsNullOrWhiteSpace(s))));
        meta.FontSize = 12;
        info.Children.Add(meta);
        if (recorded.Length == 0) return info;

        var chips = new CommandStrip { Spacing = 4, Margin = new(0, 4, 0, 0) };
        AutomationProperties.SetName(chips, "指定した使用ファイル");
        foreach (var name in recorded)
        {
            var chip = CardBadge(name);
            chip.Padding = new(6, 1, 6, 1);
            if (chip.Child is TextBlock text) text.Foreground = SettingsBrush("MutedBrush");
            chips.Children.Add(chip);
        }
        info.Children.Add(chips);
        return info;
    }

    private FrameworkElement SetEditionButtons(AssetSet set, string? folderId, Asset item, AssetFile file,
        AssetFile[] saved, LibrarySearch filter, CheckBox check, FrameworkElement status)
    {
        var state = workspace.State;
        var owner = client.Host;
        var actions = new CommandStrip { Spacing = 5, Margin = new(30, 0, 0, 3) };
        bool Current() => owner != null && client.Host == owner && workspace.State == state &&
            ReferenceEquals(workspace.CurrentSet, set) && set.IdsIn(folderId).Contains(item.Id) &&
            check.IsLoaded && expandedSetFiles.Contains((set.Id, folderId, item.Id));
        // Keep recording the whole filename, but a launch and its Back list
        // must match all search terms on the same local edition.
        var offered = filter.Terms.Length == 0 ? saved :
            saved.Where(edition => filter.Matches(file.Name + "\n" + edition.Variation)).ToArray();
        if (saved.Length == 0)
            actions.Children.Add(InspectorNote("版ごとの保存状態は「すべての版」で確認できます。"));
        else if (offered.Length == 0)
            actions.Children.Add(InspectorNote("検索に一致する保存済みの版はありません。"));
        else if (offered.Length < saved.Length)
            actions.Children.Add(InspectorNote($"一致する保存済みの版　{offered.Length:N0} / {saved.Length:N0} 件"));
        // The full picker verifies every saved edition of a filename.
        if (offered.Length > 1 && offered.Length == saved.Length)
            actions.Children.Add(SavedPickerButton(item, $"Unity　版を検索（{offered.Length:N0} 件）…",
                $"{InspectionDisplay.Label(file.Name)} の保存済みの版を検索してUnityで開く",
                () => ExplorerShortcut.ForSavedMatches(item, UnityMenuName, offered), Current));
        foreach (var edition in offered)
        {
            var variation = InspectionDisplay.Label(edition.Variation);
            var launch = FileLink("Unity　" + variation, () =>
            {
                if (!Current()) return;
                LiveWork("Unityで開く", async () =>
                {
                    var listing = await FileChoices(item.Id, default);
                    if (!Current()) return;
                    await OpenResolvedEdition(item, edition, listing.EnumerateArray().ToArray(), true, null, offered);
                }, compact: true);
            });
            launch.Style = (Style)Resources["FileShortcutStyle"];
            var label = $"{InspectionDisplay.Label(file.Name)}　{variation}をUnityで開く";
            AutomationProperties.SetName(launch, label);
            ToolTipService.SetToolTip(launch, label + (edition.Bytes is long bytes ? $"　{FormatSize(bytes)}" : ""));
            actions.Children.Add(launch);
        }
        var all = FileLink("すべての版", () =>
        {
            if (Current()) RunFileShortcut(item, file.Name, false);
        });
        AutomationProperties.SetName(all, file.Name + "のすべての版を確認");
        actions.Children.Add(all);
        return new StackPanel { Children = { LibraryPages.Band(check, status, 420), actions } };
    }

    private (ToggleButton Toggle, Border View, Action ToggleOpen) SetFileEditor(AssetSet set, string? folderId, string id,
        Asset? item, LibraryPages.Position position, string[] recorded)
    {
        var key = (set.Id, folderId, id);
        var title = item?.Title ?? $"商品 {id}";
        var scope = $"{folderId ?? ""}/{id}/";
        string caption = recorded.Length == 0 ? "ファイル指定" : $"ファイル ({recorded.Length})";
        var button = new ToggleButton
        {
            Content = LibraryPages.Strip(new FontIcon { Glyph = "\uE8A5", FontSize = 14 }, Paragraph(caption, 13)),
            IsChecked = expandedSetFiles.Contains(key), Padding = new(9, 4, 9, 4), MinHeight = 32
        };
        AutomationProperties.SetName(button, title + "の" + caption);
        ToolTipService.SetToolTip(button, "この商品で使用するファイルを指定");
        position.Track(button, scope);
        if (position.FocusKey == scope && button.IsChecked == true)
            button.Loaded += (_, _) => button.DispatcherQueue.TryEnqueue(() =>
            {
                if (button.IsLoaded && position.FocusKey == scope) button.StartBringIntoView();
            });
        var view = new Border
        {
            Visibility = If(button.IsChecked == true), Margin = new(38, 0, 0, 4), Padding = new(14, 10, 14, 10),
            Background = (Brush)Application.Current.Resources["CardBackgroundFillColorDefaultBrush"],
            BorderBrush = (Brush)Application.Current.Resources["RuleBrush"], BorderThickness = new(1), CornerRadius = new(8)
        };
        async Task<bool> Save(string[] files, AssetFile? replacement = null)
        {
            if (busy || !ReferenceEquals(workspace.CurrentSet, set)) return false;
            view.IsHitTestVisible = false;
            try
            {
                return await Change(async () =>
                {
                    var state = await client.SetProductFilesAsync(set, folderId, id, files);
                    // Only this deliberate save supersedes the prior restriction.
                    // Keep the snapshots held by navigation history and by other folders.
                    if (item == null || !ReferenceEquals(workspace.CurrentSet, set) ||
                        state.Sets.FirstOrDefault(s => s.Id == set.Id) is not { } updated ||
                        !updated.IdsIn(folderId).Contains(id) ||
                        !files.ToHashSet(StringComparer.Ordinal).SetEquals(updated.FilesFor(folderId, id))) return state;
                    if (replacement != null)
                    {
                        if (setFileFilters.TryGetValue(key, out var prior) &&
                            !new LibrarySearch(prior.Query).Matches(replacement.Name + "\n" + replacement.EditionLabels))
                            setFileFilters[key] = ("", prior.OnlyRecorded);
                        position.FocusKey = scope + replacement.Name;
                    }
                    var saved = LibrarySearch.SetFiles.Capture(updated, folderId, item);
                    if (workspace.IsSelected(id) && selectedSetSection == (set.Id, folderId))
                    {
                        checkedSetFiles = new(checkedSetFiles, StringComparer.Ordinal);
                        if (saved == null) checkedSetFiles.Remove(id);
                        else checkedSetFiles[id] = saved;
                    }
                    if (panelProduct is { } direct && direct.Source == route && direct.Id == id &&
                        direct.SetLocation == (set.Id, folderId))
                        panelProduct = direct with { SetFiles = saved };
                    return state;
                }) != null;
            }
            finally { view.IsHitTestVisible = true; }
        }
        FrameworkElement? recordedRow = null;
        void Expand()
        {
            if (view.Child != null) return;
            var body = new StackPanel { Spacing = 5 };
            var header = InspectorHeading("使用ファイルを任意で記録", 13);
            if (recorded.Length == 0) body.Children.Add(header);
            else
            {
                var reset = FileLink("すべての指定を解除", async () =>
                {
                    position.FocusKey = scope;
                    await Save([]);
                });
                AutomationProperties.SetName(reset, title + "のすべての指定を解除");
                body.Children.Add(LibraryPages.Line(header, reset));
            }
            var available = item == null ? [] : FilesOf(item);
            // The set stores exact filenames. A shared name has one checkbox,
            // even when several editions are listed alongside it.
            // Pin recorded names in their original order for display only.
            // Always append/remove from the full record, never the search results.
            var order = recorded.Distinct(StringComparer.Ordinal).Select((name, index) => (name, index))
                .ToDictionary(pair => pair.name, pair => pair.index, StringComparer.Ordinal);
            var options = available.OrderByDescending(f => f.Status is "保存済み" or "一部あり")
                .Concat(recorded.Select(name => new AssetFile { Name = name, Status = "記録済み" }))
                .DistinctBy(f => f.Name, StringComparer.Ordinal)
                .OrderBy(f => order.GetValueOrDefault(f.Name, int.MaxValue)).ToArray();
            if (options.Length == 0)
            {
                setFileFilters.Remove(key);
                body.Children.Add(InspectorNote("この商品には選択できるファイル情報がまだありません。"));
                view.Child = body;
                return;
            }
            // Only the live catalog contributes new names. This intentionally
            // ignores the row filter, including the "recorded only" switch.
            var replacements = options.Where(file => !order.ContainsKey(file.Name)).ToArray();
            async Task Replace(AssetFile file, CheckBox check)
            {
                var owner = client;
                bool Current() => !busy && owner == client && check.IsLoaded && expandedSetFiles.Contains(key) &&
                    ReferenceEquals(workspace.CurrentSet, set) && set.IdsIn(folderId).Contains(id) &&
                    recorded.SequenceEqual(set.FilesFor(folderId, id), StringComparer.Ordinal);
                if (!Current()) return;
                // Use only current, name-level hints. This dialog edits a
                // filename and must not start a remote copy or wake a share.
                var remote = workspace.State.RemoteConfigured && !RemoteUnresolved(id)
                    ? OfferedRemoteFiles(id)?.ToHashSet(StringComparer.Ordinal) : null;
                string Location(AssetFile candidate) => candidate.Status switch
                {
                    "保存済み" => "ローカル",
                    "未取得" when workspace.State.RemoteConfigured && UnityMenuName(candidate.Name) =>
                        remote?.Contains(candidate.Name) == true ? "リモート" :
                        RemoteOffline(id) ? "手元になし・接続なし" :
                        RemoteUnresolved(id) ? "手元になし・リモート未確認" : "未ダウンロード",
                    "未取得" => "未ダウンロード",
                    _ => candidate.Status
                };
                string Label(AssetFile candidate) => InspectionDisplay.Label(candidate.Name) +
                    (candidate.EditionLabels.Length > 0 ? $"　{InspectionDisplay.Label(candidate.EditionLabels)}" : "") +
                    $"　{Location(candidate)}";
                int index;
                busy = true;
                try
                {
                    index = await PickOne("使用ファイルの指定を変更", replacements.Select(Label).ToArray(), "指定を変更", -1,
                        $"{InspectionDisplay.Label(title)}\n変更前　{InspectionDisplay.Label(file.Name)}\n" +
                        "この行のファイル名だけを変更します。保存済みのファイルやほかの指定はそのまま残ります。");
                }
                catch (Exception)
                {
                    ShowError("変更するファイルの候補を表示できませんでした。ファイル指定を開き直してください。");
                    return;
                }
                finally { busy = false; ResumeNotices(); }
                if (index < 0 || !Current()) return;
                var next = replacements[index];
                if (SetBrowseIndex.ReplaceRecordedFile(recorded, file.Name, next.Name) is { } files)
                    await Save(files, next);
            }
            FrameworkElement DrawFile(AssetFile file, LibrarySearch filter)
            {
                var chosen = order.ContainsKey(file.Name);
                var editions = file.EditionLabels;
                var option = new TextBlock
                {
                    Text = editions.Length == 0 ? file.Name : $"{file.Name}（{editions}）",
                    FontSize = 13, TextWrapping = TextWrapping.Wrap
                };
                var check = new CheckBox
                {
                    IsChecked = chosen, Content = option, HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Stretch, MinWidth = 0
                };
                AutomationProperties.SetName(check, file.Name + "を使用");
                if (editions.Length > 0) AutomationProperties.SetHelpText(check, editions);
                position.Track(check, scope + file.Name);
                check.Click += async (_, _) =>
                {
                    string[] files = chosen ? recorded.Where(n => n != file.Name).ToArray() : [.. recorded, file.Name];
                    if (!await Save(files)) check.IsChecked = chosen;
                };
                var status = InspectorNote(file.Status switch
                {
                    "保存済み" => "ローカル", "未取得" => "未ダウンロード",
                    "記録済み" => "記録のみ・配布情報なし", _ => file.Status
                });
                status.FontSize = 12;
                status.VerticalAlignment = VerticalAlignment.Center;
                if (file.Status == "保存済み") status.Foreground = SettingsBrush("GoodBrush");
                if (file.Status is "未取得" or "記録済み" &&
                    Application.Current.Resources.TryGetValue("SystemFillColorCautionBrush", out var color) &&
                    color is Brush warning) status.Foreground = warning;
                if (client.Host != null && workspace.State.RemoteConfigured && item != null &&
                    file.Status == "未取得" && UnityMenuName(file.Name))
                {
                    var missingBrush = status.Foreground;
                    TrackRemoteItem(status, id, hint =>
                    {
                        status.Text = hint switch
                        {
                            "unity" => "リモート", "offline" => "接続なし",
                            "pending" => "確認中", _ => "未ダウンロード"
                        };
                        status.Foreground = hint == "missing" ? missingBrush : SettingsBrush("MutedBrush");
                    }, [file.Name]);
                }
                if (file.Bytes is long bytes) ToolTipService.SetToolTip(status, FormatSize(bytes));
                FrameworkElement statusActions = status;
                if (chosen && replacements.Length > 0)
                {
                    var change = FileLink("指定を変更", async () => await Replace(file, check));
                    AutomationProperties.SetName(change, InspectionDisplay.Label(file.Name) + " の指定を変更");
                    statusActions = LibraryPages.Strip(status, change);
                }
                if (client.Host != null && item != null && file.SharedName)
                {
                    var saved = ExplorerEntry.SetEditions(file, DuplicateFileNames(item).Contains(file.Name), UnityMenuName);
                    // A match on edition labels alone cannot authorize an
                    // unscoped filename shortcut in a partial or old catalog.
                    if (saved.Length > 0 || filter.Terms.Length > 0 && !filter.Matches(file.Name) && UnityMenuName(file.Name))
                        return SetEditionButtons(set, folderId, item, file, saved, filter, check, statusActions);
                }
                var action = client.Host != null && item != null && file.Status != "記録済み" &&
                    (file.Status is "保存済み" or "一部あり" || workspace.State.RemoteConfigured)
                    ? LibraryPages.Strip(statusActions, FileShortcut(item, file.Name, compact: true))
                    : statusActions;
                return statusActions == status ? LibraryPages.Line(check, action) : LibraryPages.Band(check, action, 420);
            }
            var choices = new StackPanel { Spacing = 6 };
            var scroll = new ScrollViewer
            {
                Content = choices, MaxHeight = 220, HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            var count = InspectorNote("");
            count.VerticalAlignment = VerticalAlignment.Center;
            var (query, onlyRecorded) = setFileFilters.GetValueOrDefault(key, ("", false));
            bool searchable = options.Length > 1 || options[0].SharedName;
            if (!searchable) query = "";
            if (recorded.Length == 0 || options.Length == 1) onlyRecorded = false;
            var shortcuts = new CommandStrip { Spacing = 6 };
            var reveal = FileLink("");
            var clear = FileLink("すべての候補を表示");
            shortcuts.Children.Add(reveal);
            shortcuts.Children.Add(clear);
            Button? pick = null;
            // One shared name already has its own edition picker on that row.
            if (order.Count > 1 && client.Host != null && item != null &&
                LibrarySearch.SetFiles.Capture(set, folderId, item) is { } selection &&
                SetSavedPicker(item, selection) is { } picker)
            {
                pick = FileLink("指定分を検索してUnityで開く…", () =>
                {
                    if (pick is { IsLoaded: true, Visibility: Visibility.Visible } &&
                        ReferenceEquals(workspace.CurrentSet, set) && expandedSetFiles.Contains(key)) picker.Open();
                });
                AutomationProperties.SetName(pick, title + "の" + picker.Label);
                ToolTipService.SetToolTip(pick, picker.Label);
                shortcuts.Children.Add(pick);
            }
            void Filter()
            {
                if (query.Length == 0 && !onlyRecorded) setFileFilters.Remove(key);
                else setFileFilters[key] = (query, onlyRecorded);
                var search = new LibrarySearch(query);
                var visible = options.Where(file => (!onlyRecorded || order.ContainsKey(file.Name)) &&
                    (search.Terms.Length == 0 || search.Matches(file.Name + "\n" + file.EditionLabels))).ToArray();
                count.Text = $"{visible.Length:N0} / {options.Length:N0} 件";
                // An action covering every saved choice must not appear to operate
                // on just the editions or filenames matched by a text filter.
                var hidden = order.Count - visible.Count(file => order.ContainsKey(file.Name));
                reveal.Content = $"指定分をすべて表示（検索外 {hidden:N0} 件）";
                reveal.Visibility = If(hidden > 0);
                clear.Visibility = If(visible.Length == 0);
                if (pick != null) pick.Visibility = If(search.Terms.Length == 0);
                shortcuts.Visibility = If(hidden > 0 || visible.Length == 0 || pick?.Visibility == Visibility.Visible);
                choices.Children.Clear();
                var focused = Array.FindIndex(visible, file => scope + file.Name == position.FocusKey);
                var firstRecorded = Array.FindIndex(visible, file => order.ContainsKey(file.Name));
                AppendBatch(choices, visible, file => DrawFile(file, search), Math.Max(focused, firstRecorded) + 1);
                recordedRow = null;
                if (firstRecorded >= 0) recordedRow = choices.Children[firstRecorded] as FrameworkElement;
                if (visible.Length == 0) choices.Children.Add(InspectorNote("一致するファイルはありません。"));
                if (scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
            }
            if (searchable)
            {
                var search = new TextBox { Text = query, PlaceholderText = "ファイル名・版名で検索", MinWidth = 0 };
                AutomationProperties.SetName(search, title + "のファイル名・版名で検索");
                position.Track(search, scope + "/search");
                search.WatchSetFilter(text =>
                {
                    if (query == text || !search.IsLoaded || !ReferenceEquals(workspace.CurrentSet, set)) return;
                    query = text;
                    Filter();
                });
                var only = new ToggleButton
                {
                    Content = $"指定済みのみ（{order.Count:N0}）", IsChecked = onlyRecorded,
                    IsEnabled = order.Count > 0, Padding = new(8, 4, 8, 4)
                };
                position.Track(only, scope + "/recorded");
                only.Click += (_, _) =>
                {
                    onlyRecorded = only.IsChecked == true;
                    Filter();
                };
                void ResetFilter(bool recordedOnly)
                {
                    if (!search.IsLoaded || !ReferenceEquals(workspace.CurrentSet, set) || !expandedSetFiles.Contains(key)) return;
                    only.IsChecked = onlyRecorded = recordedOnly;
                    query = "";
                    search.Text = "";
                    Filter();
                    search.Focus(FocusState.Keyboard);
                }
                reveal.Click += (_, _) => ResetFilter(true);
                clear.Click += (_, _) => ResetFilter(false);
                body.Children.Add(options.Length > 1 ? LibraryPages.Line(search, LibraryPages.Strip(count, only)) : search);
            }
            Filter();
            if (options.Any(file => file.SharedName))
                body.Children.Add(InspectorNote("同名の版はファイル名でまとめて記録します。Unity で開いた版は記録されません。"));
            body.Children.Add(shortcuts);
            body.Children.Add(scroll);
            view.Child = body;
        }
        if (button.IsChecked == true) Expand();
        void SetOpen(bool open)
        {
            if (!ReferenceEquals(workspace.CurrentSet, set)) return;
            button.IsChecked = open;
            if (open)
            {
                expandedSetFiles.Add(key);
                Expand();
            }
            else
            {
                expandedSetFiles.Remove(key);
                setFileFilters.Remove(key);
                view.Child = null;
                recordedRow = null;
            }
            view.Visibility = If(open);
            // Reveal the entire row, including edition actions. A background
            // redraw must not scroll the page or move keyboard focus.
            if (open && recordedRow is { } row)
            {
                void Ready(object sender, RoutedEventArgs args)
                {
                    row.Loaded -= Ready;
                    Reveal();
                }
                void Reveal() => row.DispatcherQueue.TryEnqueue(() =>
                {
                    if (!view.IsLoaded || view.Visibility != Visibility.Visible || !expandedSetFiles.Contains(key)) return;
                    view.UpdateLayout();
                    row.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
                });
                if (row.IsLoaded) Reveal();
                else row.Loaded += Ready;
            }
        }
        button.Click += (_, _) => SetOpen(button.IsChecked == true);
        return (button, view, () => SetOpen(button.IsChecked != true));
    }
}
