using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task UnlinkedFiles()
    {
        var owner = Host;
        bool Current() => IsLoaded && client.Host == owner;
        async Task<UnlinkedPage> Read(long offset)
        {
            var result = await owner.Send(new JsonObject { ["op"] = "unlinked", ["offset"] = offset });
            return UnlinkedPage.Read(offset, result);
        }

        var page = await Read(0);
        if (!Current()) return;
        if (page.Total == 0) { LiveMessage("未照合のファイルはありません。"); return; }
        var options = UnlinkedProduct.Options(await Request("managed"));
        if (!Current()) return;
        var products = options.ToDictionary(p => p.Id, StringComparer.Ordinal);
        var drafts = new Dictionary<UnlinkedEntry, UnlinkedPicker>();
        var panel = new Grid { RowSpacing = 10 };
        panel.RowDefinitions.Add(new() { Height = GridLength.Auto });
        panel.RowDefinitions.Add(new() { Height = new(1, GridUnitType.Star) });
        FitUnityPicker(panel, 528, sizeToContent: true);
        var dialog = new ContentDialog { XamlRoot = XamlRoot, Title = "未照合のファイル",
            Content = panel, CloseButtonText = "閉じる" };
        bool working = false, closed = false;
        dialog.Closing += (_, e) => { if (working) e.Cancel = true; else closed = true; };
        FilePlace? browse = null;
        UnlinkedEntry? inspect = null;
        (UnlinkedProduct Product, FilePanelSource Source)? open = null;
        var count = InspectorHeading("");
        var previous = FileLink("前へ");
        var next = FileLink("次へ");
        var reload = FileLink("再読み込み");
        var note = InspectorNote("");
        note.MaxLines = 3;
        AutomationProperties.SetLiveSetting(note, AutomationLiveSetting.Polite);
        var receipt = new StackPanel { Spacing = 4 };
        receipt.Visibility = Visibility.Collapsed;
        receipt.Children.Add(note);
        var header = new StackPanel { Spacing = 6 };
        header.Children.Add(LibraryPages.Band(count, LibraryPages.Strip(previous, next, reload), 366));
        var search = new TextBox { PlaceholderText = "このページのファイル名・パスを絞り込む" };
        AutomationProperties.SetName(search, search.PlaceholderText);
        header.Children.Add(search);
        header.Children.Add(receipt);
        panel.Children.Add(header);
        var rows = new StackPanel { Spacing = 4 };
        var scroll = new ScrollViewer { Content = rows, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        Grid.SetRow(scroll, 1);
        panel.Children.Add(scroll);
        var filter = search.WatchFilter();
        filter.Changed += _ => { if (!working) ShowPage(0); };
        previous.Click += (_, _) => Run(() => Move(page.Previous));
        next.Click += (_, _) => Run(() => Move(page.Next));
        reload.Click += (_, _) => Run(() => Move(page.Offset, refreshProducts: true));

        async void Run(Func<Task> work)
        {
            if (working || closed || !Current()) return;
            working = true;
            panel.IsHitTestVisible = false;
            try { await work(); }
            catch (Exception ex)
            {
                if (Current()) note.Text = ex is InvalidOperationException ? ex.Message :
                    "処理を完了できませんでした。一覧を読み直してください。";
            }
            finally
            {
                receipt.Visibility = If(note.Text.Length > 0);
                working = false;
                panel.IsHitTestVisible = true;
            }
        }

        void ShowPage(double offset)
        {
            search.Visibility = If(page.Total > 8 || search.Text.Length > 0);
            var matches = page.Filter(filter.Text);
            count.Text = page.Total == 0 ? "残り 0 件" : $"{page.Offset + 1:N0} ～ {page.Next:N0} / {page.Total:N0} 件";
            if (matches.Length != page.Files.Length) count.Text += $"　該当 {matches.Length:N0} 件";
            previous.IsEnabled = page.Offset > 0;
            next.IsEnabled = page.Next < page.Total;
            rows.Children.Clear();
            if (page.Total == 0) rows.Children.Add(InspectorNote("未照合のファイルはありません。"));
            else if (matches.Length == 0) rows.Children.Add(InspectorNote("このページに該当するファイルがありません。"));
            else AppendBatch(rows, matches, Draw, UnlinkedPage.Limit);
            if (offset > 0) scroll.UpdateLayout();
            scroll.ChangeView(null, offset, null, true);
        }

        async Task Move(long offset, bool retain = false, bool refreshProducts = false)
        {
            double position = retain ? scroll.VerticalOffset : 0;
            var updated = await Read(offset);
            if (Current() && updated.Last < offset) updated = await Read(updated.Last);
            if (!Current()) return;
            if (refreshProducts)
            {
                var latest = UnlinkedProduct.Options(await Request("managed"));
                if (!Current()) return;
                products = latest.ToDictionary(p => p.Id, StringComparer.Ordinal);
                options = latest;
            }
            foreach (var entry in drafts.Keys.Where(entry => !updated.StillListed(entry)).ToArray())
                drafts.Remove(entry);
            if (page.Offset != updated.Offset)
            {
                filter.Restore("");
                search.Text = "";
            }
            page = updated;
            if (!retain)
            {
                note.Text = "";
                if (receipt.Children.Count > 1) receipt.Children.RemoveAt(1);
            }
            ShowPage(position);
        }

        async Task Link(UnlinkedEntry file, UnlinkedProduct product)
        {
            if (receipt.Children.Count > 1) receipt.Children.RemoveAt(1);
            var fresh = await Read(page.Offset);
            if (!Current()) return;
            if (!fresh.StillListed(file))
            {
                note.Text = "未照合の一覧が変わりました。ファイルを選び直してください。";
                await Move(page.Offset, true);
                return;
            }
            await owner.Send(new JsonObject { ["op"] = "link", ["path"] = file.Path, ["id"] = product.Id });
            if (!Current()) return;
            note.Text = $"「{file.Name}」を「{product.Title}」に結び付けました。";
            try
            {
                await Move(page.Offset, true);
                if (!Current()) return;
                await ReloadLive();
                if (!Current() || file.Folder || !UnityMenuName(file.Name)) return;
                var files = await Request("files", product.Id);
                if (!Current() || file.UnitySource(product.Id, files) is not { } source) return;
                var send = FileLink("Unityで開く", () =>
                {
                    if (working || closed || !Current()) return;
                    open = (product, source);
                    dialog.Hide();
                });
                AutomationProperties.SetName(send, $"{file.Name} を Unityで開く");
                receipt.Children.Add(send);
            }
            catch (Exception)
            {
                note.Text = "結び付けましたが、最新の保存状況を確認できません。再読み込みしてください。";
            }
        }

        UIElement Draw(UnlinkedEntry file)
        {
            var block = new StackPanel { Spacing = 5 };
            var summary = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
            var name = InspectorHeading(InspectionDisplay.Label(file.Name));
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            name.MaxLines = 2;
            summary.Children.Add(name);
            var parent = Path.GetFileName(Path.GetDirectoryName(file.Path));
            var meta = InspectorNote((file.Folder ? "フォルダ" : "ファイル") + " ・ " + FormatSize(file.Size) +
                (string.IsNullOrEmpty(parent) ? "" : "　" + InspectionDisplay.Label(parent)));
            meta.TextTrimming = TextTrimming.CharacterEllipsis;
            meta.MaxLines = 1;
            summary.Children.Add(meta);
            ToolTipService.SetToolTip(summary, file.Path);
            AutomationProperties.SetHelpText(name, file.Path);
            var actions = new CommandStrip { Spacing = 6 };
            var menu = new MenuFlyout();
            void Add(string title, Action action, bool primary = false)
            {
                var button = primary ? LiveButton(title, action) : FileLink(title, action);
                if (primary)
                {
                    button.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
                    button.Content = new TextBlock { Text = title, TextWrapping = TextWrapping.Wrap, MaxLines = 2,
                        TextTrimming = TextTrimming.CharacterEllipsis };
                    button.MaxWidth = Math.Max(184, panel.Width - 32);
                    ToolTipService.SetToolTip(button, title);
                }
                AutomationProperties.SetName(button, file.Name + "　" + title);
                actions.Children.Add(button);
                ActionItem(menu, title, action);
            }
            if (products.TryGetValue(file.Candidate, out var candidate))
                Add($"「{candidate.Title}」に結び付ける", () => Run(() => Link(file, candidate)), true);
            StackPanel? picker = null;
            void Expand(UnlinkedPicker draft, bool focus)
            {
                picker = new StackPanel { Spacing = 6 };
                if (options.Length == 0)
                {
                    draft.Selected = null;
                    picker.Children.Add(InspectorNote("選べる商品がありません。商品を登録してから再読み込みしてください。"));
                    block.Children.Add(picker);
                    return;
                }
                var query = new TextBox { Text = draft.Query, PlaceholderText = "商品名・ショップ・商品番号で検索" };
                AutomationProperties.SetName(query, file.Name + " の商品を検索");
                var list = new ComboBox { PlaceholderText = "商品を選ぶ", HorizontalAlignment = HorizontalAlignment.Stretch };
                AutomationProperties.SetName(list, file.Name + " を結び付ける商品");
                var back = FileLink("前の候補");
                var more = FileLink("次の候補");
                var range = InspectorNote("");
                range.VerticalAlignment = VerticalAlignment.Center;
                var pager = LibraryPages.Strip(back, range, more);
                UnlinkedProduct[] visible = [];
                var apply = LiveButton("選択した商品に結び付ける", () =>
                {
                    if (draft.Selected is { } selected && query.Text == draft.Query) Run(() => Link(file, selected));
                });
                apply.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
                AutomationProperties.SetName(apply, file.Name + " を選択した商品に結び付ける");
                list.SelectionChanged += (_, _) =>
                {
                    int index = list.SelectedIndex;
                    draft.Selected = index >= 0 && index < visible.Length ? visible[index] : null;
                    apply.IsEnabled = draft.Selected != null;
                };
                void Filter(string text, int offset)
                {
                    visible = draft.Page(options, text, offset);
                    var selected = draft.Selected;
                    list.ItemsSource = visible.Select(p => p.Label).ToArray();
                    list.SelectedIndex = selected == null ? -1 : Array.IndexOf(visible, selected);
                    apply.IsEnabled = list.SelectedIndex >= 0;
                    list.PlaceholderText = visible.Length == 0 ? "該当する商品がありません" : "商品を選ぶ";
                    list.IsEnabled = visible.Length > 0;
                    back.IsEnabled = draft.Offset > 0;
                    more.IsEnabled = draft.HasNext;
                    pager.Visibility = If(back.IsEnabled || more.IsEnabled);
                    range.Text = $"{draft.Offset + 1:N0} ～ {draft.Offset + visible.Length:N0} 件目";
                }
                back.Click += (_, _) => Filter(draft.Query, draft.Offset - UnlinkedPicker.Limit);
                more.Click += (_, _) => Filter(draft.Query, draft.Offset + UnlinkedPicker.Limit);
                query.WatchFilter(text => Filter(text, 0));
                Filter(draft.Query, draft.Offset);
                picker.Children.Add(query);
                picker.Children.Add(list);
                picker.Children.Add(pager);
                picker.Children.Add(apply);
                void FocusOnce(object sender, RoutedEventArgs args)
                {
                    query.Loaded -= FocusOnce;
                    query.Focus(FocusState.Programmatic);
                }
                if (focus) query.Loaded += FocusOnce;
                block.Children.Add(picker);
            }
            Add(candidate == null ? "商品を選ぶ" : "別の商品を選ぶ", () =>
            {
                if (!drafts.TryGetValue(file, out var draft)) drafts[file] = draft = new();
                draft.Expanded = picker == null;
                if (picker == null) Expand(draft, true);
                else { block.Children.Remove(picker); picker = null; }
            });
            Add("開く", () =>
            {
                if (working || closed || !Current()) return;
                if (file.IsPackage)
                {
                    inspect = file;
                    dialog.Hide();
                    return;
                }
                Run(async () =>
                {
                    if (receipt.Children.Count > 1) receipt.Children.RemoveAt(1);
                    note.Text = "";
                    await owner.Send(file.OpenRequest("local"));
                });
            });
            if (file.Folder || FilePlace.IsArchive(file.Name))
                Add("ファイルタブで見る", () =>
                {
                    if (working || closed || !Current()) return;
                    browse = new(file.Path, file.Folder ? null : "");
                    dialog.Hide();
                });
            Add("保存先を開く", () => Run(() => owner.Send(new JsonObject { ["op"] = "revealPath", ["path"] = file.Path })));
            menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, "ファイル名をコピー", () => CopyLibraryText("ファイル名", file.Name));
            ActionItem(menu, "フルパスをコピー", () => CopyLibraryText("フルパス", file.Path));
            block.Children.Add(LibraryPages.Band(summary, actions,
                candidate != null || file.Folder || FilePlace.IsArchive(file.Name) ? 600 : 448, 242));
            if (drafts.TryGetValue(file, out var saved) && saved.Expanded) Expand(saved, false);
            return new Border { Child = block, Padding = new(2, 9, 8, 9), BorderBrush = SettingsBrush("RuleBrush"),
                BorderThickness = new(0, 1, 0, 0), ContextFlyout = menu };
        }

        ShowPage(0);
        while (true)
        {
            closed = false;
            await dialog.ShowAsync();
            if (!Current()) return;
            if (inspect == null) break;
            // The Unity review owns its own dialog. Keep this page and filter
            // for the return trip, including when the user cancels review.
            var file = inspect;
            inspect = null;
            try
            {
                var listing = file.OpenRequest("packages");
                listing["useAssociation"] = true;
                var data = await owner.Send(listing);
                if (!Current()) return;
                var stamp = data.Text("stamp");
                if (!ProjectTransfer.SinglePackage(data, stamp))
                    throw new InvalidOperationException("単体の Unity パッケージを選び直してください。");
                var command = file.OpenRequest("inspect");
                command["stamp"] = stamp;
                command["entries"] = new JsonArray("");
                await InspectAndDeliver(command, null, new UnityLaunchChoice(), 1, InspectionDisplay.Label(file.Name),
                    allowDirect: false, useAssociation: true);
            }
            catch (InvalidOperationException ex)
            {
                if (receipt.Children.Count > 1) receipt.Children.RemoveAt(1);
                note.Text = ex.Message;
                receipt.Visibility = Visibility.Visible;
            }
            if (!Current()) return;
        }
        if (browse != null) await BrowseSavedFile(browse);
        else if (open is { } chosen)
        {
            var (product, source) = chosen;
            var match = await ResolvePanelFile(product.Id, source.DiskPath, source);
            if (Current()) await UnityImport(product.Id, source.DiskPath, source.Stamp,
                sourceLabel: product.Title + "　" + SourceName(match), edition: FileEdition.From(product.Title, match));
        }
    }
}
