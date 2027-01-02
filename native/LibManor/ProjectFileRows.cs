using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    // A remote source can precede the local match. Show each verified local
    // edition once, without ever taking a path or basename from the index.
    private void AddProjectSourceFolder(MenuFlyout menu, Asset item, ProjectImport origin, ProjectScan scan,
        JsonElement product, JsonElement[] visible, Func<bool> current)
    {
        const string title = "照合元の保存先を開く";
        var choices = ProjectDistribution.VisibleSources(item, origin, scan, product, visible);
        if (choices.Length == 0) return;
        var group = choices.Length > 1 ? new MenuFlyoutSubItem { Text = title } : null;
        foreach (var choice in choices)
        {
            var label = InspectionDisplay.Label((choice.Name + "　" + choice.Variation).TrimEnd());
            if (group == null) ActionItem(menu, title + "　" + label, () => Reveal(choice));
            else
            {
                var command = new MenuFlyoutItem { Text = label };
                AutomationProperties.SetName(command, title + "　" + label);
                ToolTipService.SetToolTip(command, label);
                command.Click += (_, _) => Reveal(choice);
                group.Items.Add(command);
            }
        }
        if (group != null) menu.Items.Add(group);

        void Reveal(AssetFile expected)
        {
            if (busy || !current()) return;
            LiveWork(title, async () =>
            {
                var listing = await FileChoices(item.Id, default);
                if (!current()) return;
                var file = ExplorerEntry.ResolveCardFile(listing.EnumerateArray().ToArray(), expected);
                if (!file.Flag("saved") || file.Flag("localOnly") || file.Flag("ambiguous"))
                    throw new InvalidOperationException("照合元の登録が変わりました。配布ファイルを確認してください。");
                await Host.Send(new System.Text.Json.Nodes.JsonObject
                {
                    ["op"] = "local", ["id"] = item.Id, ["path"] = file.Text("path"),
                    ["stamp"] = file.Text("stamp"), ["reveal"] = true
                });
            }, compact: true);
        }
    }

    // The project menu and individual file buttons share this path. Preserve
    // package constraints even when narrowing a multi-file result to one ZIP.
    private Task OpenProjectDistribution(Asset item, ProjectImport origin, AssetFile file, FileMenuSource source)
    {
        var name = file.Name;
        var selected = file.IsEdition ? origin.Narrow(name, file) : origin.Narrow(name);
        if (file.IsEdition) return OpenVerifiedEdition(item, file, true, selected);
        return OpenProductFiles(item.Id, item.Title, name: name, unity: true, origin: selected,
            scope: ProjectShortcut(item, origin, name, source));
    }

    // Share ItemCard's filename, edition, size and wrapping, but keep every
    // operation scoped to this registration and the project's search result.
    private FrameworkElement ProjectFileRows(Asset item, ProjectImport origin, ProjectScan scan,
        JsonElement product, Func<Task> recheck)
    {
        var panel = new StackPanel { Spacing = 3 };
        var library = workspace.State;
        var owner = client;
        var rows = ProjectDistribution.Read(item, origin, scan, product);
        // Match ItemCard's visible downloads. Keep the normal 40-row batch
        // instead of hiding the 13th Unity action in a second disclosure.
        var local = rows.Where(r => r.Saved).ToArray();
        if (local.Length > 0)
            panel.Children.Add(WorldFileRows(local, r => Row(r, r.File.Status), overflow: null));
        var shared = rows.Where(r => r.Shared).ToArray();
        if (shared.Length > 0)
            panel.Children.Add(WorldFileRows(shared, r => Row(r, r.File.Status), "ほかの版を確認"));
        // Folder registrations have no package identity, even for a name ending in .zip.
        if (origin.Hit == null && item.FolderNames.Length > 0)
            panel.Children.Add(WorldFileRows(item.FolderNames,
                name => WorldFileLine(item, name, "登録フォルダ", null), "ほかの登録フォルダ"));
        var remaining = rows.Where(r => !r.Saved && !r.Shared).ToArray();
        if (remaining.Length == 0) return panel;

        var missing = new StackPanel { Spacing = 3 };
        panel.Children.Add(missing);
        string? previous = null;
        HashSet<string>? offered = null;
        bool expanded = false;
        void Render(string status)
        {
            if (library != workspace.State) return;
            var remote = status == "unity" && hintLibrary == library && !remoteUnavailable &&
                remoteHints.TryGetValue(item.Id, out var hint) && hint.Until > Environment.TickCount64
                ? hint.UnityFiles : null;
            if (previous == status && offered == remote) return;
            previous = status;
            offered = remote;
            missing.Children.Clear();
            if (status == "offline")
                missing.Children.Add(LibraryPages.Band(InspectorNote("リモートを確認できません。"),
                    FileLink("再試行", () => RetryRemoteItem(item.Id)), 320));
            bool Found(ProjectDistribution row) => !row.File.IsEdition && remote?.Contains(row.File.Name) == true;
            var available = remaining.Where(Found).ToArray();
            if (available.Length > 0)
                missing.Children.Add(WorldFileRows(available, r => Row(r, "リモート", true), overflow: null));
            var rest = remaining.Where(r => !Found(r)).ToArray();
            if (rest.Length == 0) return;
            string label = status switch
            {
                "pending" => "確認中", "offline" or "remote" => "未確認", _ => "未ダウンロード"
            };
            UIElement Unavailable(ProjectDistribution row) => Row(row,
                row.File.IsEdition ? "未ダウンロード" : row.File.Status == "未取得" ? label : row.File.Status);
            if (rest.Length < 4 || origin.Hit != null)
                missing.Children.Add(WorldFileRows(rest, Unavailable, "ほかのファイル"));
            else
            {
                var body = new StackPanel();
                var fold = SavedDetails($"{label}　{rest.Length} 件", body, expanded);
                if (expanded) AppendBatch(body, rest, Unavailable);
                fold.Expanding += (_, _) =>
                {
                    expanded = true;
                    if (body.Children.Count == 0) AppendBatch(body, rest, Unavailable);
                };
                fold.Collapsed += (_, _) => expanded = false;
                missing.Children.Add(fold);
            }
        }

        var probeNames = remaining.Where(r => !r.File.IsEdition).Select(r => r.File.Name).ToArray();
        bool probe = library.RemoteConfigured && client.Host != null && probeNames.Length > 0;
        Render(probe ? "pending" : "missing");
        if (probe) TrackRemoteItem(missing, item.Id, Render, probeNames);
        return panel;

        FrameworkElement Row(ProjectDistribution row, string status, bool remote = false)
        {
            var file = row.File;
            string name = file.Name;
            var selected = file.IsEdition ? origin.Narrow(name, file) : origin.Narrow(name);
            var source = remote ? FileMenuSource.Remote : FileMenuSource.Local;
            return WorldFileLine(item, name, status, file, remote, projectMatch: row.Match, projectActions: actions =>
            {
                void Add(string text, string action, Func<Task> run, bool primary = false)
                {
                    var button = FileLink(text, () => LiveWork(text, async () =>
                    {
                        if (!panel.IsLoaded || client != owner || workspace.State != library ||
                            route.Kind != Screen.Project || route.Key != origin.Project.Id ||
                            !library.Projects.Contains(origin.Project) || owner.Discovery.Deliveries.Pending(origin.Project.Id)) return;
                        await run();
                        if (panel.IsLoaded) await recheck();
                    }, compact: true));
                    if (primary) button.Style = (Style)Resources["FileShortcutStyle"];
                    else button.MinWidth = 108;
                    var label = (file.IsEdition ? InspectionDisplay.Label(file.Variation) + "　" : "") +
                        InspectionDisplay.Label(name) + "　" + action;
                    AutomationProperties.SetName(button, label);
                    ToolTipService.SetToolTip(button, label);
                    actions.Children.Add(button);
                }
                if (file.IsEdition)
                {
                    if (row.Saved)
                    {
                        if (UnityMenuName(name))
                            Add("Unityで開く", $"「{InspectionDisplay.Label(origin.Project.Name)}」に渡す",
                                () => OpenProjectDistribution(item, origin, file, source), primary: true);
                        Add("保存先を開く", "保存先を開く", () => ShowEditionPlace(item, file, true, selected));
                        if (FilePlace.IsArchive(name))
                            Add("ファイルタブで見る", "ファイルタブで見る", () => ShowEditionPlace(item, file, false, selected));
                    }
                    if (!row.Saved || !UnityMenuName(name))
                        Add("ファイルを確認", "配布ファイルを確認", () => OpenVerifiedEdition(item, file, false, selected));
                    return;
                }
                if (!row.Shared && (row.Saved || remote) && UnityMenuName(name))
                    Add("Unityで開く", $"「{InspectionDisplay.Label(origin.Project.Name)}」に渡す",
                        () => OpenProjectDistribution(item, origin, file, source), primary: true);
                if (remote)
                    Add("ローカルへコピー…", "ローカルへコピー", async () =>
                    {
                        var scope = ProjectShortcut(item, origin, name, FileMenuSource.Remote);
                        var config = await Request("status");
                        var files = selected.Files((await FileChoices(item.Id, config)).EnumerateArray().ToArray());
                        scope.CheckProject(item.Id, selected, name, files);
                        if (files is not [var one] || !ProjectTransfer.IsRemoteSource(one))
                            throw new InvalidOperationException("リモートの版が変わりました。配布ファイルを確認してください。");
                        await CopyFile(item.Id, one, false, config, selected);
                    });
                else if (row.Saved)
                    Add("保存先を開く", "保存先を開く", () => ShowProductFile(item, name, source, revealSelection: true));
                if ((row.Saved || remote) && FilePlace.IsArchive(name))
                    Add("ファイルタブで見る", "ファイルタブで見る", () => ShowProductFile(item, name, source, origin: origin));
                // A saved row has no remote stamp. Only probe on demand, then let
                // the existing confirmation display the verified source and target.
                if (row.Saved && library.RemoteConfigured && owner.Host != null && BoothProductUrl(item) != null)
                    Add("リモートへコピー…", "リモートへコピー", async () =>
                    {
                        bool Current() => panel.IsLoaded && client == owner && owner.Host != null &&
                            workspace.State == library && route.Kind == Screen.Project && route.Key == origin.Project.Id;
                        if (!Current()) return;
                        var config = await Request("status");
                        if (!Current()) return;
                        if (config.Text("remote") == "")
                            throw new InvalidOperationException("リモートの保存先を設定し直してください。");
                        var listing = await FileChoices(item.Id, config);
                        if (!Current()) return;
                        var files = selected.Files(listing.EnumerateArray().ToArray());
                        if (files is not [var one] || one.Text("file") != name || !one.Flag("copyAllowed") ||
                            one.Flag("sharedLocal") || one.Flag("ambiguous") || one.Text("path") == "" || one.Text("stamp") == "" ||
                            string.Join(" ", one.Text("variation").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)) != file.Variation ||
                            file.Bytes is > 0 && UnitySourceChoice.VerifiedBytes(one) != file.Bytes)
                            throw new InvalidOperationException("版や保存先が変わったか、コピー対象外のファイルです。配布ファイルを確認してください。");
                        if (one.Text("remoteState") == "local")
                            await CopyFile(item.Id, one, true, config, selected);
                        else
                            await FileActions(item.Id, item.Title, files, probed: config, origin: selected, current: Current,
                                fileNotice: one.Text("remoteState") == "both"
                                    ? "リモートにも同名のファイルがあります。「内容を照合」で比較できます。"
                                    : "リモートへコピーできません。保存先を確認してください。");
                    });
                if (row.Shared || !row.Saved && !remote || !UnityMenuName(name))
                    Add(row.Shared ? "版を確認" : "ファイルを確認", "配布ファイルを確認",
                        () => FileActions(item.Id, item.Title, origin: selected));
            });
        }
    }
}
