using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task AddItems(Asset[] selected, bool preferEditing = false)
    {
        if (busy || selected.Length == 0) return;
        selected = selected.DistinctBy(a => a.Id).ToArray();
        var state = workspace.State;
        var owner = client;
        var destinations = new LibManor.SetDestinations(state, selected);
        // AssetBatchDialog starts with the current editing target. Keep the
        // chooser first when explicitly asked for "ほかのセットから選ぶ".
        var editing = preferEditing ? destinations.EditingTarget(editingSetId, editingFolderId) : null;
        var initial = route.Kind == Screen.Avatar ? new[] { route.Key } : [];
        var query = "";
        double offset = 0;
        int rendered = 0;
        bool Current()
        {
            if (busy) return false;
            if (ReferenceEquals(owner, client) && ReferenceEquals(state, workspace.State)) return true;
            LiveMessage("セットの内容が変わりました。追加先を選び直してください。", InfoBarSeverity.Warning);
            return false;
        }

        while (Current())
        {
            if (destinations.Count > 0)
            {
                var choice = editing != null ? new DestinationChoice { Target = editing }
                    : await ChooseDestination(destinations, selected, query, offset, rendered);
                bool usedEditor = editing != null;
                editing = null; // Back now restores the chooser's own search and scroll.
                if (!choice.Create && choice.Target == null) return;
                if (!Current()) return;
                (query, offset, rendered) = (choice.Query, choice.Offset, choice.Rendered);
                if (choice.Target is { } target)
                {
                    if (usedEditor || selected.Length > 1)
                    {
                        var review = ReviewSetAddition(selected, target, usedEditor);
                        var answer = await review.ShowAsync();
                        if (answer == ContentDialogResult.Secondary) continue;
                        if (answer != ContentDialogResult.Primary || !Current()) return;
                        if (usedEditor && (target.Set.Id != editingSetId || target.FolderId != editingFolderId))
                        {
                            LiveMessage("編集中の追加先が変わりました。もう一度選んでください。", InfoBarSeverity.Warning);
                            return;
                        }
                    }
                    await AddProductsToSet(target.Set, target.FolderId, selected, selectionBar: preferEditing);
                    return;
                }
            }

            var name = new TextBox { Header = "セット名", MaxLength = 120, PlaceholderText = "無題のセット" };
            var avatars = SetTargetPicker(state, initial);
            var form = new StackPanel { Spacing = 10 };
            form.Children.Add(SetSelectionSummary(selected));
            form.Children.Add(name);
            form.Children.Add(avatars.View);
            var create = Prompt("新規セット", new ScrollViewer
                { Content = form, MaxHeight = Math.Max(220, Root.ActualHeight - 235) }, "作成して追加");
            if (destinations.Count > 0) create.SecondaryButtonText = "戻る";
            create.Opened += (_, _) => name.Focus(FocusState.Programmatic);
            var response = await create.ShowAsync();
            if (response == ContentDialogResult.Secondary) continue;
            if (response != ContentDialogResult.Primary || !Current()) return;
            var title = string.IsNullOrWhiteSpace(name.Text) ? "無題のセット" : name.Text.Trim();
            var ids = selected.Select(a => a.Id).ToArray();
            var updated = await Change(() => owner.CreateAsync(title, ids, avatarIds: avatars.Selected()));
            if (updated?.Sets.FirstOrDefault(s => s.Id == updated.ChangedId) is not { } saved) return;
            if (selected.Length == 1 && preferEditing)
                SelectionAddedNotice($"「{saved.Name}」を作成して追加しました。", saved);
            else if (selected.Length == 1)
                LiveMessage($"「{saved.Name}」を作成して追加しました。", actions: [new("セットを開く", () => OpenSet(saved.Id))]);
            else await ShowCreatedSet(saved, ids.Length);
            return;
        }
    }

    private static FrameworkElement SetSelectionSummary(Asset[] selected, SetDestination? target = null)
    {
        if (selected.Length == 1)
        {
            var title = Paragraph(selected[0].Title);
            title.MaxLines = 2;
            title.TextTrimming = TextTrimming.CharacterEllipsis;
            ToolTipService.SetToolTip(title, selected[0].Title);
            return title;
        }
        var missing = target?.MissingIds.ToHashSet();
        var names = selected.Select(a => a.Title + (missing?.Contains(a.Id) == false ? "（追加済み）" : ""));
        var details = new StackPanel { Spacing = 4 };
        details.Children.Add(InspectorHeading($"選択中の {selected.Length} 件"));
        details.Children.Add(new ScrollViewer { Content = InspectorNote(string.Join("\n", names)), MaxHeight = target == null ? 52 : 160 });
        return details;
    }

    private ContentDialog ReviewSetAddition(Asset[] selected, SetDestination target, bool editing)
    {
        var body = new StackPanel { Spacing = 10 };
        if (editing) body.Children.Add(InspectorNote("編集中の追加先"));
        body.Children.Add(InspectorHeading(target.Title));
        body.Children.Add(InspectorNote(target.Subtitle));
        body.Children.Add(SetSelectionSummary(selected, target));
        body.Children.Add(InspectorNote("追加済みの商品はファイル指定も含めてそのまま残します。"));
        var dialog = Prompt("セットに追加", new ScrollViewer { Content = body, MaxHeight = Math.Max(220, Root.ActualHeight - 235) },
            $"{target.MissingIds.Length} 件を追加");
        dialog.SecondaryButtonText = editing ? "追加先を変更" : "戻る";
        return dialog;
    }

    private sealed class DestinationChoice
    {
        internal SetDestination? Target;
        internal bool Create;
        internal string Query = "";
        internal double Offset;
        internal int Rendered;
    }

    private async Task<DestinationChoice> ChooseDestination(
        SetDestinations destinations, Asset[] selected, string query, double offset, int rendered, string[]? copyFiles = null)
    {
        var choice = new DestinationChoice();
        // The page may still be scoped to another set or to worlds only.
        var products = workspace.State.Items.Concat(workspace.State.Worlds).ToLookup(a => a.Id);
        var panel = new Grid { RowSpacing = 10 };
        panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        panel.RowDefinitions.Add(new RowDefinition { Height = new(1, GridUnitType.Star), MinHeight = 64 });
        panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        FitUnityPicker(panel, 530, sizeToContent: true);
        var dialog = new ContentDialog
        {
            Title = copyFiles == null ? "追加先を選ぶ" : "コピー先を選ぶ", Content = panel, XamlRoot = XamlRoot, CloseButtonText = "キャンセル"
        };
        var header = new StackPanel { Spacing = 10 };
        header.Children.Add(SetSelectionSummary(selected));
        if (copyFiles != null)
        {
            var note = InspectorNote(copyFiles.Length == 0 ? "ファイル指定なし" : "使用ファイル　" + string.Join(" ・ ", copyFiles));
            note.MaxLines = 2;
            note.TextTrimming = TextTrimming.CharacterEllipsis;
            ToolTipService.SetToolTip(note, note.Text);
            header.Children.Add(note);
        }
        var search = new TextBox { PlaceholderText = "セット名・フォルダ名・アバター名で検索", Text = query };
        var purpose = copyFiles == null ? "追加先" : "コピー先";
        AutomationProperties.SetName(search, purpose + "を検索");
        header.Children.Add(search);
        panel.Children.Add(header);
        var rows = new StackPanel { Spacing = 2 };
        var list = new ScrollViewer { Content = rows, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        Grid.SetRow(list, 1);
        panel.Children.Add(list);
        var count = InspectorNote("");
        count.VerticalAlignment = VerticalAlignment.Center;
        AutomationProperties.SetLiveSetting(count, AutomationLiveSetting.Polite);
        var create = new Button { Content = "＋ 新規セット", Visibility = If(copyFiles == null) };
        create.Click += (_, _) => { choice.Create = true; dialog.Hide(); };
        var footer = InspectorLine(count, create);
        Grid.SetRow(footer, 2);
        panel.Children.Add(footer);

        void Filter(string text)
        {
            choice.Query = text;
            rows.Children.Clear();
            list.ChangeView(null, 0, null, true);
            var matches = destinations.Filter(text);
            count.Text = $"{purpose} {matches.Length} 件";
            if (matches.Length == 0)
                rows.Children.Add(InspectorNote($"条件に合う{purpose}がありません。"));
            AppendBatch(rows, matches, target =>
            {
                var row = DestinationRow(target, products, selected.Length);
                row.Click += (_, _) =>
                {
                    if (target.Added) return;
                    choice.Target = target;
                    dialog.Hide();
                };
                return row;
            }, rendered);
            rendered = 0;
        }
        var input = search.WatchFilter(Filter);
        search.PreviewKeyDown += (_, e) =>
        {
            if (input.Composing) return;
            if (e.Key == VirtualKey.Escape && search.Text.Length != 0)
            {
                e.Handled = true;
                search.Text = "";
            }
            else if (e.Key == VirtualKey.Down && rows.Children.OfType<Button>().FirstOrDefault(b => b.IsEnabled) is { } first)
                e.Handled = first.Focus(FocusState.Keyboard);
        };
        rows.PreviewKeyDown += (_, e) =>
        {
            if (e.Key is not (VirtualKey.Up or VirtualKey.Down)) return;
            var enabled = rows.Children.OfType<Button>().Where(b => b.IsEnabled).ToArray();
            int index = Array.FindIndex(enabled, b => b.FocusState != FocusState.Unfocused);
            if (index < 0) return;
            int next = index + (e.Key == VirtualKey.Up ? -1 : 1);
            if (next < 0) e.Handled = search.Focus(FocusState.Keyboard);
            else if (next < enabled.Length) e.Handled = enabled[next].Focus(FocusState.Keyboard);
        };
        Filter(query);
        dialog.Opened += (_, _) =>
        {
            search.Focus(FocusState.Programmatic);
            search.SelectionStart = search.Text.Length;
            if (offset > 0) list.ChangeView(null, offset, null, true);
        };
        dialog.Closing += (_, _) =>
        {
            choice.Offset = list.VerticalOffset;
            choice.Rendered = rows.Children.Count;
        };
        await dialog.ShowAsync();
        return choice;
    }

    private Button DestinationRow(SetDestination target, ILookup<string, Asset> products, int total)
    {
        bool folder = target.Folder != null;
        bool pinned = !folder && target.Set.Pinned;
        var title = InspectorHeading(target.Title);
        title.MaxLines = 1;
        title.TextTrimming = TextTrimming.CharacterEllipsis;
        var subtitle = InspectorNote(target.Subtitle);
        subtitle.MaxLines = 1;
        subtitle.TextTrimming = TextTrimming.CharacterEllipsis;
        var labels = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
        if (pinned) labels.Children.Add(LibraryPages.Line(new FontIcon { Glyph = "\uE718", FontSize = 13 }, title, false));
        else labels.Children.Add(title);
        labels.Children.Add(subtitle);
        FrameworkElement icon = folder ? new FontIcon { Glyph = "\uE8B7", FontSize = 18, Width = 34 }
            : LibraryPages.Cover(target.Set, target.Set.Ids.SelectMany(id => products[id]), 34);
        var line = LibraryPages.Line(icon, labels, false);
        if (folder) line.Margin = new(20, 0, 0, 0);
        var status = target.Added ? "追加済み" : total > 1 ? $"{target.MissingIds.Length} 件を追加" : "";
        var name = $"{target.Title}　{target.Subtitle}" + (pinned ? "　ピン留め" : "") + (status.Length > 0 ? "　" + status : "");
        if (status.Length > 0)
        {
            var action = InspectorNote(status);
            action.VerticalAlignment = VerticalAlignment.Center;
            line = InspectorLine(line, action);
        }
        var row = InspectorRow(line, name);
        row.IsEnabled = !target.Added;
        return row;
    }

    // A notice closes before running its action. Keep the original undo
    // revision reachable after opening the set or changing its pin.
    private void SelectionAddedNotice(string message, AssetSet saved, NoticeCommand? revert = null)
    {
        string id = saved.Id;
        bool pinned = saved.Pinned;
        var undoAddition = revert == null ? null : revert with { Label = "追加を元に戻す" };
        AssetSet? Current() => workspace.State.Sets.FirstOrDefault(s => s.Id == id);
        void Open()
        {
            if (Current() == null) { LiveMessage("セットが見つかりません。", InfoBarSeverity.Warning); return; }
            OpenSet(id);
            if (revert != null) LiveMessage(message, actions: [revert]);
        }
        async void Pin()
        {
            // A queued notice may outlive a change made from another menu.
            if (Current() is not { ReadOnly: false } current || current.Pinned != pinned)
            {
                LiveMessage("セットの状態が変わりました。固定の状態を確認してください。", InfoBarSeverity.Warning,
                    actions: undoAddition == null ? [] : [undoAddition]);
                return;
            }
            var previous = editUndo;
            var updated = await Change(() => client.PinAsync(id));
            if (updated?.Sets.FirstOrDefault(s => s.Id == id) is not { } result)
            {
                if (revert != null) LiveMessage(message, actions: [revert]);
                return;
            }
            // Pinning leaves the host's entry history intact. SyncSetIndicator
            // checks the owner, section and full file selection before reuse.
            if (previous != null)
            {
                editUndo = previous;
                SyncSetIndicator();
            }
            var text = result.Pinned ? $"「{result.Name}」を固定しました。" : $"「{result.Name}」の固定を解除しました。";
            LiveMessage(text, actions: undoAddition == null ? [new("セットを開く", Open)] : [new("セットを開く", Open), undoAddition]);
        }
        var commands = new List<NoticeCommand> { new("セットを開く", Open), new(pinned ? "固定を解除" : "セットを固定", Pin) };
        if (revert != null) commands.Add(revert);
        LiveMessage(message, actions: commands.ToArray());
    }

    private async Task ShowCreatedSet(AssetSet saved, int count)
    {
        var summary = new StackPanel { Spacing = 12 };
        summary.Children.Add(Paragraph($"{count}件を追加しました。"));
        var hint = InspectorNote("");
        AutomationProperties.SetLiveSetting(hint, AutomationLiveSetting.Polite);
        summary.Children.Add(hint);
        var pin = new Button();
        void ShowPin(bool pinned)
        {
            hint.Text = pinned ? "左の「よく使う項目」に固定しました。" : "固定すると左の「よく使う項目」から開けます。";
            pin.Content = pinned ? "固定を解除" : "セットを固定";
        }
        ShowPin(saved.Pinned);
        summary.Children.Add(pin);
        var dialog = Prompt(saved.Name, summary, "一覧に戻る");
        dialog.CloseButtonText = "";
        dialog.SecondaryButtonText = "セットを開く";
        bool saving = false;
        dialog.Closing += (_, args) => { if (saving) args.Cancel = true; };
        pin.Click += async (_, _) =>
        {
            if (saving || busy) return;
            saving = true;
            pin.IsEnabled = dialog.IsPrimaryButtonEnabled = dialog.IsSecondaryButtonEnabled = false;
            try
            {
                var updated = await Change(() => client.PinAsync(saved.Id));
                if (updated?.Sets.FirstOrDefault(s => s.Id == saved.Id) is { } current)
                    ShowPin(current.Pinned);
                else hint.Text = updated == null ? ErrorNotice.Message : "セットが見つかりません。";
            }
            finally
            {
                saving = false;
                dialog.IsPrimaryButtonEnabled = true;
                pin.IsEnabled = dialog.IsSecondaryButtonEnabled = workspace.State.Sets.Any(s => s.Id == saved.Id);
            }
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Secondary) return;
        if (workspace.State.Sets.Any(s => s.Id == saved.Id)) OpenSet(saved.Id);
        else LiveMessage("セットが見つかりません。", InfoBarSeverity.Warning);
    }
}
