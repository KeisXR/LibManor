using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // A project name is never evidence of the avatar it contains. Use only the
    // library destination of an installed body, as in 2.x bodySuggestions.
    private static string InstalledBody(JsonElement product) =>
        product.Text("verdict") == "installed" && product.TryGetProperty("link", out var link)
            && link.Text("kind") == "avatar" ? link.Text("avatarId") : "";

    private void SuggestProjectBodies(StackPanel results, UnityProject project, ProjectMatch[] matches)
    {
        var linked = project.AvatarIds.ToHashSet(StringComparer.Ordinal);
        foreach (var row in matches)
        {
            var product = row.Product;
            string avatar = InstalledBody(product);
            if (avatar.Length == 0 || !linked.Add(avatar)) continue;
            var title = product.Text("title");
            var link = Operation("結び付ける", async () =>
            {
                var current = await Request("projectContents", project.Id);
                if (!ProjectScan.Read(current).Current || current.Flag("deferred") ||
                    !current.Rows("products").Any(p => p.Text("boothId") == product.Text("boothId") && InstalledBody(p) == avatar))
                    throw new InvalidOperationException("アバター本体の導入を確認できません。プロジェクトを調べ直してください。");
                await UpdateProjects(await Host.Send(new JsonObject
                {
                    ["op"] = "projectAvatar", ["id"] = project.Id, ["avatarId"] = avatar, ["linked"] = true
                }));
            });
            AutomationProperties.SetName(link, title + " をこのプロジェクトに結び付ける");
            results.Children.Add(LibraryPages.Band(Paragraph($"このプロジェクトに「{title}」が入っています。"), link, 375));
        }
    }

    private sealed record SuggestionSnapshot(JsonElement Data, ProjectMatch[] Matches, Dictionary<string, Asset> Assets,
        Func<bool> Current, Func<Task> Refresh, Func<Task> RecheckFiles);

    private sealed record SuggestionPane(Expander Section, Action Reset, Action<SuggestionSnapshot> Show);

    private SuggestionPane ProjectSuggestions(UnityProject project, ContentsOptions view)
    {
        const string title = "まだ入っていない対応アセット";
        const string waiting = "対応アセットを確認しています…";
        var owner = client;
        var library = workspace.State;
        var body = new StackPanel { Spacing = 8 };
        var section = SavedDetails(title, body, view.SuggestionsOpen);
        section.Visibility = Visibility.Collapsed;
        var note = InspectorNote(waiting);
        var query = new TextBox { PlaceholderText = "商品名・ショップ名・版名・ファイル名で絞り込む", Text = view.SuggestionQuery };
        AutomationProperties.SetName(query, title + "を絞り込む");
        var list = new StackPanel { Spacing = 8 };
        var buttons = new List<Button>();
        var more = new Button { HorizontalAlignment = HorizontalAlignment.Stretch };
        int shown = 0, generation = 0;
        SuggestionSnapshot? snapshot = null;
        bool openedDuringRead = false;
        Action? redraw = null, append = null;
        bool Attached() => section.IsLoaded && client == owner && workspace.State == library &&
            route.Kind == Screen.Project && route.Key == project.Id && library.Projects.Contains(project);
        bool Active() => Attached() && section.IsExpanded && view.SuggestionsOpen &&
            snapshot?.Current() == true && owner.Host != null &&
            project.State == "ok" && !owner.Discovery.Deliveries.Pending(project.Id);
        void NextPage()
        {
            if (!more.IsLoaded || !Active() || append == null || query.Text != view.SuggestionQuery) return;
            int start = shown;
            view.SuggestionLimit += 30;
            append();
            FocusAddedProduct(list, buttons, start);
        }
        var input = query.WatchFilter(text =>
        {
            if (!Attached() || view.SuggestionQuery == text) return;
            view.SuggestionQuery = text;
            view.SuggestionLimit = 30;
            if (Active()) redraw?.Invoke();
        });
        more.Click += (_, _) => { if (!input.Composing) NextPage(); };
        var clear = FileLink("条件を外す", () =>
        {
            if (!Attached() || input.Composing) return;
            query.Text = "";
            query.Focus(FocusState.Keyboard);
        });
        clear.Visibility = If(!string.IsNullOrWhiteSpace(view.SuggestionQuery));
        query.TextChanged += (_, _) => clear.Visibility = If(!string.IsNullOrWhiteSpace(query.Text));
        var searchLine = LibraryPages.Line(query, clear);
        body.Children.Add(note);
        body.Children.Add(searchLine);
        body.Children.Add(list);
        BindProjectResultKeys(query, input, buttons, searchLine, list);

        // A background scan can invalidate all actions, but the editor and
        // disclosure belong to the project, not to that particular scan.
        void ClearRows()
        {
            generation++;
            redraw = append = null;
            buttons.Clear();
            list.Children.Clear();
            note.Text = waiting;
            section.Header = title;
        }
        void Reset()
        {
            snapshot = null;
            ClearRows();
        }
        void Reopen()
        {
            if (snapshot is not { } expected) return;
            DispatcherQueue.TryEnqueue(async () =>
            {
                if (!ReferenceEquals(snapshot, expected) || !Active()) return;
                try { await expected.Refresh(); }
                catch { /* The project panel already offers a retry. */ }
            });
        }
        section.Collapsed += (_, _) =>
        {
            if (!Attached() || section.IsExpanded) return;
            view.SuggestionsOpen = false;
            ClearRows();
        };
        section.Expanding += (_, _) =>
        {
            if (!Attached() || view.SuggestionsOpen) return;
            view.SuggestionsOpen = true;
            if (snapshot == null) openedDuringRead = true;
            else Reopen();
        };
        return new(section, Reset, Show);

        void Show(SuggestionSnapshot next)
        {
            bool retry = openedDuringRead;
            openedDuringRead = false;
            snapshot = next;
            section.Visibility = Visibility.Visible;
            if (!view.SuggestionsOpen) return;
            var (data, matches, assets, _, _, recheckFiles) = next;
            if (!data.TryGetProperty("suggestions", out var suggestions) || suggestions.ValueKind != JsonValueKind.Array)
            {
                if (retry) { Reopen(); return; }
                note.Text = "候補を確認できません。プロジェクトを調べ直してください。";
                return;
            }
            var scan = ProjectScan.Read(data);
            var avatars = workspace.State.Avatars.ToDictionary(a => a.Id, a => a.Name);
            var rows = matches.Where(row => row.Suggested).ToDictionary(row => row.Product.Text("boothId"));
            // Iterate in the core's order (most local files first), not index order.
            var hits = suggestions.EnumerateArray().Where(s => rows.ContainsKey(s.Text("boothId"))).Select(s =>
            {
                var id = s.Text("boothId");
                var asset = assets.GetValueOrDefault(id);
                var reason = SuggestionReason(project, avatars, asset?.Coverage, s.Flag("viaBaseBody"));
                var row = rows[id];
                return (Row: row with { Search = row.Search + " " + Workspace.Fold($"{asset?.Genre} {reason}") },
                    Reason: reason, Local: s.Number("localFiles"), Probe: s.Flag("probeRemote"), Asset: asset);
            }).ToArray();
            note.Text = "結び付けたアバターに対応し、同梱版を除くどのパッケージにも一致がなかった商品です。" +
                (hits.Any(hit => hit.Probe) ? "リモートだけにある配布ファイルも、確認できたものは「Unityで開く」から渡せます。" : "");
            if (hits.Length == 0)
            {
                note.Text = "結び付けたアバターの対応アセットで、未導入と確認できた商品はありません。";
                section.Header = $"{title}　0 件";
                return;
            }
            var filtered = hits;
            redraw = Draw;
            append = ShowMore;
            Draw();

            void Draw()
            {
                generation++;
                var terms = Workspace.Fold(view.SuggestionQuery).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
                filtered = hits.Where(hit => terms.All(t => hit.Row.Search.Contains(t, StringComparison.Ordinal))).ToArray();
                section.Header = terms.Length == 0 ? $"{title}　{hits.Length} 件" : $"{title}　{filtered.Length} / {hits.Length} 件";
                buttons.Clear();
                list.Children.Clear();
                shown = 0;
                if (filtered.Length == 0) list.Children.Add(InspectorNote("条件に合う商品はありません。"));
                ShowMore();
            }

            void ShowMore()
            {
                if (shown > 0)
                {
                    buttons.Remove(more);
                    list.Children.Remove(more);
                }
                int end = Math.Min(filtered.Length, view.SuggestionLimit);
                while (shown < end)
                {
                    var hit = filtered[shown++];
                    var product = hit.Row.Product;
                    var id = product.Text("boothId");
                    var name = product.Text("title");
                    var origin = new ProjectImport(project, hit.Row.MatchFiles(view.SuggestionQuery));
                    var saved = origin.Hit != null ? origin.Summary(product, ProjectScan.Read(data), hit.Asset) :
                        hit.Local > 0 ? $"保存済み {hit.Local} 件" : hit.Probe ? $"BOOTH {id}" : "手元のファイルなし";
                    var sub = string.Join(" ・ ", new[] { hit.Asset?.Shop, hit.Asset?.Genre, saved }.Where(s => !string.IsNullOrEmpty(s)));
                    int ticket = generation;
                    var rowQuery = view.SuggestionQuery;
                    bool Valid() => ticket == generation && owner == projectSource && !input.Composing && query.Text == rowQuery &&
                        view.SuggestionQuery == rowQuery && Active();
                    void OpenSuggestion()
                    {
                        if (!Valid()) return;
                        if (hit.Asset == null) LiveWork("配布ファイル", () => FileActions(id, name, origin: origin));
                        else if (ProductPreviewActive && !origin.Unresolved) ShowPanelProduct(hit.Asset, project: origin);
                        else OpenProduct(id);
                    }
                    var item = SavedRow(name, sub, hit.Asset?.Thumbnail ?? "", OpenSuggestion);
                    bool Current() => Valid() && item.IsLoaded;
                    var commands = new CommandStrip { Spacing = 6, VerticalAlignment = VerticalAlignment.Center };
                    Task Recheck() => section.IsLoaded && section.IsExpanded ? recheckFiles() : Task.CompletedTask;
                    var allSources = ProjectFileButtons(commands, origin, hit.Asset, product, hit.Local > 0, hit.Probe, scan, Recheck, Current);
                    ProjectProductMenu(item, product, hit.Asset, origin, OpenSuggestion, menu =>
                    {
                        if (hit.Asset != null && Current())
                            ProjectUnityMenu(menu, hit.Asset, origin, scan, product, Current, Recheck, allSources);
                    }, current: Current);
                    var group = new StackPanel { Spacing = 4 };
                    BindProjectRowMenu(group, item);
                    buttons.Add(item);
                    var reason = InspectorNote(hit.Reason);
                    if (origin.Saved(hit.Asset, hit.Local > 0) && product.Rows("packages").Any(p => !p.Flag("loose")))
                        commands.Children.Add(NeedsButton(project, product, origin.Hit, Current));
                    if (hit.Asset != null)
                    {
                        commands.Children.Add(AvatarSetAction(hit.Asset));
                        commands.Children.Add(BoothButton(hit.Asset));
                    }
                    var moreActions = new Button { Flyout = item.ContextFlyout };
                    LibraryPages.IconButton(moreActions, name + "の操作", "\uE712");
                    commands.Children.Add(moreActions);
                    group.Children.Add(LibraryPages.Band(item, commands, 540));
                    if (hit.Asset is { } asset)
                    {
                        var badges = new CommandStrip { Spacing = 5 };
                        if (asset.Manual) badges.Children.Add(CardBadge("手動"));
                        if (asset.Coverage?.Unset.Length > 0) badges.Children.Add(CardBadge("対応版未設定"));
                        if (asset.Unpublished) badges.Children.Add(CardBadge("非公開"));
                        if (asset.IsFree) badges.Children.Add(CardBadge("無料"));
                        if (asset.IsAdult) badges.Children.Add(CardBadge("R-18"));
                        if (asset.Coverage?.Generic == true) badges.Children.Add(CardBadge("汎用"));
                        foreach (var edition in asset.Variations)
                            if (origin.Hit?.MatchedEdition is not { } chosen || chosen.Variation == edition.Name)
                                badges.Children.Add(CardBadge(edition.Name + (edition.Owned ? "" : "　未購入"), !edition.Owned));
                        if (badges.Children.Count > 0) group.Children.Add(badges);
                    }
                    group.Children.Add(reason);
                    if (hit.Asset != null && !origin.Unresolved)
                        group.Children.Add(ProjectFileRows(hit.Asset, origin, ProjectScan.Read(data), product, Recheck));
                    list.Children.Add(group);
                }
                if (shown == filtered.Length) return;
                more.Content = $"さらに表示　残り {filtered.Length - shown} 件";
                buttons.Add(more);
                list.Children.Add(more);
            }
        }
    }

    // Return the full source picker for the overflow menu only when a
    // verified local shortcut replaces it in the primary position.
    private Action? ProjectFileButtons(CommandStrip commands, ProjectImport origin, Asset? asset,
        JsonElement product, bool local, bool probe, ProjectScan scan, Func<Task> refresh, Func<bool> current)
    {
        if (origin.Unresolved) return null;
        string id = product.Text("boothId"), name = product.Text("title");
        // A single verified edition has its own command row immediately below.
        if (origin.Hit?.MatchedEdition != null) return null;
        bool saved = asset?.FileDetails.Length > 0
            ? ExplorerEntry.SavedUnity(asset, UnityMenuName, recorded: origin.Hit?.Names)
            : origin.Saved(asset, local);
        bool checkRemote = !saved && (asset == null ? probe :
            (probe || workspace.State.RemoteConfigured) && ExplorerEntry.RemoteNames(asset, [], UnityMenuName)
                .Any(n => origin.Hit == null || origin.Hit.Names.Contains(n)));
        string target = InspectionDisplay.Label(origin.Project.Name);
        void Open(bool unity) => LiveWork(unity ? "Unityで開く" : "配布ファイル", async () =>
        {
            if (!current()) return;
            await OpenProductFiles(id, name, unity: unity, origin: origin,
                scope: unity && asset?.FileDetails.Length > 0 ? ProjectShortcut(asset, origin) : null);
            await refresh();
        }, compact: true);

        if (saved && asset != null && ProjectSavedButton(asset, origin, scan, product, current, refresh) is { } shortcut)
        {
            shortcut.Style = (Style)Resources["FileShortcutStyle"];
            commands.Children.Add(shortcut);
            // "配布ファイルを見る" already lives in the same product menu.
            return () => Open(true);
        }
        var files = FileLink("ファイル", () => Open(false));
        AutomationProperties.SetName(files, name + " の配布ファイルを確認");
        if (saved || checkRemote)
        {
            var unity = FileLink("Unityで開く", () => Open(true));
            unity.Style = (Style)Resources["FileShortcutStyle"];
            string label = $"{name} を「{target}」に渡す";
            AutomationProperties.SetName(unity, label);
            ToolTipService.SetToolTip(unity, label);
            commands.Children.Add(unity);
            if (checkRemote)
            {
                var retry = FileLink("再試行", () => RetryRemoteItem(id));
                AutomationProperties.SetName(retry, name + " のリモート確認を再試行");
                commands.Children.Add(retry);
                var note = InspectorNote("リモートを確認中…");
                commands.Children.Add(note);
                void Availability(string status)
                {
                    unity.Visibility = If(status == "unity");
                    retry.Visibility = If(status is "offline" or "missing");
                    note.Text = status switch
                    {
                        "unity" => "リモートのみ",
                        "remote" => "ファイルを確認",
                        "missing" => "リモートに見つかりません",
                        "offline" => "リモートを確認できません",
                        _ => "リモートを確認中…"
                    };
                }
                Availability("pending");
                TrackRemoteItem(commands, id, Availability, origin.Hit?.Names);
            }
        }
        commands.Children.Add(files);
        return null;
    }

    private Button NeedsButton(UnityProject project, JsonElement product, ProjectFileHit? hit = null, Func<bool>? current = null)
    {
        var name = product.Text("title");
        var button = FileLink("必要なもの", () => LiveWork("必要なものを確認", async () =>
        {
            if (current?.Invoke() == false) return;
            var owner = Host;
            var data = await owner.Send(new JsonObject
            {
                ["op"] = "projectNeeds", ["id"] = project.Id, ["boothId"] = product.Text("boothId")
            });
            if (!IsLoaded || client.Host != owner || current?.Invoke() == false) return;
            var body = new StackPanel { Spacing = 8 };
            var dialog = new ContentDialog
            {
                Title = "このプロジェクトに必要なもの", Content = new ScrollViewer { MaxHeight = 440, Content = body },
                XamlRoot = XamlRoot, CloseButtonText = "閉じる"
            };
            string? requiredProduct = null;
            var time = DateTimeOffset.FromUnixTimeSeconds(data.Number("scannedAt")).LocalDateTime;
            body.Children.Add(Paragraph(name, 16));
            body.Children.Add(InspectorNote($"{project.Name}　照合 {time:yyyy/M/d HH:mm}"));
            var files = data.Rows("files");
            if (hit != null) files = files.Where(f => hit.Names.Contains(f.Text("name"))).ToArray();
            if (hit?.MatchedEdition is { } chosen)
            {
                var matching = files.Where(f => f.Text("name") == chosen.Name &&
                    f.Text("variation") == chosen.Variation).Take(2).ToArray();
                files = matching.Length == 1 ? matching : [];
                body.Children.Add(InspectorNote("選択中の版　" + InspectionDisplay.Label(chosen.Variation)));
            }
            if (files.Length == 0)
                body.Children.Add(Paragraph("照合済みの Unity パッケージが手元に見つかりません。配布ファイルの保存先を確認し、プロジェクトを調べ直してください。"));
            else
                body.Children.Add(InspectorNote("手元の配布ファイルごとに、含まれるパッケージをまとめて確認した結果です。実際に渡すときは選んだパッケージと渡す先で確認し直します。"));
            foreach (var file in files)
            {
                var label = string.Join("　", new[] { file.Text("variation"), file.Text("name") }.Where(s => s.Length > 0));
                body.Children.Add(InspectorHeading($"{label}　{file.Number("count")} 件"));
                file.TryGetProperty("check", out var check);
                AppendDependencies(body, check, id =>
                {
                    requiredProduct ??= id;
                    dialog.Hide();
                });
            }
            await dialog.ShowAsync();
            if (requiredProduct != null && IsLoaded && client.Host == owner) OpenProduct(requiredProduct);
        }, compact: true));
        AutomationProperties.SetName(button, name + " をこのプロジェクトに入れるために必要なものを確認");
        return button;
    }

    // Coverage is the Rust avatar view, including edition and common-body rules.
    // Never infer compatibility from the title or repeat those rules here.
    private static string SuggestionReason(UnityProject project, Dictionary<string, string> avatars,
        AvatarCoverage? coverage, bool viaBaseBody)
    {
        var names = new List<string>();
        if (coverage != null)
            foreach (var id in project.AvatarIds)
                if (coverage.Eligible.Contains(id) && avatars.TryGetValue(id, out var name))
                    names.Add(coverage.Inherited.Contains(id) ? name + "（共通素体）" : name);
        return names.Count > 0 ? "対応　" + string.Join("、", names)
            : viaBaseBody ? "結び付けたアバターの共通素体に対応" : "結び付けたアバターに対応";
    }
}
