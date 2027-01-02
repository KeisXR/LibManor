using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;

namespace LibManor;

public sealed partial class MainPage
{
    private static readonly System.Runtime.CompilerServices.ConditionalWeakTable<AssetFile[], HashSet<string>> RepeatedNames = new();

    private static HashSet<string> DuplicateFileNames(Asset item) =>
        RepeatedNames.GetValue(item.FileDetails, static files => files.GroupBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
            .Where(group => group.Skip(1).Any()).Select(group => group.Key).ToHashSet(StringComparer.OrdinalIgnoreCase));

    private FrameworkElement CardFiles(Asset item, LibrarySearch.Product? match, bool compact = false)
    {
        var list = new StackPanel { Spacing = 3 };
        var files = FilesOf(item);
        bool live = client.Host != null;
        if (live && files.Any(file => file.SharedEditions.Length > 0))
        {
            var repeated = DuplicateFileNames(item);
            files = files.SelectMany(file => !repeated.Contains(file.Name) && file.Editions() is { Length: > 0 } versions
                ? versions : new[] { file }).ToArray();
        }
        void Details() => LiveWork("配布ファイル", () => FileActions(item.Id, item.Title));

        if (files.Any(f => f.Name.Length is >= 4 and <= 12 && f.Name.All(char.IsAsciiDigit)))
            list.Children.Add(InspectorNote("ファイル名を取得できていません。BOOTH から商品情報を読み込み直してください。"));
        var folders = item.FolderNames;
        if (match != null && (match.MatchedFiles.Length > 0 || match.MatchedFolders.Length > 0))
        {
            var names = match.MatchedFiles.ToHashSet(StringComparer.Ordinal);
            var paths = match.MatchedFolders.ToHashSet(StringComparer.Ordinal);
            list.Children.Add(InspectorHeading("一致したファイル・フォルダー", 13));
            bool Matched(AssetFile file) => names.Contains(file.Name) &&
                (match.MatchedEdition == null || !file.IsEdition || file.Variation == match.MatchedEdition.Variation);
            AddCardFiles(list, item, files.Where(Matched).ToArray(), folders.Where(paths.Contains).ToArray(), compact);
            var other = files.Where(f => !Matched(f)).ToArray();
            var remaining = folders.Where(f => !paths.Contains(f)).ToArray();
            int count = other.Length + remaining.Length;
            if (count > 0)
            {
                var body = new StackPanel { Spacing = 3 };
                var fold = new Expander
                {
                    Header = $"ほかのファイル・フォルダー {count}件", Content = body,
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                };
                fold.Expanding += (_, _) =>
                {
                    if (body.Children.Count == 0) AddCardFiles(body, item, other, remaining, compact);
                };
                list.Children.Add(fold);
            }
            return list;
        }
        AddCardFiles(list, item, files, folders, compact);
        if (live && item.Saved && item.FileDetails.Length == 0)
            list.Children.Add(FileShortcut(item));
        if (files.Length == 0 && item.FolderNames.Length == 0)
        {
            if (!item.Saved && client.Host is { } host)
            {
                list.Children.Add(EmptyCardFiles(item, host, Details));
                return list;
            }
            var note = InspectorNote(item.Saved ? "保存記録があります。" : "ファイル情報がまだありません。");
            var action = live ? FileLink("配布ファイルを確認", Details)
                : FileLink("インポートを開く", () => Navigate(new(Screen.Import)));
            list.Children.Add(LibraryPages.Band(note, action, 300));
        }
        return list;
    }

    private void AddCardFiles(StackPanel list, Asset item, AssetFile[] files, string[] folders, bool compact = false)
    {
        // Keep batches separate so "more" preserves the original group order.
        var present = files.Where(f => f.Status != "未取得").ToArray();
        if (present.Length > 0)
            list.Children.Add(WorldFileRows(present, file => WorldFileLine(item, file.Name, file.Status, file),
                compact ? "ほかのファイル" : null));
        if (folders.Length > 0)
            list.Children.Add(WorldFileRows(folders, name => WorldFileLine(item, name, "登録フォルダ", file: null),
                compact ? "ほかの登録フォルダー" : null));

        var missing = files.Where(f => f.Status == "未取得").ToArray();
        if (missing.Length > 0) list.Children.Add(WorldMissingFiles(item, missing, compact));
    }

    private static StackPanel WorldFileRows<T>(T[] files, Func<T, UIElement> draw, string? overflow)
    {
        var rows = new StackPanel();
        // Unlike the virtualized world/search results, several avatar groups
        // are realized together. Only build the long tail when it is opened.
        const int visible = 12;
        if (overflow == null || files.Length <= visible)
        {
            AppendBatch(rows, files, draw);
            return rows;
        }
        foreach (var file in files.Take(visible)) rows.Children.Add(draw(file));
        var more = new Expander
        {
            Header = $"{overflow} {files.Length - visible}件",
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        more.Expanding += (_, _) =>
        {
            if (more.Content != null) return;
            var rest = new StackPanel();
            AppendBatch(rest, files[visible..], draw);
            more.Content = rest;
        };
        rows.Children.Add(more);
        return rows;
    }

    // Resolve remote availability in the shared visible-items batch, including
    // names behind a closed disclosure. Only exact matches get a Unity shortcut.
    private StackPanel WorldMissingFiles(Asset item, AssetFile[] missing, bool compact)
    {
        var rows = new StackPanel { Spacing = 3 };
        var state = workspace.State;
        bool missingExpanded = false, previousExpanded = false;
        string? previous = null;
        HashSet<string>? offered = null;
        // A share hint identifies a name, never a particular edition.
        var repeated = DuplicateFileNames(item);
        var probeNames = missing.Where(f => !f.IsEdition && !f.SharedName && !repeated.Contains(f.Name))
            .Select(f => f.Name).ToArray();
        void Render(string status)
        {
            if (workspace.State != state) return;
            var remote = status == "unity" && hintLibrary == state && !remoteUnavailable &&
                remoteHints.TryGetValue(item.Id, out var hint) && hint.Until > Environment.TickCount64
                ? hint.UnityFiles : null;
            if (status == previous && offered == remote) return;
            previous = status;
            offered = remote;
            if (remote != null)
                remote = remote.Intersect(probeNames, StringComparer.Ordinal).ToHashSet(StringComparer.Ordinal);
            rows.Children.Clear();
            if (status == "offline")
                rows.Children.Add(LibraryPages.Band(InspectorNote("リモートのフォルダを確認できません。"),
                    FileLink("もう一度確認", () => RetryRemoteItem(item.Id)), 320));
            if (status == "remote")
                rows.Children.Add(LibraryPages.Band(InspectorNote("リモートにファイルがあります。"),
                    FileLink("配布ファイルを確認", () => LiveWork("配布ファイル", () => FileActions(item.Id, item.Title))), 320));
            if (remote != null)
                rows.Children.Add(WorldFileRows(missing.Where(f => remote.Contains(f.Name)).ToArray(),
                    file => WorldFileLine(item, file.Name, "リモート", file, remote: true),
                    compact ? "ほかのリモートファイル" : null));
            // A previous edition can still be saved locally or on the share.
            // Only fold it after the available rows have been taken out.
            var rest = missing.Where(f => remote?.Contains(f.Name) != true).ToArray();
            var current = rest.Where(f => !f.Superseded).ToArray();
            var superseded = rest.Where(f => f.Superseded).ToArray();
            var label = status switch { "pending" => "確認中", "offline" or "remote" => "未確認", _ => "未ダウンロード" };
            void Append(StackPanel target, AssetFile[] group) =>
                AppendBatch(target, group, file => WorldFileLine(item, file.Name, file.IsEdition ? "未ダウンロード" : label, file));
            if (current.Length < 4) Append(rows, current);
            else Fold(label, current, missingExpanded, value => missingExpanded = value);
            if (superseded.Length > 0)
                Fold("以前のファイル", superseded, previousExpanded, value => previousExpanded = value);

            void Fold(string title, AssetFile[] group, bool expanded, Action<bool> remember)
            {
                var body = new StackPanel { Spacing = 3 };
                var fold = new Expander
                {
                    Header = $"{title} {group.Length}件", Content = body, IsExpanded = expanded,
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                };
                if (expanded) Append(body, group);
                fold.Expanding += (_, _) => { remember(true); if (body.Children.Count == 0) Append(body, group); };
                fold.Collapsed += (_, _) => remember(false);
                rows.Children.Add(fold);
            }
        }
        bool probe = client.Host != null && state.RemoteConfigured && probeNames.Length > 0;
        Render(probe ? "pending" : "missing");
        if (probe) TrackRemoteItem(rows, item.Id, Render, probeNames);
        return rows;
    }

    private FrameworkElement WorldFileLine(Asset item, string name, string status, AssetFile? file, bool remote = false,
        Action<CommandStrip>? projectActions = null, string projectMatch = "")
    {
        bool folder = file == null;
        bool saved = status is "保存済み" or "一部あり";
        var label = InspectionDisplay.Label(name);
        var variation = InspectionDisplay.Label(file?.EditionLabels ?? "").Trim();
        bool shared = file?.SharedName == true || file != null && item.FileDetails.Length > 1 &&
            DuplicateFileNames(item).Contains(name);
        if (shared) status = "複数の版";
        var bytes = file?.Bytes;
        var info = new TextBlock { FontSize = 13, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
        info.Inlines.Add(new Run { Text = label });
        if (file?.IsNew == true)
            info.Inlines.Add(new Run
            {
                Text = "　新しいファイル", FontSize = 12, Foreground = SettingsBrush("GoodBrush"),
                FontWeight = Microsoft.UI.Text.FontWeights.SemiBold
            });
        if (variation.Length > 0)
            info.Inlines.Add(new Run { Text = "　" + variation, FontSize = 12, Foreground = SettingsBrush("MutedBrush") });
        var availability = new Run
        {
            Text = "　" + status + (bytes is > 0 ? "　" + FormatSize(bytes.Value) : ""),
            FontSize = 12, Foreground = SettingsBrush(saved ? "GoodBrush" : "MutedBrush")
        };
        info.Inlines.Add(availability);
        if (projectMatch.Length > 0)
            info.Inlines.Add(new Run { Text = "　" + InspectionDisplay.Label(projectMatch), FontSize = 12 });
        ToolTipService.SetToolTip(info, variation.Length > 0 ? label + "　" + variation : label);
        var actions = new CommandStrip { Spacing = 4, HorizontalAlignment = HorizontalAlignment.Right };
        void Add(string text, Action run)
        {
            var button = LiveButton(text, run);
            button.FontSize = 12;
            button.MinWidth = 0;
            button.MinHeight = 26;
            button.Padding = new(8, 3, 8, 3);
            AutomationProperties.SetName(button, label + (file?.IsEdition == true ? "　" + variation : "") +
                (folder ? "　登録フォルダ　" : "　") + text);
            if (text == "Unityで開く")
            {
                button.Style = (Style)Resources["FileShortcutStyle"];
                ToolTipService.SetToolTip(button, UnityFileHint(name));
            }
            actions.Children.Add(button);
        }
        const string inspect = "ファイルタブで見る", reveal = "保存先を開く";
        if (projectActions != null) projectActions(actions);
        else if (client.Host == null)
        {
            if (!folder) Add(inspect, () => ShowPanelProduct(item, Panel.Files, name));
        }
        else if (shared)
            Add("版を確認", () => RunFileShortcut(item, name, false));
        else if (file is { IsEdition: true } edition)
        {
            if (saved)
            {
                Add(reveal, () => OpenEditionPlace(item, edition, true));
                if (FilePlace.IsArchive(name)) Add(inspect, () => OpenEditionPlace(item, edition, false));
                if (UnityMenuName(name)) Add("Unityで開く", () => OpenEdition(item, edition, true));
            }
            else Add("配布ファイルを確認", () => OpenEdition(item, edition, false));
        }
        else if (folder || saved || remote)
        {
            var source = folder ? FileMenuSource.Folder : remote ? FileMenuSource.Remote : FileMenuSource.Local;
            if (!remote)
                Add(reveal, () => LiveWork(reveal, () => ShowProductFile(item, name, source, revealSelection: true), compact: true));
            if (folder || FilePlace.IsArchive(name))
                Add(inspect, () => LiveWork(inspect, () => ShowProductFile(item, name, source), compact: true));
            if (!folder && UnityMenuName(name)) actions.Children.Add(FileShortcut(item, name));
            if (status == "一部あり")
                Add("版を確認", () => RunFileShortcut(item, name, false));
            else if (!folder && workspace.State.RemoteConfigured)
                Add(remote ? "ローカルへコピー…" : "リモート…", () => RunFileShortcut(item, name, false));
        }
        else
            Add(status == "未ダウンロード" && file?.Superseded == false ? "ダウンロード…" : "配布ファイルを確認",
                () => RunFileShortcut(item, name, false));

        if (projectActions == null && client.Host != null && !shared && !remote && !saved &&
            file is { Status: "未取得" } && actions.Children.FirstOrDefault() is Button receive)
            WatchCardDownload(item, file, info, availability, actions, receive);

        // Leave room for readable filenames. On smaller cards the actions wrap
        // together below the name and can themselves flow to a second line.
        FrameworkElement filename = projectActions == null && client.Host != null && !shared && !remote &&
            file is { Status: "保存済み" } && status == "保存済み" ? CardFileName(item, file, info) : info;
        FrameworkElement commands = filename is Button link && file != null
            ? SavedCardActions(item, file, link, availability, actions) : actions;
        var row = LibraryPages.Band(filename, commands, 150 + 112 * actions.Children.Count);
        return new Border { Child = row, Padding = new(0, 3, 0, 3),
            BorderThickness = new(0, 1, 0, 0), BorderBrush = SettingsBrush("RuleBrush") };
    }

    private FrameworkElement SavedCardActions(Asset item, AssetFile file, Button link, Run availability, CommandStrip actions)
    {
        var checks = CurrentFileChecks;
        var name = AutomationProperties.GetName(link);
        var hint = ToolTipService.GetToolTip(link);
        var label = availability.Text;
        var panel = new Grid();
        panel.Children.Add(actions);
        Button? retry = null;
        void Update(string id)
        {
            if (id != item.Id) return;
            bool missing = checks.ForFile(id, file) != null;
            if (missing && retry == null)
            {
                retry = LiveButton("登録先を再確認", () =>
                {
                    if (link.IsLoaded && checks == CurrentFileChecks && checks.ForFile(id, file) is { } edition)
                        RecheckCard(item, edition);
                });
                retry.HorizontalAlignment = HorizontalAlignment.Right;
                AutomationProperties.SetName(retry, file.Name + "　" + file.Variation + "　登録先を再確認");
                panel.Children.Add(retry);
            }
            if (retry == null) return;
            actions.Visibility = If(!missing);
            retry.Visibility = If(missing);
            availability.Text = missing ? "　要再確認" : label;
            availability.Foreground = SettingsBrush(missing ? "MutedBrush" : "GoodBrush");
            var action = file.Name + "　" + file.Variation + "の登録先を再確認";
            AutomationProperties.SetName(link, missing ? action : name);
            ToolTipService.SetToolTip(link, missing ? action : hint);
        }
        panel.Loaded += (_, _) =>
        {
            checks.Changed -= Update;
            checks.Changed += Update;
            Update(item.Id);
        };
        panel.Unloaded += (_, _) => checks.Changed -= Update;
        return panel;
    }
}
