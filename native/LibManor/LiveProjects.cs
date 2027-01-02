using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private LibraryClient? projectSource;
    private UnityIndexRefresh? visibleProjectCounts;

    // The toolbar remains mounted while searches, filters, card/list mode and
    // row menus change. Refresh the same model objects as a manual scan.
    private void WatchProjectCounts(FrameworkElement toolbar)
    {
        var owner = client;
        var projects = workspace.State.Projects;
        if (owner.Host is not { } host || projectSource != owner ||
            !projects.Any(p => p.State == "ok")) return;
        UnityIndexRefresh? watcher = null;
        bool Current() => toolbar.IsLoaded && route.Kind == Screen.Projects && client == owner &&
            projectSource == owner && owner.Host == host && ReferenceEquals(workspace.State.Projects, projects);
        async Task ReadCounts(Func<bool> latest)
        {
            if (!Current()) return;
            JsonElement response;
            try
            {
                response = await host.Send(new JsonObject { ["op"] = "projects", ["countsOnly"] = true });
            }
            catch (InvalidOperationException) { return; }
            if (!latest() || !Current()) return;
            if (busy)
            {
                _ = watcher?.Changed();
                return;
            }
            owner.Discovery.ApplyCounts(projects, response);
        }
        toolbar.Loaded += (_, _) =>
        {
            if (!Current()) return;
            visibleProjectCounts?.Stop();
            watcher = visibleProjectCounts = new(() => busy, ReadCounts);
            if (owner.Discovery.CountsPending) _ = watcher.Changed();
        };
        toolbar.Unloaded += (_, _) =>
        {
            watcher?.Stop();
            if (visibleProjectCounts == watcher) visibleProjectCounts = null;
        };
    }

    private Task UpdateProjects(JsonElement result, bool list = false) =>
        UpdateProjects(ProjectListing.Read(result), list);

    private async Task UpdateProjects(ProjectListing result, bool list = false)
    {
        client.SetProjects(result);
        projectSource = client;
        hiddenProjects = result.Hidden;
        if (list) SetSource(new(Screen.Projects));
        await ReloadLive();
    }

    private Task DetectProjects() => DetectProjects(announce: true);

    private async Task DetectProjects(bool announce)
    {
        var owner = client;
        var result = await owner.Discovery.ReadAsync(() => Request("projects"));
        if (owner != client || result == null) return;
        await UpdateProjects(result);
        if (!announce || owner != client) return;
        LiveMessage($"プロジェクト {workspace.State.Projects.Length} 件　非表示 {hiddenProjects.Length} 件");
    }

    // A pin, search result or avatar can open a DB-only project before the list
    // is ever shown. ReloadLive rebuilds the current route using the same ID.
    private Action? pendingProjectArrival;

    private FrameworkElement DetectOnArrival(FrameworkElement element)
    {
        var source = client;
        void Detect()
        {
            if (!element.IsLoaded || projectSource == source || source != client || source.Host == null ||
                route.Kind is not (Screen.Projects or Screen.Project or Screen.Avatar or Screen.Search or Screen.History)) return;
            // Dismissing an import picker can still own the host after the
            // user has navigated here. Resume only the current page's lookup.
            if (busy)
            {
                pendingProjectArrival = Detect;
                return;
            }
            bool searching = route.Kind == Screen.Search;
            if (Notice.IsOpen && Notice.Severity == InfoBarSeverity.Error)
            {
                if (searching) searchView?.ProjectLookupFailed?.Invoke();
                return;
            }
            if (route.Kind == Screen.Avatar || searching)
            {
                var snapshot = workspace.State;
                LiveWork("プロジェクトを検出", async () =>
                {
                    try
                    {
                        var result = await source.Discovery.ReadAsync(() => Request("projects"));
                        if (client != source || projectSource == source || result == null || workspace.State != snapshot) return;
                        if (searching)
                        {
                            // Discovery is independent of the query. If typing replaced
                            // the page, refresh only the latest search on this library.
                            if (route.Kind != Screen.Search || searchView?.Results is not { IsLoaded: true } list ||
                                !searchPositions.TryGetValue(route, out var position)) return;
                            if (list.ItemsSource != null && Scroller(list) is { } scroll)
                                position.Offset = scroll.VerticalOffset;
                        }
                        else if (!element.IsLoaded || route.Kind != Screen.Avatar) return;
                        await UpdateProjects(result);
                    }
                    finally
                    {
                        if (searching && client == source && workspace.State == snapshot && route.Kind == Screen.Search)
                            searchView?.ProjectLookupFailed?.Invoke();
                    }
                }, compact: true);
                return;
            }
            // Automatic entry already displays counts on the page. A timed
            // success banner would move the rows under a stationary pointer.
            LiveWork("プロジェクトを検出", () => DetectProjects(announce: false), compact: true);
        }
        element.Loaded += (_, _) => DispatcherQueue.TryEnqueue(Detect);
        element.Unloaded += (_, _) => { if (pendingProjectArrival == Detect) pendingProjectArrival = null; };
        return element;
    }

    private void AddProjectCopyCommands(MenuFlyout menu, UnityProject project, Func<bool> current)
    {
        void Copy(string label, string value)
        {
            if (current()) CopyLibraryText(label, value);
            else LiveMessage("一覧が変わりました。プロジェクトを選び直してください。", InfoBarSeverity.Warning);
        }
        if (Path.IsPathFullyQualified(project.ProjectFolder))
            ActionItem(menu, "パスをコピー", () => Copy("パス", project.ProjectFolder));
        ActionItem(menu, "プロジェクト名をコピー", () => Copy("プロジェクト名", project.Name));
    }

    private FrameworkElement ProjectActions(UnityProject? project, ProjectPages.Section section) =>
        ProjectActions(project, section, null);

    private FrameworkElement IndexStatus(bool prefetch = false)
    {
        var panel = new StackPanel { Spacing = 4, Visibility = Visibility.Collapsed };
        if (client.Host is not { } host) return panel;
        var caption = InspectorNote("");
        var bar = new ProgressBar { HorizontalAlignment = HorizontalAlignment.Stretch };
        panel.Children.Add(caption);
        panel.Children.Add(bar);
        var queue = DispatcherQueue;
        void RefreshStatus()
        {
            var step = host.IndexProgress;
            if (client.Host != host || step == null || (step.Job == "inspection-prefetch") != prefetch)
            {
                panel.Visibility = Visibility.Collapsed;
                return;
            }
            var operation = step.Job switch
            {
                "inspection-prefetch" => "静的検査を先読みしています",
                "unity-index" => "Unity パッケージを調べています",
                _ => "Unity プロジェクトを照合しています"
            };
            caption.Text = step.Total > 0 ? $"{operation}　{step.Current:N0} / {step.Total:N0}" : operation;
            AutomationProperties.SetName(bar, caption.Text);
            bar.IsIndeterminate = step.Total <= 0;
            bar.Maximum = Math.Max(1, step.Total);
            bar.Value = Math.Clamp(step.Current, 0, bar.Maximum);
            panel.Visibility = Visibility.Visible;
        }
        int queued = 0;
        void Changed()
        {
            if (Interlocked.Exchange(ref queued, 1) != 0) return;
            if (!queue.TryEnqueue(() =>
            {
                Interlocked.Exchange(ref queued, 0);
                if (panel.IsLoaded) RefreshStatus();
            })) Interlocked.Exchange(ref queued, 0);
        }
        panel.Loaded += (_, _) => { host.IndexProgressChanged += Changed; RefreshStatus(); };
        panel.Unloaded += (_, _) => host.IndexProgressChanged -= Changed;
        return panel;
    }

    private async Task RemoveProjectRegistration(UnityProject project, Func<bool> current)
    {
        if (project.Source is not ("manual" or "linked") || !current()) return;
        var owner = client;
        var page = route;
        var folder = Path.IsPathFullyQualified(project.ProjectFolder) ? "\n" + InspectionDisplay.Label(project.ProjectFolder) : "";
        if (!await ConfirmLive("一覧から消しますか？",
            $"{project.Name}{folder}\nアバターとの結び付けと専用のサムネイルも外れます。プロジェクトのファイルは残ります。", "一覧から消す") ||
            route != page || !current()) return;

        var result = await Request("projectRemove", project.Id);
        if (!current()) return;
        await UpdateProjects(result, list: route.Kind == Screen.Project && route.Key == project.Id);
        if (owner == client && projectSource == owner && route.Kind == Screen.Projects &&
            !workspace.State.Projects.Any(p => p.Id == project.Id) && !hiddenProjects.Any(p => p.Text("id") == project.Id))
            LiveMessage($"「{project.Name}」を一覧から消しました。");
    }

    private FrameworkElement ProjectActions(UnityProject? project, ProjectPages.Section section, MenuFlyout? searchMenu)
    {
        if (project == null)
        {
            if (section == ProjectPages.Section.EditorHint) return ProjectEditorHint();
            if (section == ProjectPages.Section.IndexProgress) return IndexStatus();
            Button AddFolder() => Operation("フォルダを選んで追加", async () =>
            {
                if (await PickImportPath(true) is not { Length: > 0 } path) return;
                await UpdateProjects(await Host.Send(new JsonObject { ["op"] = "projectAdd", ["path"] = path }));
            });
            if (section == ProjectPages.Section.SourceActions)
            {
                var add = AddFolder();
                if (workspace.State.Projects.Length == 0 && hiddenProjects.Length == 0)
                    add.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
                var commands = new CommandStrip { Spacing = 8 };
                commands.Children.Add(add);
                commands.Children.Add(Operation("読み直す", DetectProjects));
                return commands;
            }
            if (section == ProjectPages.Section.Hidden)
            {
                // Only the project browser can opt into these display rows.
                // Keep them out of pins, normal project actions and Unity targets.
                var hidden = new List<ProjectPages.HiddenInfo>();
                foreach (var entry in hiddenProjects)
                {
                    var owner = client;
                    var avatars = entry.Rows("avatars").Select(a => (Id: a.Text("id"), Name: a.Text("name"))).ToArray();
                    var display = new UnityProject
                    {
                        Id = entry.Text("id"), Name = entry.Text("name"), Version = entry.Text("version"),
                        Kind = entry.Text("kind"), ProjectFolder = entry.Text("path"),
                        State = entry.Text("state"), Source = entry.Text("source"), Manual = entry.Text("source") == "manual",
                        BridgeNeedsRepair = entry.Flag("bridgeNeedsRepair"),
                        ThumbnailSource = entry.Text("thumbnailSource"),
                        Modified = entry.Number("modified"), Running = entry.Text("running"),
                        Thumbnail = entry.Text("thumbnailPath") is { Length: > 0 } image ? image : null,
                        AvatarIds = avatars.Select(a => a.Id).ToArray()
                    };
                    void Restore() => LiveWork("一覧に戻す", async () =>
                    {
                        if (owner != client || !hiddenProjects.Contains(entry))
                            throw new InvalidOperationException("一覧が変わりました。プロジェクトを選び直してください。");
                        await UpdateProjects(await Host.Send(new JsonObject
                            { ["op"] = "projectHide", ["id"] = entry.Text("id"), ["hidden"] = false }));
                    });
                    // Hidden rows are not launch targets. Reveal only the folder from the
                    // same detection result, including when invoked from the detail page.
                    bool CanReveal() => owner == client && projectSource == owner && hiddenProjects.Contains(entry) &&
                        display.State == "ok" && Path.IsPathFullyQualified(display.ProjectFolder);
                    void Reveal() => LiveWork("フォルダを表示", async () =>
                    {
                        if (!CanReveal())
                            throw new InvalidOperationException("プロジェクトを読み直してからフォルダを表示してください。");
                        await Host.Send(new JsonObject { ["op"] = "revealPath", ["path"] = display.ProjectFolder });
                    }, compact: true);
                    void RemoveHidden() => LiveWork("一覧から消す", () => RemoveProjectRegistration(display,
                        () => owner == client && projectSource == owner && hiddenProjects.Contains(entry)));
                    hidden.Add(new(display, avatars, Restore, CanReveal() ? Reveal : null,
                        menu => AddProjectCopyCommands(menu, display, () => owner == client && hiddenProjects.Contains(entry)),
                        () => HiddenProjectContents(owner, entry),
                        display.Source is "manual" or "linked" ? RemoveHidden : null));
                }
                return new Grid { Tag = hidden };
            }
            var line = LiveLine(Operation("読み直す", DetectProjects), AddFolder());
            var more = new Button { Flyout = new MenuFlyout() };
            LibraryPages.IconButton(more, "プロジェクト一覧のその他の操作", "\uE712");
            ActionItem((MenuFlyout)more.Flyout, "Unity を選択", () => LiveWork("Unity を選択", ChooseEditor));
            ActionItem((MenuFlyout)more.Flyout, "Unity への送信履歴", () => OpenDeliveryReceipt());
            if (IsTrial)
            {
                ActionItem((MenuFlyout)more.Flyout, "Unity エディタ拡張を管理",
                    () => LiveWork("Unity エディタ拡張", () => EditorSettings()));
                ProjectSyncItem((MenuFlyout)more.Flyout);
            }
            line.Children.Add(more);
            WatchProjectCounts(line);
            return DetectOnArrival(line);
        }

        if (section == ProjectPages.Section.Contents) return ProjectContents(project);
        if (section == ProjectPages.Section.History) return ProjectHistory(project);
        if (section == ProjectPages.Section.Saved) return SavedAvatarPage(project);
        var source = client;
        bool Detected() => source == client && projectSource == source && workspace.State.Projects.Contains(project);
        bool hasPath = Detected() && Path.IsPathFullyQualified(project.ProjectFolder);
        async Task RevealProject()
        {
            if (!Detected() || !hasPath || project.State != "ok")
                throw new InvalidOperationException("プロジェクトを読み直してからフォルダを表示してください。");
            await Host.Send(new JsonObject { ["op"] = "revealPath", ["path"] = project.ProjectFolder });
        }
        async Task Rescan()
        {
            if (!Detected() || project.State != "ok")
                throw new InvalidOperationException("一覧が変わりました。プロジェクトを選び直してください。");
            bool Active() => IsLoaded && route.Kind == Screen.Projects && Detected();
            if (!await EnsureScanFolder(project, true, Active) || !Active()) return;
            var data = await Host.Send(new JsonObject { ["op"] = "projectScan", ["id"] = project.Id, ["force"] = true });
            if (!Detected()) return;
            var scan = ProjectScan.Read(data);
            if (!source.Discovery.Deliveries.Accept(project.Id, data, true, Environment.TickCount64))
            {
                if (Active()) LiveMessage("最新の導入状況を確認できません。Import が終わってから調べ直してください。", InfoBarSeverity.Warning);
                return;
            }
            scan.Apply(project, data);
            RefreshInstallIndicators();
            if (!Active()) return;
            if (project.InstalledCount is long count)
                LiveMessage($"{project.Name}　導入済み・一部導入済み {count:N0} 件", InfoBarSeverity.Success);
            else LiveMessage("新しい照合結果を確認できませんでした。導入済みアセットを開いてください。", InfoBarSeverity.Warning);
        }
        async Task LinkAvatar()
        {
            if (!Detected()) throw new InvalidOperationException("プロジェクトを読み直してから結び付けてください。");
            var names = workspace.State.Avatars.OrderByDescending(a => a.Owned).ToDictionary(a => a.Id, a => a.Name);
            var ids = project.AvatarIds.AsEnumerable();
            if (project.Kind != "world" && project.State == "ok") ids = ids.Union(names.Keys);
            var choices = ids.ToArray();
            int i = await PickOne("対象アバター", choices.Select(id =>
                (project.AvatarIds.Contains(id) ? "結び付けを外す　" : "追加　") + names.GetValueOrDefault(id, "登録のないアバター")).ToArray(), "適用");
            if (i >= 0) await SetLink(choices[i], !project.AvatarIds.Contains(choices[i]));
        }
        async Task SetLink(string id, bool linked)
        {
            if (!Detected() || project.AvatarIds.Contains(id) == linked ||
                linked && (project.Kind == "world" || project.State != "ok" || !workspace.State.Avatars.Any(a => a.Id == id)))
                throw new InvalidOperationException("登録が変わりました。対象アバターを選び直してください。");
            var result = await Host.Send(new JsonObject { ["op"] = "projectAvatar", ["id"] = project.Id,
                ["avatarId"] = id, ["linked"] = linked });
            if (source == client) await UpdateProjects(result);
        }
        void AddAvatar(Avatar avatar) =>
            LiveWork("アバターを結び付ける", () => SetLink(avatar.Id, true), compact: true);

        async Task Hide()
        {
            if (!Detected()) throw new InvalidOperationException("プロジェクトを読み直してから隠してください。");
            await UpdateProjects(await Host.Send(new JsonObject { ["op"] = "projectHide", ["id"] = project.Id, ["hidden"] = true }), true);
        }
        Task Remove() => RemoveProjectRegistration(project, Detected);
        string linkText = project.Kind == "world" ? "以前の関連を解除" :
            project.AvatarIds.Length == 0 ? "アバターを結び付ける…" : "アバターを足す・外す…";
        bool canLink = project.AvatarIds.Length > 0 || (project.Kind != "world" && project.State == "ok" && workspace.State.Avatars.Length > 0);
        if (section is ProjectPages.Section.Actions or ProjectPages.Section.Row)
        {
            bool row = section == ProjectPages.Section.Row;
            bool blocked = IsTrial && project.SyncBlocked && project.Running != "open";
            bool recheck = !blocked && project.Running == "maybe";
            string menuLabel = blocked ? "同期を確認" : recheck ? "起動状態を再確認" : "Unityで開く";
            string launchLabel = blocked ? "同期を確認" : project.Running == "open" ? "開いています" :
                recheck ? "再確認" :
                row && searchMenu == null ? "開く" : "Unityで開く";
            var owner = client;
            void CheckTarget()
            {
                if (client != owner || !workspace.State.Projects.Contains(project) || (searchMenu != null && projectSource != owner))
                    throw new InvalidOperationException("プロジェクトの一覧が変わりました。もう一度選んでください。");
            }
            async Task Launch()
            {
                CheckTarget();
                if (blocked)
                {
                    await ShowProjectSync(project);
                    return;
                }
                if (recheck)
                {
                    await DetectProjects();
                    if (owner == client && workspace.State.Projects.Any(p => p.Id == project.Id && p.Running == "maybe"))
                        LiveMessage("同名の Unity が開いています。Unity でプロジェクトのフォルダーを確認してください。");
                    return;
                }
                var folder = InspectionDisplay.Label(project.ProjectFolder);
                if (IsTrial && !await ConfirmLive("実際のプロジェクトを開きますか？",
                    $"{InspectionDisplay.Label(project.Name)} を Unity {InspectionDisplay.Label(project.Version)} で開きます。" +
                    (folder.Length > 0 ? $"\n{folder}\n" : "") + "Unity での変更は元のプロジェクトに反映されます。", "開く")) return;
                CheckTarget();
                JsonElement result;
                try { result = await Request("projectOpen", project.Id); }
                catch (InvalidOperationException) when (IsTrial)
                {
                    // A registration can change after the list is displayed.
                    if (await ShowProjectSync(project, onlyBlocked: true)) return;
                    throw;
                }
                LiveMessage(result.Flag("alreadyOpen") ? "このプロジェクトは開いています。" : "Unity を起動しました。");
            }
            void Open() => LiveWork(launchLabel, Launch, compact: true);
            var launch = LiveButton(launchLabel, Open);
            launch.IsEnabled = blocked || recheck || (project.CanOpen && project.Running != "open");
            AutomationProperties.SetName(launch, project.Name + (blocked || recheck ? " の" + menuLabel : " を Unity で開く"));
            var note = blocked ? "同期の状態を確認し、同期してから Unity を開きます。" : project.State switch
            {
                "missing" => "プロジェクトのフォルダーが見つかりません。保存先を確認してください。",
                "timeout" => "フォルダーを読めませんでした。ドライブの接続を確認し、再検出してください。",
                "ok" when project.Running == "open" => "起動中です。Unity で作業を続けられます。",
                "ok" when project.Version == "" => "プロジェクトの Unity バージョンを確認できません。",
                "ok" when recheck => "同名の Unity が開いています。このフォルダーを開いているか再確認します。Unity は起動しません。",
                "ok" when !project.CanOpen => $"指定された Unity {project.Version} が見つかりません。",
                "ok" => $"Unity {project.Version} で開けます。",
                _ => "プロジェクトを検出して Unity のバージョンを確認します。"
            };
            if (Path.IsPathFullyQualified(project.ProjectFolder))
                note += "\n" + InspectionDisplay.Label(project.ProjectFolder);
            ToolTipService.SetToolTip(launch, note);
            AutomationProperties.SetHelpText(launch, note);
            if (row)
            {
                var menu = searchMenu ?? new MenuFlyout();
                if (launch.IsEnabled) ActionItem(menu, menuLabel, Open);
                // Search has a shorter menu. Use the same registration check as the project page.
                if (searchMenu != null && hasPath && project.State == "ok")
                    ActionItem(menu, "フォルダを表示", () => LiveWork("フォルダを表示", RevealProject, compact: true));
                if (searchMenu != null) return launch;
                var openItem = menu.Items.FirstOrDefault();
                if (Detected() && project.State == "ok")
                    ActionItem(menu, "導入済みアセットを調べ直す", () => LiveWork("導入済みアセットを調べ直す", Rescan));
                var rescan = menu.Items.LastOrDefault(item => item != openItem);
                MenuFlyoutItemBase? folderItem = null;
                if (canLink)
                {
                    // Build choices only for the opened row. A library can have
                    // hundreds of avatars and each project can appear in several groups.
                    bool editable = Detected() && project.State == "ok" && project.Kind != "world";
                    if (editable)
                    {
                        var add = new MenuFlyoutSubItem { Text = project.AvatarIds.Length == 0 ?
                            "アバターを結び付ける…" : "アバターを足す…" };
                        menu.Items.Add(add);
                        menu.Opening += (_, _) =>
                        {
                            add.Items.Clear();
                            add.IsEnabled = !busy && Detected();
                            if (!add.IsEnabled) return;
                            var choices = UnlinkedProjectAvatars(project, workspace.State.Avatars);
                            add.Visibility = If(choices.Length > 0);
                            if (choices.Length > 1)
                            {
                                ProductCommand(add, $"すべての候補から検索（{choices.Length} 件）…", () =>
                                {
                                    // Anchor to the row, not the disappearing submenu item.
                                    // Let the menu release focus before opening the search.
                                    menu.Hide();
                                    DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
                                    {
                                        if (busy || !launch.IsLoaded || !Detected()) return;
                                        ProjectAvatarPicker(project, choices, AddAvatar).ShowAt(launch);
                                    });
                                });
                                add.Items.Add(new MenuFlyoutSeparator());
                            }
                            foreach (var avatar in choices.Take(12))
                                ProductCommand(add, avatar.Name + (avatar.Owned ? "　所持" : "　未所持"),
                                    () => ChangeProjectLink(source, project, avatar, true));
                        };
                    }
                    // Links with no visible chip still need a removal path.
                    if (project.AvatarIds.Length > 0)
                    {
                        var links = new MenuFlyoutItem { Text = linkText };
                        links.Click += (_, _) => LiveWork("対象アバター", LinkAvatar);
                        menu.Items.Add(links);
                        if (editable) menu.Opening += (_, _) =>
                            links.Visibility = If(project.AvatarIds.Any(id => !workspace.State.Avatars.Any(a => a.Id == id)));
                    }
                }
                var tools = new MenuFlyoutSubItem { Text = "その他の操作" };
                if (project.State == "ok")
                {
                    ActionItem(menu, "サムネイルを設定…", () => LiveWork("サムネイル", () => ChangePicture(project.Id, project, false)));
                    if (project.Thumbnail != null)
                        ActionItem(menu, "サムネイルを外す", () => LiveWork("サムネイル", () => ChangePicture(project.Id, project, true)));
                    if (project.Kind != "world")
                        ProductCommand(tools, "保存済みアバターからマイセットを作成", () => PickSavedProject(project));
                    if (IsTrial && Detected() && (project.BridgeNeedsRepair || !project.BridgeInstalled))
                    {
                        var label = project.BridgeNeedsRepair ? "Unity 拡張の参照を修復" : "Unity エディタ拡張を追加";
                        ActionItem(menu, label, () => LiveWork(label, async () =>
                        {
                            if (!Detected()) throw new InvalidOperationException("プロジェクトを選び直してください。");
                            var status = await Request("editorStatus");
                            if (!Detected()) throw new InvalidOperationException("プロジェクトを選び直してください。");
                            // Receiving from Unity must remain an explicit, per-session choice.
                            if (status.Flag("enabled")) await InstallEditor(project.Id);
                            else await EditorSettings(project);
                        }));
                    }
                    else if (IsTrial)
                        ProductCommand(tools, "Unity エディタ拡張", () => LiveWork("Unity エディタ拡張", () => EditorSettings(project)));
                }
                if (IsTrial) ProductCommand(tools, "プロジェクト同期", () =>
                    LiveWork("同期の登録を確認", () => ShowProjectSync(project), compact: true));
                MenuFlyoutItemBase[] copies = [];
                int beforeCopies = menu.Items.Count;
                if (Detected())
                {
                    AddProjectCopyCommands(menu, project, Detected);
                    copies = menu.Items.Skip(beforeCopies).ToArray();
                    if (hasPath && project.State == "ok")
                    {
                        ActionItem(menu, "フォルダを表示", () => LiveWork("フォルダを表示", RevealProject, compact: true));
                        folderItem = menu.Items[^1];
                    }
                    menu.Items.Add(new MenuFlyoutSeparator());
                    ActionItem(menu, "一覧から隠す", () => LiveWork("一覧から隠す", Hide));
                    if (project.Source is "manual" or "linked")
                        ActionItem(menu, "一覧から消す", () => LiveWork("一覧から消す", Remove));
                }
                if (tools.Items.Count > 0) menu.Items.Add(tools);
                launch.Tag = new ProjectPages.RowCommands(openItem, rescan, folderItem, copies);
                launch.ContextFlyout = menu;
                return launch;
            }
            launch.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
            var actions = new CommandStrip { Spacing = 6 };
            if (hasPath && project.State == "ok") actions.Children.Add(Operation("フォルダを表示", RevealProject));
            if (!launch.IsEnabled && project.Running != "open")
                actions.Children.Add(project.State == "ok" && project.Version.Length > 0
                    ? Operation("Unity を選択", ChooseEditor) : Operation("読み直す", DetectProjects));
            actions.Children.Add(launch);
            return DetectOnArrival(actions);
        }

        var management = new CommandStrip();
        if (section == ProjectPages.Section.Avatars)
        {
            if (Detected() && project.Kind != "world")
            {
                var avatars = workspace.State.Avatars;
                if (project.State == "ok")
                {
                    var candidates = UnlinkedProjectAvatars(project, avatars);
                    if (candidates.Length > 0)
                        management.Children.Add(ProjectAvatarButton(project, candidates, AddAvatar));
                }
                // Registered avatars have their own remove buttons. Keep a
                // separate recovery action for links with no library row.
                var missing = project.AvatarIds.Except(avatars.Select(a => a.Id)).ToArray();
                if (missing.Length > 0)
                    management.Children.Add(Operation("登録のないアバターの結び付けを外す…", async () =>
                    {
                        int index = await PickOne("結び付けを外すアバター", missing.Select(InspectionDisplay.Label).ToArray(),
                            "結び付けを外す", description: project.Name);
                        if (index >= 0) await SetLink(missing[index], false);
                    }));
            }
            if (management.Children.Count == 0) management.Visibility = Visibility.Collapsed;
            return management;
        }
        if (project.Kind == "world" && canLink) management.Children.Add(Operation(linkText, LinkAvatar));
        management.Children.Add(Operation("読み直す", DetectProjects));
        if (project.State == "ok")
        {
            if (IsTrial) management.Children.Add(Operation("Unity エディタ拡張", () => EditorSettings(project)));
            management.Children.Add(Operation("サムネイルを設定…", () => ChangePicture(project.Id, project, false)));
            if (project.Thumbnail != null)
                management.Children.Add(Operation("サムネイルを外す", () => ChangePicture(project.Id, project, true)));
        }
        management.Children.Add(Operation("Unity を選択", ChooseEditor));
        if (Detected()) management.Children.Add(Operation("一覧から隠す", Hide));
        if (Detected() && project.Source is "manual" or "linked") management.Children.Add(Operation("一覧から消す", Remove));
        return management;
    }

    private async Task ChooseEditor()
    {
        if (await SelectUnityEditor()) await DetectProjects();
    }

    private async Task<bool> SelectUnityEditor()
    {
        var owner = Host;
        var result = await Request("editors");
        if (!IsLoaded || client.Host != owner) return false;
        var choices = new UnityEditorChoices(result);
        var labels = choices.Editors.Select(e => $"{UnityEditorLabel(e)}　{e.Text("path")}").Prepend("未設定").ToList();
        if (OperatingSystem.IsWindows()) labels.Add("参照…（Unity.exe）");
        labels.Add("パスを指定");
        var index = await PickOne("パッケージを開く Unity", labels.ToArray(), "選択",
            choices.SelectedIndex,
            (choices.SelectedIndex < 0 ? "設定した Unity が見つかりません。選び直してください。\n" : "") +
            "プロジェクトは、指定されたバージョンと一致する Unity だけで開きます。");
        if (index < 0 || !IsLoaded || client.Host != owner) return false;
        string path;
        if (index == labels.Count - 1)
        {
            var input = new TextBox { Header = "Unity エディターのパス", Text = choices.SelectedPath };
            if (!await ConfirmLive("パスを指定", input, "選択") || string.IsNullOrWhiteSpace(input.Text)) return false;
            path = input.Text.Trim();
        }
        else if (index > choices.Editors.Length)
        {
            if (await BrowseUnityEditor() is not { Length: > 0 } selected) return false;
            path = selected;
        }
        else path = choices.PathAt(index);
        if (!IsLoaded || client.Host != owner) return false;
        await SaveUnityEditor(owner, path);
        return IsLoaded && client.Host == owner;
    }

    private sealed class ContentsOptions
    {
        public bool Automatic, SuggestionsOpen;
        public string Query = "", SuggestionQuery = "", Filter = "プロジェクト内";
        public readonly Dictionary<string, int> Limits = new();
        public readonly HashSet<string> Expanded = new();
        public int SuggestionLimit = 30;
        public Func<Task>? AfterImport;
        public Action? DeliveryPending;
    }

    private readonly ConditionalWeakTable<LibraryClient, Dictionary<string, ContentsOptions>> contentsOptions = new();

    // All entry points converge here, including transfers from the file tab.
    // A lost launch reply can leave the host unable to report its own hold.
    private void MarkProjectDeliveryPending(string project)
    {
        var owner = client;
        var holds = owner.Discovery.Deliveries;
        holds.Mark(project, DateTimeOffset.UtcNow.ToUnixTimeSeconds(), Environment.TickCount64);
        holds.Mask(workspace.State.Projects);
        hidePendingInstalls?.Invoke();
        hidePendingAvatarInstalls?.Invoke();
        if (contentsOptions.TryGetValue(owner, out var views) && views.TryGetValue(project, out var view))
            view.DeliveryPending?.Invoke();
    }

    // A host notification can arrive while this project is still hidden
    // by the delivery hold. Re-read once the new scan has been accepted.
    private void RefreshInstallIndicators()
    {
        _ = previewInstalls?.Changed();
        _ = avatarInstalls?.Changed();
    }

    // Scanning can finish after the user leaves the tab, or start from an
    // asset row without ever visiting the project. Update the current model.
    private void ApplyCompletedScan(LibraryClient owner, string id, JsonElement data)
    {
        if (client != owner || !owner.Discovery.Deliveries.Accept(id, data, true, Environment.TickCount64)) return;
        RefreshInstallIndicators();
        if (workspace.State.Projects.FirstOrDefault(p => p.Id == id) is not { } project) return;
        // Visible rows and detail tabs observe the model. Rebuilding the list
        // here would interrupt hover, keyboard focus and open row menus.
        ProjectScan.Read(data).Apply(project, data);
    }

    // A copied trial keeps file registrations, but does not authorize the old
    // library folder. Only an explicit rescan can ask to confirm a folder.
    private async Task<bool> EnsureScanFolder(UnityProject project, bool allowPrompt, Func<bool> active)
    {
        if (!active()) return false;
        if (!IsTrial || workspace.State.RemoteConfigured ||
            !workspace.State.Items.Concat(workspace.State.Worlds).Any(a => a.Saved)) return true;
        var status = await Request("status");
        if (!active()) return false;
        if (status.Text("folder") != "" || status.Text("remote") != "") return true;
        return allowPrompt && await ChooseScanFolder(project, active);
    }

    private async Task<bool> ChooseScanFolder(UnityProject project, Func<bool> active)
    {
        var saved = workspace.State.Items.Concat(workspace.State.Worlds).Where(a => a.Saved)
            .OrderByDescending(a => a.AvatarKeys.Any(project.AvatarIds.Contains))
            .ThenBy(a => a.Title).ToArray();
        if (saved.Length == 0) return false;
        int index = saved.Length == 1 ? 0 : await PickOne("保存先を確認する商品",
            saved.Select(a => $"{a.Title}　{a.Shop}　#{a.Id}").ToArray(), "次へ",
            description: "照合したいフォルダーに保存してある商品を選んでください。");
        if (index < 0 || !active()) return false;
        var item = saved[index];
        var listing = await Request("files", item.Id);
        if (!active()) return false;
        var files = ProjectTransfer.Sources(listing.EnumerateArray())
            .DistinctBy(f => f.Text("path"), StringComparer.Ordinal).ToArray();
        if (files.Length == 0)
        {
            LiveMessage("この商品の配布ファイルを確認できません。保存場所を確認するか、別の商品を選んでください。",
                InfoBarSeverity.Warning);
            return false;
        }
        int selected = files.Length == 1 ? 0 : await PickOne("保存先を確認するファイル",
            files.Select(f => f.Text("path")).ToArray(), "次へ");
        if (selected < 0 || !active()) return false;
        var file = files[selected];
        return await ChooseUnityFolder(item.Id, file.Text("path"), file.Text("stamp"), active);
    }

    // The project listing owns VPM membership. A scan contributes display
    // names only, independent of the verdicts and filters for BOOTH assets.
    private static Action<JsonElement>? AddProjectVpmPackages(StackPanel panel, UnityProject project, ContentsOptions view)
    {
        var packages = project.VpmPackages;
        if (packages.Length == 0) return null;
        const string key = "vpm";
        var rows = new StackPanel { Spacing = 6 };
        var fold = SavedDetails($"入っているパッケージ　{packages.Length:N0} 件", rows, view.Expanded.Contains(key));
        panel.Children.Add(fold);
        JsonElement names = default;
        var shown = new List<TextBlock>();
        string Caption((string Name, string Version) package)
        {
            string display = names.Text(package.Name).Trim();
            string label = display.Length > 0 && display != package.Name ? $"{display}（{package.Name}）" : package.Name;
            return InspectionDisplay.Label(package.Version.Length > 0 ? $"{label} {package.Version}" : label);
        }
        void Fill()
        {
            if (rows.Children.Count != 0) return;
            rows.Children.Add(InspectorNote("vpm-manifest.json に記録されたパッケージです。追加や更新は ALCOM で行ってください。"));
            AppendBatch(rows, packages, package =>
            {
                var line = Paragraph(Caption(package), 13);
                shown.Add(line);
                return line;
            });
        }
        if (fold.IsExpanded) Fill();
        fold.Expanding += (_, _) => { view.Expanded.Add(key); Fill(); };
        fold.Collapsed += (_, _) => view.Expanded.Remove(key);
        return data =>
        {
            // Leave the expander and pagination mounted across rescans.
            names = data.ValueKind == JsonValueKind.Object && data.TryGetProperty("packageNames", out var map)
                && map.ValueKind == JsonValueKind.Object ? map.Clone() : default;
            for (int i = 0; i < shown.Count; i++) shown[i].Text = Caption(packages[i]);
        };
    }

    private FrameworkElement ProjectContents(UnityProject project)
    {
        if (project.State != "ok")
            return Paragraph("プロジェクトを再検出して、フォルダーを確認してから調べてください。");
        var source = client;
        var views = contentsOptions.GetValue(source, _ => new());
        if (!views.TryGetValue(project.Id, out var view)) views[project.Id] = view = new();
        var panel = new StackPanel { Spacing = 8 };
        var resultHost = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch, IsTabStop = false };
        var suggestions = ProjectSuggestions(project, view);
        var otherHost = new Border();
        // Keep the editor mounted when an index notification replaces the
        // results. Only the rows and status choices belong to a scan.
        var search = new TextBox { PlaceholderText = "商品名・版名・ファイル名で絞り込む", Text = view.Query };
        var filter = new ComboBox();
        AutomationProperties.SetName(search, "導入済みアセットを絞り込む");
        AutomationProperties.SetName(filter, "導入状況で絞り込み");
        var line = BrowseControls.Line(BrowseControls.Star, GridLength.Auto);
        line.Visibility = Visibility.Collapsed;
        line.Children.Add(search);
        BrowseControls.Place(line, filter, 1);
        var input = search.WatchFilter();
        var sections = new List<List<Button>>();
        var navigable = sections.SelectMany(section => section);
        BindProjectResultKeys(search, input, navigable, line);
        Action? redraw = null;
        Action<string>? selectStatus = null;
        void DetachResults()
        {
            redraw = null;
            selectStatus = null;
            sections.Clear();
            filter.IsEnabled = false;
            suggestions.Reset();
            otherHost.Child = null;
        }
        void ShowFilters()
        {
            filter.IsEnabled = selectStatus != null;
            line.Visibility = If(redraw != null || input.Composing || search.FocusState != FocusState.Unfocused);
            if (redraw == null) suggestions.Section.Visibility = Visibility.Collapsed;
        }
        var automatic = new CheckBox
        {
            Content = "このプロジェクトの導入状況を開くたびに変更を照合（アプリ終了まで）",
            IsChecked = view.Automatic
        };
        int request = 0;
        UnityIndexRefresh? watcher = null;
        JsonElement displayed = default;
        Action<JsonElement>? updatePackageNames = null;
        var destination = new InfoBar { Visibility = Visibility.Collapsed };
        destination.Closed += (_, _) => destination.Visibility = Visibility.Collapsed;
        var options = new MenuFlyout();
        ActionItem(options, "前回の結果を再確認", () => LiveWork("前回の結果を再確認", () => RefreshContents(null)));
        void ProjectHistory()
        {
            if (panel.IsLoaded && client == source && view.AfterImport == AfterImport)
                OpenDeliveryReceipt(projectId: project.Id);
        }
        ActionItem(options, "このプロジェクトへの送信履歴", ProjectHistory);
#if LIBMANOR_TRIAL_SMOKE
        ProjectTransferSample(options, project, () => panel.IsLoaded && client == source && view.AfterImport == AfterImport);
#endif
        var extra = new Button { Flyout = options };
        LibraryPages.IconButton(extra, "照合のその他の操作", "\uE712");
        var check = LiveButton("渡す先を確認", () => LiveWork("渡す先を確認", CheckDestination, compact: true));
        ToolTipService.SetToolTip(check, "このプロジェクトを開いている Unity を確認します。起動やファイルの送信はしません。");
        panel.Children.Add(LibraryPages.Band(Paragraph("導入済みアセット", 17),
            LiveLine(check, Operation("調べ直す", () => RefreshContents(true)), extra), 460));
        panel.Children.Add(destination);
        panel.Children.Add(automatic);
        panel.Children.Add(line);
        panel.Children.Add(resultHost);
        panel.Children.Add(suggestions.Section);
        panel.Children.Add(otherHost);
        updatePackageNames = AddProjectVpmPackages(panel, project, view);
        bool queued = false;
        input.Changed += text =>
        {
            if (!panel.IsLoaded || client != source || view.AfterImport != AfterImport || text == view.Query) return;
            view.Query = text;
            view.Limits.Clear();
            redraw?.Invoke();
        };
        filter.SelectionChanged += (_, _) =>
        {
            if (filter.SelectedItem is string value) selectStatus?.Invoke(value);
        };
        void ClearQueuedScan()
        {
            queued = false;
            if (pendingProjectArrival == ResumeScan) pendingProjectArrival = null;
        }
        void ResumeScan()
        {
            // The dispatcher may already have taken the callback when the user leaves.
            if (queued) TryAutomaticScan();
        }
        bool TryAutomaticScan()
        {
            ClearQueuedScan();
            if (!view.Automatic || !panel.IsLoaded || view.AfterImport != AfterImport ||
                client != source || source.Host == null || projectSource != source ||
                !workspace.State.Projects.Contains(project)) return false;
            // Detection uses the same one-shot callback only until projectSource is set.
            if (busy)
            {
                queued = true;
                pendingProjectArrival = ResumeScan;
                return false;
            }
            LiveWork("変更を照合", () => RefreshContents(false));
            return true;
        }
        Task AfterImport() => RefreshContents(null, auxiliary: true);
        void DeliveryPending()
        {
            if (!panel.IsLoaded || client != source || view.AfterImport != AfterImport) return;
            displayed = default;
            ClearQueuedScan();
            // A destination check or content read started before the transfer
            // must not replace this state when its result finally arrives.
            request++;
            var held = new StackPanel { Spacing = 6 };
            ShowDeferred(held);
            DetachResults();
            ShowFilters();
            resultHost.Content = held;
            resultHost.MinHeight = 0;
            resultHost.IsEnabled = resultHost.IsHitTestVisible = true;
        }
        automatic.Click += (_, _) =>
        {
            if (!panel.IsLoaded || client != source || view.AfterImport != AfterImport) return;
            view.Automatic = automatic.IsChecked == true;
            TryAutomaticScan();
        };
        bool IncludeSuggestions() => view.SuggestionsOpen && project.Kind != "world" && project.AvatarIds.Length > 0;
        Task<JsonElement> CachedContents(bool suggest) => Host.Send(new JsonObject
        {
            ["op"] = "projectContents", ["id"] = project.Id, ["suggestions"] = suggest
        });

        // A cancelled file picker and an unrelated index event both leave
        // the displayed rows valid. Replacing them can discard focus and
        // invalidate a click already queued on the same file button.
        Task IndexChanged(Func<bool> latest) => CheckContents(latest, afterAction: false);
        async Task CheckContents(Func<bool> latest, bool afterAction)
        {
            if (!panel.IsLoaded || client != source || view.AfterImport != AfterImport ||
                source.Discovery.Deliveries.Cooling(project.Id, Environment.TickCount64)) return;
            int version = request;
            bool suggest = IncludeSuggestions();
            JsonElement snapshot;
            try { snapshot = await CachedContents(suggest); }
            catch { snapshot = default; }
            if (!latest() || !panel.IsLoaded || client != source || view.AfterImport != AfterImport ||
                request != version) return;
            if ((!afterAction && busy) || suggest != IncludeSuggestions())
            {
                if (watcher != null) await watcher.Changed();
                return;
            }
            if (!source.Discovery.Deliveries.Pending(project.Id) &&
                ProjectScan.SameContents(displayed, snapshot, suggest)) return;
            await RefreshContents(null, auxiliary: true, snapshot: snapshot);
        }

        panel.Loaded += async (_, _) =>
        {
            if (client != source) return;
            visibleContents?.Stop();
            watcher = visibleContents = new(() => busy || !resultHost.IsEnabled, IndexChanged);
            view.DeliveryPending = DeliveryPending;
            view.AfterImport = AfterImport;
            if (TryAutomaticScan()) return;
            await RefreshContents(null, auxiliary: true);
        };
        panel.Unloaded += (_, _) =>
        {
            // A tab may be reattached before its earlier read completes.
            watcher?.Stop();
            if (visibleContents == watcher) visibleContents = null;
            ClearQueuedScan();
            if (view.DeliveryPending == DeliveryPending) view.DeliveryPending = null;
            if (view.AfterImport == AfterImport) view.AfterImport = null;
            request++;
            DetachResults();
            resultHost.MinHeight = 0;
        };
        return panel;

        async Task CheckDestination()
        {
            // This is a snapshot for display only. Never reuse its window for a transfer.
            if (!panel.IsLoaded || client != source) return;
            int version = request;
            destination.IsOpen = false;
            var data = await Host.Send(new JsonObject
            {
                ["op"] = "instances", ["includeProjects"] = true, ["projectId"] = project.Id
            });
            if (!panel.IsLoaded || client != source || request != version) return;
            destination.Severity = UnityDestination.ProjectWindow(data, project) >= 0
                ? InfoBarSeverity.Success : data.Text("projectStatus") == "closed"
                    ? InfoBarSeverity.Informational : InfoBarSeverity.Warning;
            destination.Title = $"Unity {InspectionDisplay.Label(project.Version)}　{DateTime.Now:HH:mm:ss} 時点";
            destination.Message = UnityDestination.ProjectStatusMessage(data, project);
            destination.Visibility = Visibility.Visible;
            destination.IsOpen = true;
        }

        // null checks freshness without scanning. Only an explicit button press forces a scan.
        async Task RefreshContents(bool? force, bool auxiliary = false, JsonElement snapshot = default)
        {
            if (!panel.IsLoaded || client != source) return;
            var holds = source.Discovery.Deliveries;
            if (force != true && holds.Cooling(project.Id, Environment.TickCount64))
            {
                DeliveryPending();
                return;
            }
            int version = ++request;
            displayed = default;
            bool Active() => panel.IsLoaded && client == source && request == version;
            // Keep the old rows visible only during a background freshness
            // check. Block keyboard and pointer actions on that snapshot.
            DetachResults();
            resultHost.IsEnabled = false;
            resultHost.IsHitTestVisible = false;
            if (!auxiliary || force.HasValue || resultHost.Content == null)
            {
                resultHost.MinHeight = Math.Max(resultHost.MinHeight, resultHost.ActualHeight);
                resultHost.Content = Paragraph(force.HasValue ? "プロジェクトと配布ファイルを照合しています…" : "前回の照合結果を確認しています…");
            }
            var results = new StackPanel { Spacing = 6 };
            try
            {
                if (!await EnsureScanFolder(project, force == true, Active))
                {
                    if (!Active()) return;
                    results.Children.Add(Paragraph("保存済みの配布ファイルがあります。試用版で使う保存先を指定すると、このプロジェクトと照合できます。"));
                    results.Children.Add(Operation("保存先を指定して照合", () =>
                        Active() ? RefreshContents(true) : Task.CompletedTask));
                    return;
                }
                if (!Active()) return;
                var data = force.HasValue ? await Host.Send(new JsonObject
                {
                    ["op"] = "projectScan", ["id"] = project.Id, ["force"] = force.Value
                }) : default;
                if (force == true) ApplyCompletedScan(source, project.Id, data);
                if (!Active()) return;
                bool suggest = IncludeSuggestions();
                if (force != true || suggest)
                {
                    data = snapshot.ValueKind == JsonValueKind.Object ? snapshot : await CachedContents(suggest);
                    if (!Active()) return;
                    bool wasPending = holds.Pending(project.Id);
                    if (!holds.Accept(project.Id, data, false, Environment.TickCount64))
                    {
                        ShowDeferred(results);
                        return;
                    }
                    if (wasPending && force != false) RefreshInstallIndicators();
                    if (force == false) ApplyCompletedScan(source, project.Id, data);
                }
                var state = ProjectScan.Read(data);
                state.Apply(project, data);
                updatePackageNames?.Invoke(data);
                if (data.Flag("deferred"))
                {
                    ShowDeferred(results);
                    return;
                }
                if (state.Time == 0)
                {
                    results.Children.Add(Paragraph("まだ調べていません。「調べ直す」で手元の配布ファイルと照合できます。"));
                    return;
                }
                var time = DateTimeOffset.FromUnixTimeSeconds(state.Time).LocalDateTime;
                results.Children.Add(Paragraph($"前回の照合　{time:yyyy/M/d HH:mm}"));
                if (!state.Current)
                {
                    results.Children.Add(Paragraph("前回の結果が現在のプロジェクトと一致するか確認できません。導入状況を調べ直してください。"));
                    return;
                }
                if (!state.Complete) results.Children.Add(Paragraph("照合が途中までのため、未導入かどうかは判断できません。"));
                DrawProducts(results, data, state, version);
                displayed = data;
            }
            catch
            {
                if (!Active()) return;
                DetachResults();
                results.Children.Clear();
                results.Children.Add(Paragraph("結果を取得できませんでした。プロジェクトを再検出するか、導入状況を調べ直してください。"));
                // A follow-up read must not replace the transfer outcome or
                // its 「Import 後に照合」 action with an unrelated notification.
                if (!auxiliary) throw;
            }
            finally
            {
                // Publish the complete replacement (including stale/deferred
                // notices and failures) only for the newest read of this tab.
                if (Active())
                {
                    resultHost.Content = results;
                    resultHost.MinHeight = 0;
                    resultHost.IsEnabled = true;
                    resultHost.IsHitTestVisible = true;
                    ShowFilters();
                    RestoreLoadedPageOffset(panel);
                    _ = watcher?.Resume();
                }
            }
        }

        void ShowDeferred(StackPanel results)
        {
            // A transfer supersedes the earlier read-only destination snapshot.
            destination.IsOpen = false;
            results.Children.Add(Paragraph("Unity への送信操作後は、自動照合を保留します。Unity で Import の状態を確認してから、導入状況を調べ直してください。"));
            if (recentDeliveries.LatestAttempt(project.Id) is not { } receipt) return;
            string first = receipt.Acknowledged.FirstOrDefault() ?? receipt.Unconfirmed!;
            int more = receipt.Acknowledged.Length + (receipt.Unconfirmed == null ? 0 : 1) - 1;
            string suffix = more > 0 ? $" ほか {more} 件" : "";
            results.Children.Add(InspectorNote($"直近の送信　{receipt.RecordedAt:HH:mm:ss}　{first}{suffix}"));
            if (receipt.Distribution.Length > 0) results.Children.Add(InspectorNote(receipt.Distribution));
            var actions = new CommandStrip { Spacing = 6 };
            if (receipt.Target != null)
                actions.Children.Add(LiveButton(receipt.Unconfirmed == null ? "Import 後に照合" : "送信せずに照合", () =>
                {
                    if (panel.IsLoaded && view.AfterImport == AfterImport && ReferenceEquals(resultHost.Content, results) &&
                        ReferenceEquals(receipt, recentDeliveries.LatestAttempt(project.Id)))
                        RecheckDelivery(source, receipt);
                }));
            actions.Children.Add(LiveButton("送信履歴", ProjectHistory));
            results.Children.Add(actions);
        }

        void DrawProducts(StackPanel results, JsonElement data, ProjectScan state, int version)
        {
            bool Current() => panel.IsLoaded && client == source && request == version &&
                ReferenceEquals(resultHost.Content, results);
            Task Recheck() => Current() ? CheckContents(Current, afterAction: true) : Task.CompletedTask;
            // Collapsing clears the suggestion controls even if the data is unchanged.
            Task ReopenSuggestions() => Current() ? RefreshContents(null, auxiliary: true) : Task.CompletedTask;
            var assets = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(a => a.Id);
            var shops = assets.ToDictionary(p => p.Key, p => p.Value.Shop);
            var matches = ProjectMatch.Read(data, shops, assets);
            if (matches.Length == 0)
            {
                results.Children.Add(Paragraph("照合できる商品がありません。手元のパッケージを登録してから調べてください。"));
                return;
            }
            if (project.Kind != "world")
            {
                SuggestProjectBodies(results, project, matches);
                if (project.AvatarIds.Length == 0)
                    results.Children.Add(InspectorNote("アバターを結び付けると、まだ入っていない対応アセットを確認できます。「管理」からも結び付けられます。"));
            }

            var statuses = new List<string> { "プロジェクト内", "導入済み", "一部", "同梱", "不明", "すべて" };
            if (state.Complete) statuses.Add("未導入");
            // Count the unfiltered section once per scan, not once per keystroke.
            // The project list badge includes partial matches, this section does not.
            var totals = matches.GroupBy(row => row.Label).ToDictionary(group => group.Key, group => group.Count());
            // An incomplete scan cannot show 未導入, but it must not erase
            // the user's choice for the next complete scan.
            string activeFilter = statuses.Contains(view.Filter) ? view.Filter : statuses[0];
            filter.ItemsSource = statuses;
            filter.SelectedItem = activeFilter;
            var list = new StackPanel { Spacing = 6 };
            results.Children.Add(list);
            if (project.Kind != "world" && state.Complete && project.AvatarIds.Length > 0)
                suggestions.Show(new(data, matches, assets, Current, ReopenSuggestions, Recheck));
            else suggestions.Section.Visibility = Visibility.Collapsed;
            var other = new StackPanel { Spacing = 8 };
            otherHost.Child = other;
            selectStatus = value =>
            {
                if (!Current() || value == activeFilter) return;
                activeFilter = view.Filter = value;
                view.Limits.Clear();
                Draw();
            };
            redraw = () => { if (Current()) Draw(); };
            BindProjectResultKeys(search, input, navigable, list, other);
            Draw();

            void Draw()
            {
                sections.Clear();
                list.Children.Clear();
                other.Children.Clear();
                bool grouped = activeFilter == "プロジェクト内";
                bool searching = !string.IsNullOrWhiteSpace(view.Query);
                int total = activeFilter == "すべて" ? matches.Length : totals.GetValueOrDefault(grouped ? "導入済み" : activeFilter);
                string Count(int found) => searching ? $"{found:N0} / {total:N0} 件" : $"{found:N0} 件";
                var products = ProjectMatch.Filter(matches, view.Query, grouped ? "すべて" : activeFilter);
                if (!grouped)
                {
                    list.Children.Add(InspectorNote($"該当 {Count(products.Length)}　照合した商品 {matches.Length:N0} 件"));
                    if (products.Length == 0)
                    {
                        list.Children.Add(InspectorNote("条件に合う商品はありません。"));
                        if (searching && activeFilter != "すべて")
                            OfferStatuses(ProjectMatch.Filter(matches, view.Query, "すべて"));
                        OfferReset(resetStatus: total == 0);
                        return;
                    }
                    Append(list, products, activeFilter, SectionRows());
                    return;
                }
                var groups = products.ToLookup(row => row.Product.Text("verdict"));
                var installed = groups["installed"].ToArray();
                list.Children.Add(InspectorNote($"導入済みの商品 {Count(installed.Length)}　照合した商品 {matches.Length:N0} 件"));
                if (installed.Length == 0)
                    list.Children.Add(InspectorNote(string.IsNullOrWhiteSpace(view.Query)
                        ? "導入済みと確認できた商品はありません。" : "条件に合う導入済みの商品はありません。"));
                if (searching && installed.Length == 0) OfferStatuses(products);
                Append(list, installed, "installed", SectionRows());
                var partial = groups["partial"].ToArray();
                if (partial.Length > 0)
                {
                    other.Children.Add(InspectorHeading($"一部が入っています　{partial.Length} 件", 16));
                    other.Children.Add(InspectorNote("パッケージの一部だけが見つかりました。取り込み後に削除したか、ほかの商品と同じファイルを使っている可能性があります。"));
                    Append(other, partial, "partial", SectionRows());
                }
                Fold("bundled", "同梱されていた共通パッケージ", "商品の zip に含まれる共通パッケージです。同じものを ALCOM で入れていれば取り込む必要はありません。");
                Fold("unknown", "判定できない商品", "この商品だけのファイルが見つからず、入っているかを判定できません。");
                if (searching && installed.Length == 0 && other.Children.Count == 0)
                    OfferReset(resetStatus: false);

                void OfferStatuses(ProjectMatch[] found)
                {
                    var alternatives = ProjectMatch.OtherStatuses(found, activeFilter, state);
                    if (alternatives.Length == 0) return;
                    var links = new CommandStrip { Spacing = 6 };
                    var buttons = SectionRows();
                    string query = view.Query, previous = activeFilter;
                    foreach (var (status, count) in alternatives)
                    {
                        string label = status == "一部" ? "一部導入" : status;
                        var link = FileLink($"{label}の商品を表示　{count:N0} 件");
                        link.Click += (_, _) =>
                        {
                            if (!Current() || !link.IsLoaded || input.Composing || activeFilter != previous ||
                                search.Text != query || view.Query != query || !statuses.Contains(status)) return;
                            filter.SelectedItem = status;
                            search.Focus(FocusState.Keyboard);
                        };
                        buttons.Add(link);
                        links.Children.Add(link);
                    }
                    list.Children.Add(links);
                }

                void OfferReset(bool resetStatus)
                {
                    // Preserve the status if removing the query alone can restore rows.
                    // The independent suggestion search and expansion state stay intact.
                    var clear = FileLink(resetStatus ? "絞り込みを解除" : "検索語をクリア");
                    clear.Click += (_, _) =>
                    {
                        if (!Current() || !clear.IsLoaded || input.Composing || search.Text != view.Query) return;
                        input.Restore("");
                        view.Query = search.Text = "";
                        if (resetStatus)
                        {
                            activeFilter = view.Filter = statuses[0];
                            filter.SelectedItem = activeFilter;
                        }
                        view.Limits.Clear();
                        Draw();
                        search.Focus(FocusState.Keyboard);
                    };
                    list.Children.Add(clear);
                    SectionRows().Add(clear);
                }

                List<Button> SectionRows()
                {
                    var buttons = new List<Button>();
                    sections.Add(buttons);
                    return buttons;
                }

                void Fold(string key, string label, string note)
                {
                    var rows = groups[key].ToArray();
                    if (rows.Length == 0) return;
                    // Reserve the visual position even if the lower group opens first.
                    var buttons = SectionRows();
                    var body = new StackPanel { Spacing = 6 };
                    bool expanded = view.Expanded.Contains(key);
                    var fold = SavedDetails($"{label}　{rows.Length} 件", body, expanded);
                    void Fill()
                    {
                        body.Children.Add(InspectorNote(note));
                        Append(body, rows, key, buttons);
                    }
                    if (expanded) Fill();
                    fold.Expanding += (_, _) =>
                    {
                        view.Expanded.Add(key);
                        if (body.Children.Count == 0) Fill();
                    };
                    fold.Collapsed += (_, _) =>
                    {
                        if (!fold.IsLoaded || fold.IsExpanded) return;
                        view.Expanded.Remove(key);
                        buttons.Clear();
                        body.Children.Clear();
                    };
                    other.Children.Add(fold);
                }
            }

            void Append(StackPanel target, ProjectMatch[] products, string key, List<Button> buttons)
            {
                int shown = 0;
                var more = new Button { HorizontalAlignment = HorizontalAlignment.Stretch };
                more.Click += (_, _) =>
                {
                    if (!Current() || !more.IsLoaded || input.Composing || search.Text != view.Query) return;
                    int start = shown;
                    view.Limits[key] = shown + 40;
                    ShowMore();
                    FocusAddedProduct(target, buttons, start);
                };
                ShowMore();

                void ShowMore()
                {
                    if (shown > 0)
                    {
                        buttons.Remove(more);
                        target.Children.Remove(more);
                    }
                    int end = Math.Min(products.Length, view.Limits.GetValueOrDefault(key, 40));
                    while (shown < end) buttons.Add(AddProduct(target, products[shown++]));
                    if (shown == products.Length) return;
                    more.Content = $"さらに表示　残り {products.Length - shown} 件";
                    buttons.Add(more);
                    target.Children.Add(more);
                }
            }

            Button AddProduct(StackPanel target, ProjectMatch row)
            {
                var product = row.Product;
                var origin = new ProjectImport(project, row.MatchFiles(view.Query));
                var asset = assets.GetValueOrDefault(product.Text("boothId"));
                var title = origin.Hit?.MatchedEdition is { } edition
                    ? product.Text("title") + "　・　" + InspectionDisplay.Label(edition.Variation)
                    : origin.Hit != null && row.Label == "導入済み"
                    ? product.Text("title") + "　・　導入済みの版あり"
                    : row.Label + "　" + product.Text("title");
                void Open()
                {
                    if (asset != null && ProductPreviewActive && !origin.Unresolved)
                    {
                        ShowPanelProduct(asset, project: origin);
                        return;
                    }
                    product.TryGetProperty("link", out var link);
                    OpenLinkedProduct(product.Text("boothId"), link);
                }
                var button = LiveButton(title, Open);
                button.HorizontalAlignment = HorizontalAlignment.Stretch;
                button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                var content = new StackPanel { Spacing = 3 };
                content.Children.Add(InspectorHeading(title));
                var packages = product.Rows("packages");
                bool multiple = packages.Select(ProjectMatch.SourceName).Distinct().Skip(1).Any();
                FrameworkElement PackageInfo(JsonElement package, bool compact = false)
                {
                    var source = compact ? "" : ProjectMatch.SourceCaption(package, multiple);
                    var prefix = source.Length == 0 ? "" : source + (multiple ? "　›　" : "　");
                    var note = InspectorNote(prefix + state.PackageLine(package, data));
                    return package.Flag("closest") ? LibraryPages.Line(note, CardBadge("使用中と推定")) : note;
                }
                var visible = row.VisiblePackages(origin.Hit).ToArray();
                if (origin.Hit != null && visible.Length == 0 && origin.Hit.MatchedEdition == null)
                    content.Children.Add(InspectorNote(origin.Summary(product, state, asset)));
                foreach (var package in visible)
                    content.Children.Add(PackageInfo(package, origin.Hit?.MatchedEdition != null));
                if (origin.Hit?.MatchedEdition == null && product.Text("versionText") is { Length: > 0 } note)
                    content.Children.Add(Paragraph(note, 13));
                if (origin.Hit?.MatchedEdition == null && product.Number("adjusted") > 0)
                    content.Children.Add(Paragraph($"配布物と大きさが異なるマテリアルなど　{product.Number("adjusted")} 件", 13));
                var picture = SavedPicture(product.Text("title"), asset?.Thumbnail ?? "", 44);
                button.Content = LibraryPages.Line(picture, content, stretchLeft: false);
                // The flyout can stay open across a new scan or an edit to
                // the search box that has not reached WatchFilter yet.
                var library = workspace.State;
                string rowQuery = view.Query, rowFilter = activeFilter;
                bool RowCurrent() => Current() && button.IsLoaded &&
                    !input.Composing && search.Text == rowQuery && view.Query == rowQuery && activeFilter == rowFilter &&
                    route.Kind == Screen.Project && route.Key == project.Id && source == projectSource &&
                    source.Host != null && workspace.State == library && project.State == "ok" &&
                    library.Projects.Contains(project) && !source.Discovery.Deliveries.Pending(project.Id);
                var commands = new CommandStrip { Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
                var allSources = asset == null ? null :
                    ProjectFileButtons(commands, origin, asset, product, asset.Saved, false, state, Recheck, RowCurrent);
                ProjectProductMenu(button, product, asset, origin, Open, menu =>
                {
                    if (asset != null && state.Complete && RowCurrent())
                    {
                        ProjectUnityMenu(menu, asset, origin, state, product, RowCurrent, Recheck, allSources);
                        AddProjectSourceFolder(menu, asset, origin, state, product, visible, RowCurrent);
                    }
                }, current: RowCurrent);
                AutomationProperties.SetName(button, title);
                if (asset != null && origin.Saved(asset, asset.Saved) && state.Complete && packages.Any(p => !p.Flag("loose")))
                    commands.Children.Add(NeedsButton(project, product, origin.Hit, RowCurrent));
                if (packages.Length > 0)
                {
                    var breakdown = origin.Hit?.MatchedEdition == null ? "内訳" : "商品全体の内訳";
                    var details = LiveButton($"{breakdown} ({packages.Length})", async () =>
                    {
                        var body = new StackPanel { Spacing = 5 };
                        foreach (var package in packages) body.Children.Add(PackageInfo(package));
                        await Present(product.Text("title"), body);
                    });
                    AutomationProperties.SetName(details, product.Text("title") + " の照合内訳");
                    commands.Children.Add(details);
                }
                var moreActions = new Button { Flyout = button.ContextFlyout };
                LibraryPages.IconButton(moreActions, product.Text("title") + "の操作", "\uE712");
                commands.Children.Add(moreActions);
                var band = LibraryPages.Band(button, commands, 760);
                BindProjectRowMenu(band, button);
                target.Children.Add(band);
                if (asset != null && !origin.Unresolved)
                    target.Children.Add(ProjectFileRows(asset, origin, state, product, Recheck));
                return button;
            }
        }
    }
}
