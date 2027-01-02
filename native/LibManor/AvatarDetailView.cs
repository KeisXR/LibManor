using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.ApplicationModel.DataTransfer;

namespace LibManor;

public sealed partial class MainPage
{
    private FrameworkElement AvatarPage(Avatar avatar)
    {
        var state = workspace.State;
        var context = new AvatarItemContext(this, avatar, state);
        var controls = new LibraryPages.AvatarControls(
            () => Navigate(new(Screen.Avatars)),
            genre => Navigate(new(Screen.Assets), () =>
            {
                workspace.ResetFilters();
                workspace.Avatar = state.KeyFor(avatar);
                workspace.Genre = genre;
            }),
            AvatarMenu(avatar, false),
            client.Host == null ? null : AddAvatarItem(avatar),
            client.Host != null && avatar.Owned ? AvatarFiles(context) : null,
            client.Host == null ? null : AvatarActions(avatar),
            AvatarSetStrip(avatar), OpenProject, () => Navigate(new(Screen.Projects)), OpenAvatar,
            context, AvatarPictures(avatar),
            client.Host != null && !avatar.IsBuiltin ? MergeAvatarSection(avatar) : null);
        return LibraryPages.AvatarDetail(state, avatar, controls, libraryView,
            prefs.AvatarHeroHeight, prefs.AvatarItemsExpanded,
            expanded => { prefs.AvatarItemsExpanded = expanded; SavePreferences(); });
    }

    private void CopyLibraryText(string label, string value)
    {
        try
        {
            var data = new DataPackage();
            data.SetText(value);
            Clipboard.SetContent(data);
            LiveMessage(label + "をコピーしました。");
        }
        catch (Exception) { LiveMessage("コピーできませんでした。", InfoBarSeverity.Error); }
    }

    private MenuFlyout AvatarMenu(Avatar avatar, bool list)
    {
        var menu = new MenuFlyout();
        if (list) ActionItem(menu, "詳細を開く", () => OpenAvatar(avatar));
        if (client.Host != null)
            ActionItem(menu, "対応表でこのアバターを編集", () => LiveWork("アバター情報", () => EditKnowledge(false, avatar.Id)));
        if (list && client.Host != null)
            ActionItem(menu, "ヒーロー画像を変更…", () => LiveWork("ヒーロー画像", () => ChangePicture(avatar.Id, null, false)));
        ActionItem(menu, "アバター名をコピー", () => CopyLibraryText("アバター名", avatar.Name));
        if (avatar.Owned)
        {
            menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, prefs.Avatars.Contains(avatar.Id) ? "固定を解除" : "よく使う項目に固定",
                () => TogglePin(prefs.Avatars, avatar.Id));
            if (client.Host != null)
                ActionItem(menu, "本体登録の取消・固定解除", () => LiveWork("本体登録の確認", () => ManageOwnedBody(avatar)));
        }
        if (client.Host != null && !avatar.IsBuiltin)
        {
            menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, "このアバターを削除", () => LiveWork("アバターを削除", async () =>
                await ChangeAvatar(avatar.Id, null)));
        }
        return menu;
    }

    private Button AddAvatarItem(Avatar avatar)
    {
        var search = new TextBox { PlaceholderText = "商品を検索" };
        AutomationProperties.SetName(search, "追加する商品を検索");
        var choices = new StackPanel { Spacing = 4 };
        var panel = new StackPanel { Spacing = 8, Width = 316 };
        panel.Children.Add(search);
        panel.Children.Add(new ScrollViewer { Content = choices, MaxHeight = 280 });
        var flyout = new Flyout { Content = panel };
        var button = new Button { Content = "アイテムを追加", Flyout = flyout };
        void Display()
        {
            var terms = Workspace.Fold(search.Text).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            var filtered = workspace.State.Items.Where(a => a.Coverage?.Linked.Contains(avatar.Id) != true &&
                terms.All(Workspace.Fold($"{a.Title} {a.Shop} {a.Id}").Contains)).ToArray();
            choices.Children.Clear();
            if (filtered.Length == 0) { choices.Children.Add(Paragraph("追加できる商品がありません。")); return; }
            int shown = 0;
            var more = new Button();
            void Append()
            {
                if (shown > 0) choices.Children.Remove(more);
                int end = Math.Min(filtered.Length, shown + 30);
                while (shown < end)
                {
                    var item = filtered[shown++];
                    var action = InspectorRow(Label(item.Title), item.Title);
                    ToolTipService.SetToolTip(action, $"{item.Title}\n{item.Shop}　{item.Id}");
                    action.Click += (_, _) =>
                    {
                        flyout.Hide();
                        LiveWork("アイテムを追加", async () =>
                        {
                            await Host.Send(new JsonObject { ["op"] = "attachProduct", ["id"] = item.Id, ["avatarId"] = avatar.Id });
                            await ReloadLive();
                            LiveMessage("アイテムを追加しました。");
                        });
                    };
                    choices.Children.Add(action);
                }
                if (shown == filtered.Length) return;
                more.Content = $"さらに表示　残り {filtered.Length - shown} 件";
                choices.Children.Add(more);
            }
            more.Click += (_, _) => Append();
            Append();
        }
        search.TextChanged += (_, _) => Display();
        flyout.Opened += (_, _) => { Display(); search.Focus(FocusState.Programmatic); };
        return button;
    }

    private void AddAvatarFileRows(StackPanel list, string id, string title, JsonElement[] choices,
        JsonElement config, long? size, Action<string, Func<Task>> run)
    {
        // Keep the host's exact rows (including same-name editions). Sort
        // before paging so a local Unity action can't fall behind downloads.
        static bool Missing(JsonElement file) => FileActionFilter.InScope(file, FileActionScope.Missing);
        var present = choices.Where(file => !Missing(file))
            .OrderByDescending(file => FileActionFilter.InScope(file, FileActionScope.Unity))
            .ThenByDescending(file => FileActionFilter.InScope(file, FileActionScope.Local)).ToArray();
        var missing = choices.Where(Missing).ToLookup(file => file.Flag("superseded"));
        var rows = new StackPanel { Spacing = 10 };
        var shortcuts = new List<Button>();
        MoreRows? more = null;
        bool missingExpanded = false, previousExpanded = false;
        UIElement Row(JsonElement file) => LiveFileLine(id, title, file, config, size, run, registerUnity: shortcuts.Add);
        void Draw(string text)
        {
            var search = new LibrarySearch(text);
            bool Matches(JsonElement file) => FileActionFilter.Matches(file, search, FileActionScope.All, "");
            var available = present.Where(Matches).ToArray();
            var pending = missing[false].Where(Matches).ToArray();
            var previous = missing[true].Where(Matches).ToArray();
            shortcuts.Clear();
            rows.Children.Clear();
            more = AppendBatch(rows, available, Row);
            if (available.Length + pending.Length + previous.Length == 0)
                rows.Children.Add(InspectorNote("条件に合うファイルはありません。"));
            // Match DownloadFiles, but expose search hits without another click.
            bool searching = search.Terms.Length > 0;
            if (pending.Length >= 4 && !searching)
                Fold("未ダウンロード", pending, missingExpanded, value => missingExpanded = value);
            else if (pending.Length > 0) AppendBatch(rows, pending, Row);
            if (previous.Length == 0) return;
            if (searching)
            {
                rows.Children.Add(InspectorNote($"以前のファイル {previous.Length}件"));
                AppendBatch(rows, previous, Row);
            }
            else Fold("以前のファイル", previous, previousExpanded, value => previousExpanded = value);
        }
        void Fold(string label, JsonElement[] group, bool expanded, Action<bool> remember)
        {
            var body = new StackPanel { Spacing = 10 };
            var fold = new Expander
            {
                Header = $"{label} {group.Length}件", Content = body, IsExpanded = expanded,
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            if (expanded) AppendBatch(body, group, Row);
            fold.Expanding += (_, _) =>
            {
                remember(true);
                if (body.Children.Count == 0) AppendBatch(body, group, Row);
            };
            fold.Collapsed += (_, _) => remember(false);
            rows.Children.Add(fold);
        }
        if (choices.Length >= 4)
        {
            var panel = new StackPanel { Spacing = 8 };
            var query = new TextBox { PlaceholderText = "本体ファイルをファイル名・版名で絞り込む" };
            AutomationProperties.SetName(query, title + " の本体ファイルを絞り込む");
            var input = query.WatchFilter();
            input.Changed += Draw;
            panel.Children.Add(query);
            panel.Children.Add(rows);
            BindFileKeys(panel, query, input, shortcuts, () => more);
            list.Children.Add(panel);
        }
        else list.Children.Add(rows);
        Draw("");
    }

    private FrameworkElement AvatarFiles(AvatarItemContext context)
    {
        var host = Host;
        var list = new StackPanel { Spacing = 10, Margin = new(22, 0, 0, 4) };
        bool expanded = prefs.AvatarFilesExpanded;
        var arrow = new FontIcon { FontSize = 12 };
        var meta = Label("", 13);
        meta.Opacity = .74;
        var toggle = new Button
        {
            Style = (Style)Resources["Quiet"], Padding = new(0, 4, 4, 4),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left,
            Content = LibraryPages.Strip(arrow, Label("アセットファイル", 15), meta)
        };
        var files = new StackPanel { Spacing = 8, Children = { toggle, list } };
        void Header()
        {
            arrow.Glyph = expanded ? "\uE70D" : "\uE76C";
            list.Visibility = If(expanded);
            AutomationProperties.SetName(toggle, expanded ? "アセットファイルを閉じる" : "アセットファイルを開く");
            AutomationProperties.SetHelpText(toggle, meta.Text);
        }
        Header();
        int revision = 0;
        void Run(string label, Func<Task> action) => LiveWork(label, action, compact: true);
        async Task Read()
        {
            if (!files.IsLoaded || client.Host != host) return;
            int ticket = ++revision;
            bool Current() => files.IsLoaded && ticket == revision && client.Host == host;
            list.Children.Clear();
            list.Children.Add(InspectorNote("本体の配布ファイルを確認しています…"));
            try
            {
                var products = (await context.Details()).Rows("products");
                if (!Current()) return;
                if (products.Length == 0) { files.Visibility = Visibility.Collapsed; return; }
                long count = products.Sum(p => p.Number("fileCount"));
                long bytes = products.Sum(p => p.Number("fileBytes"));
                meta.Text = $"{count:N0} ファイル" + (bytes > 0 ? "・" + FormatSize(bytes) : "");
                Header();
                // Read location and remote status only while the file list is visible.
                if (!expanded) return;
                var config = await Request("status");
                if (!Current() || !expanded) return;
                list.Children.Clear();
                foreach (var product in products)
                {
                    string id = product.Text("id"), title = product.Text("title");
                    var choices = (await FileChoices(id, config)).EnumerateArray().ToArray();
                    if (!Current() || !expanded) return;
                    if (products.Length > 1) list.Children.Add(InspectorHeading(title));
                    if (choices.Length > 0)
                    {
                        long? size = choices.Length == 1 && product.Number("fileCount") == 1 ? product.Number("fileBytes") : null;
                        AddAvatarFileRows(list, id, title, choices, config, size, Run);
                    }
                    // The avatar heading counts registered folders, but FileChoices
                    // deliberately excludes directories, even ones named *.zip.
                    if (product.Number("fileCount") > 0)
                    {
                        string[] names;
                        try
                        {
                            var folders = await Request("productFolders", id);
                            if (!Current() || !expanded) return;
                            names = folders.EnumerateArray().Select(f => f.Text("file"))
                                .Where(name => name.Length > 0).Distinct(StringComparer.Ordinal).ToArray();
                        }
                        catch (InvalidOperationException error)
                        {
                            if (!Current() || !expanded) return;
                            // A disconnected folder must not hide usable files.
                            list.Children.Add(InspectorNote(error.Message));
                            list.Children.Add(Operation("再読み込み", Read));
                            continue;
                        }
                        if (names.Length > 0)
                        {
                            // Resolve again on click, including a chooser for duplicate names.
                            var owner = new Asset { Id = id, Title = title, FolderNames = names };
                            AppendBatch(list, names, name => FileActionFolder(owner, name, Run));
                        }
                        else if (choices.Length == 0)
                        {
                            list.Children.Add(InspectorNote("登録した保存先を確認できません。接続を確認してください。"));
                            list.Children.Add(Operation("再読み込み", Read));
                        }
                    }
                    else if (choices.Length == 0)
                    {
                        var kind = await FileCheckKind(id, config);
                        if (!Current() || !expanded) return;
                        MissingFileActions(list, id, title, kind, config, Run);
                    }
                }
            }
            catch (Exception error)
            {
                if (!Current()) return;
                list.Children.Clear();
                list.Children.Add(Paragraph(error is InvalidOperationException ? error.Message : "本体の商品情報を取得できませんでした。"));
                list.Children.Add(Operation("再読み込み", Read));
            }
        }
        toggle.Click += async (_, _) =>
        {
            prefs.AvatarFilesExpanded = expanded = !expanded;
            Header();
            SavePreferences();
            if (expanded) await Read();
        };
        files.Loaded += async (_, _) => await Read();
        files.Unloaded += (_, _) => revision++;
        return files;
    }

    private FrameworkElement AvatarSetStrip(Avatar avatar)
    {
        var state = workspace.State;
        var sets = SetBrowseIndex.BrowseOrder(state.Sets.Where(s =>
            s.AvatarIds.Length == 0 || s.AvatarIds.Contains(avatar.Id))).ToArray();
        if (sets.Length == 0)
        {
            var actions = LibraryPages.Strip(LiveButton("＋ 新規セット", () => CreateSetFromPage(avatar.Id)),
                LiveButton("汎用セットを作成", () => CreateSetFromPage(null)));
            return LibraryPages.Band(Label("マイセット　まだセットがありません"), actions, 520);
        }
        var products = state.Items.Concat(state.Worlds).ToLookup(a => a.Id);
        var host = new StackPanel { Spacing = 8 };
        foreach (bool generic in new[] { false, true })
        {
            var lane = sets.Where(s => (s.AvatarIds.Length == 0) == generic).ToArray();
            string label = generic ? "汎用セット" : avatar.Name + "のセット";
            var create = LiveButton("＋", () => CreateSetFromPage(generic ? null : avatar.Id));
            AutomationProperties.SetName(create, label + "を新規作成");
            ToolTipService.SetToolTip(create, label + "を新規作成");
            var viewAll = LiveButton("すべて見る", () =>
            {
                libraryView.SetTab = generic ? 3 : 0;
                libraryView.SetTarget = generic ? "" : avatar.Id;
                libraryView.Sets.Query = "";
                libraryView.Sets.Reset();
                Navigate(new(Screen.Sets));
            });
            host.Children.Add(LibraryPages.Line(Label($"{label}　{lane.Length}", 16), LibraryPages.Strip(viewAll, create)));
            if (lane.Length == 0) { host.Children.Add(Label("まだセットがありません。", 13)); continue; }
            host.Children.Add(LibraryPages.Tiles(lane.Take(3).Select(s =>
            {
                var info = new StackPanel { Spacing = 2 };
                info.Children.Add(Label(s.Name));
                info.Children.Add(Label($"{s.Ids.Length}点" + (s.Pinned ? "　ピン留め" : ""), 12));
                var cover = LibraryPages.Cover(s, s.Ids.SelectMany(id => products[id]), 40);
                var card = InspectorRow(LibraryPages.Line(cover, info, false), s.Name);
                if (!s.ReadOnly) BindSetDrop(card, s);
                card.Click += (_, _) => OpenSet(s.Id);
                card.RightTapped += (_, e) => { e.Handled = true; ShowSetMenu(card, s); };
                return card;
            }), 176));
        }
        return host;
    }

    // Changing folders leaves the avatar page (including its search and scroll) in place.
    // Only subscribe while a card is on the page: filtering can recreate whole groups.
    private event Action? AvatarQuickActionsChanged;
    private void SyncAvatarQuickActions() => AvatarQuickActionsChanged?.Invoke();

    private FrameworkElement AvatarSetAction(Asset item)
    {
        var state = workspace.State;
        if (editingSetId == null)
        {
            var choose = LiveButton("＋", async () =>
            {
                if (editingSetId == null && ReferenceEquals(state, workspace.State)) await QuickAddProduct(item);
            });
            AutomationProperties.SetName(choose, item.Title + "をセットに追加");
            ToolTipService.SetToolTip(choose, "セットに追加");
            return choose;
        }

        var toggle = new ToggleButton { MinWidth = 88, Padding = new(8, 4, 8, 4) };
        AssetSet? target = null;
        string? folderId = null;
        bool included = false;
        void Update()
        {
            target = state.Sets.FirstOrDefault(s => !s.ReadOnly && s.Id == editingSetId);
            folderId = editingFolderId;
            var folder = target?.Folders.FirstOrDefault(f => f.Id == folderId);
            if (target == null || (folderId != null && folder == null) || !ReferenceEquals(state, workspace.State))
            {
                toggle.IsEnabled = false;
                return;
            }
            toggle.IsEnabled = true;
            included = target.IdsIn(folderId).Contains(item.Id);
            var name = folder == null ? target.Name : $"{target.Name} / {folder.Name}";
            var hint = included ? $"「{name}」から外す" : $"「{name}」に追加";
            toggle.IsChecked = included;
            toggle.Content = included ? "✓ 追加済み" : "＋ 追加";
            AutomationProperties.SetName(toggle, item.Title + "を" + hint);
            ToolTipService.SetToolTip(toggle, hint);
        }
        toggle.Loaded += (_, _) => { AvatarQuickActionsChanged += Update; Update(); };
        toggle.Unloaded += (_, _) => AvatarQuickActionsChanged -= Update;
        toggle.Click += async (_, _) =>
        {
            // ToggleButton changes before Click. Only show a change after the host accepts it.
            toggle.IsChecked = included;
            if (busy || target == null || !ReferenceEquals(state, workspace.State) ||
                target.Id != editingSetId || folderId != editingFolderId) return;
            if (included) await RemoveSetEntries(target, [item.Id], folderId, quick: true);
            else await AddProductsToSet(target, folderId, [item]);
        };
        Update();
        return toggle;
    }

    // The status belongs to the visible file selection. A different edition of
    // this product can be saved even when the one being searched for is not.
    private Button AvatarFileMark(Asset item, LibrarySearch.Product? match, FrameworkElement files)
    {
        var entries = ExplorerEntry.From(match);
        var status = entries switch
        {
            [] => item.Status,
            [{ Ambiguous: true } shared] => ExplorerLabels.AmbiguousStatus(item, shared),
            [var single] => single.Status,
            _ => $"{entries.Length}件一致"
        };
        var mark = FileLink(status, () => files.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false }));
        mark.FontSize = 12;
        bool local = entries.Length == 0 ? item.Saved : entries is [{ Saved: true }];
        mark.Foreground = SettingsBrush(local ? "GoodBrush" : "MutedBrush");
        var target = entries is [var entry] ? InspectionDisplay.Label(entry.Label) : item.Title;
        var hint = target + " の" + (entries.Length > 0 ? "一致した" : "") + "ファイル欄へ移動";
        ToolTipService.SetToolTip(mark, hint);
        void Show(string text)
        {
            mark.Content = text;
            AutomationProperties.SetName(mark, hint + "　" + text);
        }
        Show(status);
        // Product-only remote hints cannot identify a named file or a shared edition.
        if (workspace.State.RemoteConfigured && !local &&
            (entries.Length == 0 && item.Files.Length > 0 || entries is [{ Probe: true }]))
            TrackRemoteItem(mark, item.Id, value => Show(value switch
            {
                "unity" => "リモートのみ",
                "remote" when entries.Length == 0 => "リモートのみ",
                "offline" => "リモート確認不可",
                "pending" => "確認中…",
                _ => status
            }), entries is [var file] ? [file.Name] : null);
        return mark;
    }

    // The compact file list can fold later matches. Keep those local sources
    // accessible at the top, without offering files outside the current search.
    private Button? AvatarSavedMatches(Asset item, LibrarySearch.Product match)
    {
        var entries = ExplorerEntry.From(match);
        if (entries is [var single] && single.SavedEditions().Length < 2) return null;
        var local = entries.Where(entry => !entry.Folder && UnityMenuName(entry.Name) &&
            (entry.Saved || entry.SavedEditions().Length > 0)).ToArray();
        // An empty scope means "entire product" to DownloadStatusAction.
        if (local.Length == 0) return null;
        var button = DownloadStatusAction(item, local);
        // Only relabel the fallback menu. The direct picker already describes
        // the exact saved editions it will show, including same-name files.
        if (button?.Flyout is MenuFlyout && local.Length > 1)
        {
            button.Content = "Unity…";
            button.Style = (Style)Resources["FileShortcutStyle"];
            var label = item.Title + "の一致した保存済みファイルから選んでUnityで開く";
            AutomationProperties.SetName(button, label);
            ToolTipService.SetToolTip(button, label);
        }
        return button;
    }

    private FrameworkElement AvatarItem(Avatar avatar, Asset item, AvatarItemContext context, bool independent = false)
    {
        var info = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        var title = Label(item.Title, 15);
        title.TextWrapping = TextWrapping.Wrap;
        title.MaxLines = 2;
        title.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
        var flags = new CommandStrip { Spacing = 5 };
        flags.Children.Add(title);
        var inherited = item.Coverage?.Inherited.Contains(avatar.Id) == true;
        var unset = item.Coverage?.Unset.Contains(avatar.Id) == true;
        var details = new[] { item.Shop, inherited ? "同じ素体" : "", item.Coverage?.Generic == true ? "汎用" : "" };
        if (item.Manual) flags.Children.Add(CardBadge("手動"));
        if (unset) flags.Children.Add(CardBadge("対応版未設定"));
        if (item.Unpublished) flags.Children.Add(CardBadge("非公開"));
        if (item.IsFree) flags.Children.Add(CardBadge("無料"));
        if (item.IsAdult) flags.Children.Add(CardBadge("R-18"));
        flags.Children.Add(context.InstallMark(item));
        info.Children.Add(flags);
        info.Children.Add(InspectorNote(string.Join(" ・ ", details.Where(s => s.Length > 0))));
        var preview = InspectorRow(LibraryPages.Line(AssetRow.Artwork(item, 64), info, false), item.Title);
        var fileMatch = independent ? null : context.MatchAvatarFiles(item);
        void Preview() => ShowAvatarProduct(item, fileMatch);
        preview.Click += (_, _) => Preview();
        BindPreviewSelection(preview, () => panelProduct is { } choice && choice.Source == route &&
            choice.Id == item.Id && (choice.Avatar == null ? fileMatch == null :
                choice.Avatar.Matches(fileMatch) && choice.Avatar.Resolve(item) != null));
        bool catalogOnly = fileMatch is { Variation: true, MatchedFiles.Length: 0, MatchedFolders.Length: 0 };
        var more = new Button();
        LibraryPages.IconButton(more, item.Title + "の操作", "\uE712");
        more.Flyout = ProductMenu(item, Preview, showLocation: true, fileMatch: fileMatch, cardActions: true);
        preview.ContextFlyout = ProductMenu(item, Preview, showLocation: true, fileMatch: fileMatch);
        var actions = new CommandStrip { Spacing = 5 };
        // A single named file already has a direct action beside its name.
        // A match for an unsaved file must never open a different saved edition.
        bool shortcut = fileMatch == null && client.Host != null && item.Saved && item.Files.Length != 1 && item.FileDetails.Length > 0;
        if (shortcut)
        {
            var savedButton = MixedSavedShortcut(item, _ => route.Kind == Screen.Avatar && route.Key == avatar.Id &&
                (independent || context.MatchAvatarFiles(item) == null), general: "Unityで開く");
            actions.Children.Add(savedButton ?? FileShortcut(item));
        }
        else if (client.Host != null && fileMatch is { MatchedFiles.Length: > 0 } &&
            AvatarSavedMatches(item, fileMatch) is { } saved)
        {
            actions.Children.Add(saved);
            shortcut = true;
        }
        actions.Children.Add(AvatarSetAction(item));
        actions.Children.Add(BoothButton(item));
        actions.Children.Add(more);
        var row = LibraryPages.Band(preview, actions, shortcut ? 720 : 600);
        BindProductDrag(preview, item);
        var card = new StackPanel { Spacing = 3 };
        card.Children.Add(row);
        if (unset && client.Host != null)
            card.Children.Add(FileLink("購入した対応版を設定…", () => LiveWork("購入した対応版", () => EditProduct(item))));
        if (item.Variations.Length > 0)
        {
            var editions = new CommandStrip { Spacing = 5 };
            foreach (var variation in item.Variations)
                editions.Children.Add(CardBadge(variation.Name + (variation.Owned ? "" : "　未購入"), !variation.Owned));
            info.Children.Add(editions);
        }
        if (catalogOnly)
        {
            card.Children.Add(InspectorNote("版名に一致しました。該当する配布ファイルは特定できません。"));
            actions.Children.Insert(0, FileLink("商品の全ファイルを見る", () => ShowAvatarProduct(item, null, Panel.Files)));
        }
        else if (client.Host != null || item.Files.Length > 0 || item.FolderNames.Length > 0)
        {
            var files = AvatarFiles(item, fileMatch);
            card.Children.Add(files);
            // Keep the interactive mark outside the preview button so keyboard
            // activation scrolls this card without changing the panel selection.
            actions.Children.Insert(0, AvatarFileMark(item, fileMatch, files));
        }
        else flags.Children.Add(Label(item.Status, 12));
        var frame = new Border
        {
            Child = card, Padding = new Thickness(6, 4, 8, 5), CornerRadius = new CornerRadius(7),
            BorderThickness = new Thickness(1), BorderBrush = SettingsBrush("RuleBrush"),
            Background = SettingsBrush("CardBackgroundFillColorDefaultBrush")
        };
        // The preview already owns its native context menu. Reuse that same
        // file match for the card's whitespace and the other action buttons.
        frame.RightTapped += (_, e) =>
        {
            if (e.Handled || e.OriginalSource is not DependencyObject source || ChildOwnsContext(source, frame) ||
                preview.ContextFlyout is not MenuFlyout menu) return;
            e.Handled = true;
            menu.ShowAt(frame, e.GetPosition(frame));
        };
        frame.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || !ProductMenuKey(e) || e.OriginalSource is not DependencyObject source ||
                ChildOwnsContext(source, frame) || preview.ContextFlyout is not MenuFlyout menu) return;
            e.Handled = true;
            menu.ShowAt(Ancestor<ButtonBase>(source) ?? (FrameworkElement)frame);
        };
        return frame;
    }
}
