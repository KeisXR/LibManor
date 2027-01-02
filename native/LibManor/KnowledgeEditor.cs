using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task EditKnowledge(bool body, string? avatarId = null, string initialQuery = "")
    {
        JsonElement[] bodies = [], avatars = [];
        Dictionary<string, string> groups = [];
        Dictionary<string, string[]> memberNames = [];
        var group = new ComboBox { Header = "共通素体", HorizontalAlignment = HorizontalAlignment.Stretch };
        void ReadCatalog(JsonElement data)
        {
            bodies = data.Rows("baseBodies").OrderBy(b => b.Text("displayName")).ToArray();
            groups = bodies.ToDictionary(b => b.Text("id"), b => b.Text("displayName"));
            avatars = data.Rows("avatars").OrderByDescending(a => a.Flag("owned"))
                .ThenBy(a => a.Text("displayName")).ThenBy(a => a.Text("id")).ToArray();
            IndexMembers();
            group.ItemsSource = bodies.Select(b => b.Text("displayName")).Prepend("指定なし").ToArray();
        }
        void IndexMembers() => memberNames = avatars.Where(a => a.Text("baseBody") != "")
            .GroupBy(a => a.Text("baseBody"))
            .ToDictionary(g => g.Key, g => g.Select(a => a.Text("displayName")).ToArray());
        ReadCatalog(await Request("knowledge"));
        string[] Members(string id) => memberNames.GetValueOrDefault(id) ?? [];
        JsonElement selected = avatarId == null ? default : avatars.FirstOrDefault(a => a.Text("id") == avatarId);
        if (avatarId != null && selected.ValueKind != JsonValueKind.Object)
            throw new InvalidOperationException("アバターが見つかりません。対応表を読み直してください。");

        // Keep the list and detail together. On compact windows the list moves above the form.
        var root = new Grid { ColumnSpacing = 16, RowSpacing = 8 };
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new(258) });
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var left = new StackPanel { Spacing = 6 };
        var toolbar = new StackPanel { Spacing = 6 };
        var fields = new StackPanel { Spacing = 9 };
        var form = new ScrollViewer { Content = fields };
        var list = new StackPanel { Spacing = 4 };
        var results = new ScrollViewer { Content = list, MaxHeight = 270 };
        var query = new TextBox { Text = initialQuery };
        (bool Body, string Query, int Filter)? previousSearch = null;
        int shown = 0;
        var filter = new ComboBox { ItemsSource = new[] { "すべて", "持っているアバター", "自分で追加したアバター", "素体が未設定" },
            SelectedIndex = 0, HorizontalAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(query, "対応表を検索");
        AutomationProperties.SetName(filter, "アバターを絞り込む");
        var dialog = Prompt("対応表を編集", root, "保存");
        dialog.DefaultButton = ContentDialogButton.None;
        const double maxDialogWidth = 860;
        dialog.Resources["ContentDialogMaxWidth"] = maxDialogWidth;
        dialog.CloseButtonText = "閉じる";
        var tabHost = new ContentControl { IsTabStop = false };
        string[] TabLabels() => [$"アバター {avatars.Length}", $"素体 {bodies.Length}"];
        var add = new Button { Content = "＋ 追加" };
        var countLabel = InspectorNote("");
        countLabel.VerticalAlignment = VerticalAlignment.Center;
        toolbar.Children.Add(tabHost);
        toolbar.Children.Add(query);
        toolbar.Children.Add(filter);
        toolbar.Children.Add(LibraryPages.Line(countLabel, add));
        left.Children.Add(toolbar);
        left.Children.Add(results);
        root.Children.Add(left);
        root.Children.Add(form);
        void Layout()
        {
            root.Width = Math.Clamp(ActualWidth - 112, 264, maxDialogWidth - 56);
            bool compact = root.Width < 604;
            var space = Math.Clamp(ActualHeight - 220, 280, 550);
            // Keep the search field, result rows and action buttons in place
            // when filtering to one match or changing membership.
            root.MinHeight = space;
            root.ColumnDefinitions[0].Width = compact ? new GridLength(0) : new GridLength(258);
            Grid.SetColumnSpan(left, compact ? 2 : 1);
            Grid.SetColumnSpan(form, compact ? 2 : 1);
            Grid.SetColumn(form, compact ? 0 : 1);
            Grid.SetRow(form, compact ? 1 : 0);
            // The body tab has no filter. Measure the actual header so its
            // extra space stays available for the list, also at larger text sizes.
            var available = space - toolbar.ActualHeight - left.Spacing;
            results.MaxHeight = compact ? Math.Clamp(available / 3, 64, 110) : Math.Max(64, available);
            form.MaxHeight = compact ? Math.Max(124, available - results.MaxHeight - root.RowSpacing) : space;
        }
        toolbar.SizeChanged += (_, _) => Layout();
        void Resize(object sender, SizeChangedEventArgs args) => Layout();
        root.Loaded += (_, _) =>
        {
            // On Windows the dialog template moves to a Popup. Its background may
            // still be using the app's 548px limit instead of this dialog's resource.
            for (var parent = VisualTreeHelper.GetParent(root); parent != null; parent = VisualTreeHelper.GetParent(parent))
            {
                if (parent is not FrameworkElement { Name: "BackgroundElement" } background) continue;
                background.MaxWidth = maxDialogWidth;
                break;
            }
            Layout();
            SizeChanged += Resize;
        };
        root.Unloaded += (_, _) => SizeChanged -= Resize;
        Layout();
        var name = new TextBox { Header = "表示名", MaxLength = 80 };
        var memo = new TextBox { Header = "メモ", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap,
            MinHeight = 66, MaxHeight = 128, MaxLength = 400 };
        var input = new TextBox { PlaceholderText = "別名を入力（Enter・読点・カンマで追加）" };
        AutomationProperties.SetName(input, "別名を追加");
        var aliases = new List<string>();
        var chips = new CommandStrip { Spacing = 4 };
        var related = new StackPanel { Spacing = 5 };
        var membershipStatus = InspectorNote("");
        var revertMember = new Button { Content = "元に戻す", Visibility = Visibility.Collapsed };
        var feedback = LibraryPages.Line(membershipStatus, revertMember);
        feedback.Visibility = Visibility.Collapsed;
        MembershipEdit? lastMembership = null;
        bool savingMember = false, savingDraft = false, reloadOnClose = false;
        string? savedId = null;
        Func<Task<bool>>? afterClose = null;
        var tabSelection = new Dictionary<bool, string>();
        dialog.Closing += (_, args) => { if (savingMember || savingDraft) args.Cancel = true; };
        var message = InspectorNote("");
        var undo = new Button { Content = "変更を取り消す" };
        var draftBar = LibraryPages.Line(message, undo);
        var plus = new Button { Content = "追加" };
        var aliasLine = LibraryPages.Line(input, plus);
        bool drawing = false, dirty = false;
        Expander? merge = null;
        string? mergeInto = null;
        string GroupId() => group.SelectedIndex > 0 && group.SelectedIndex <= bodies.Length
            ? bodies[group.SelectedIndex - 1].Text("id") : "";
        void SelectGroup(string id) => group.SelectedIndex = Array.FindIndex(bodies, b => b.Text("id") == id) + 1;
        string[] PendingAliases() => KnowledgeAliases.Append(aliases, name.Text, input.Text);
        JsonElement Find(bool isBody, string id) =>
            (isBody ? bodies : avatars).FirstOrDefault(item => item.Text("id") == id);
        bool Locked() => drawing || savingMember || savingDraft || savedId != null || afterClose != null;
        // A second ContentDialog can only be shown after this one has closed.
        void AfterClose(Func<Task<bool>> action)
        {
            if (Locked()) return;
            afterClose = action;
            dialog.Hide();
        }
        Task<bool> CanLeave() => dirty
            ? ConfirmLive("保存していない変更があります", body
                ? "素体名とメモの変更を破棄して移動しますか？ 保存済みの所属変更は残ります。"
                : "変更を破棄して移動しますか？", "破棄して移動")
            : Task.FromResult(true);
        void OpenEntry(bool nextBody, JsonElement next, bool clearSearch = false)
        {
            if (Locked()) return;
            void Apply()
            {
                if (body != nextBody)
                {
                    tabSelection[body] = selected.Text("id");
                    clearSearch = true;
                }
                if (clearSearch) query.Text = "";
                body = nextBody;
                selected = next;
                Draw();
                if (next.ValueKind == JsonValueKind.Undefined)
                    DispatcherQueue.TryEnqueue(() => name.Focus(FocusState.Programmatic));
            }
            if (!dirty) Apply();
            else AfterClose(async () => { if (await CanLeave()) Apply(); return false; });
        }
        void ShowAvatar(string id) => AfterClose(async () =>
        {
            if (!await CanLeave()) return false;
            if (reloadOnClose) await ReloadLive();
            if (workspace.State.Avatars.FirstOrDefault(a => a.Id == id) is not { } avatar)
            {
                message.Text = "アバターの詳細が見つかりません。";
                return false;
            }
            OpenAvatar(avatar);
            return true;
        });
        void Check()
        {
            if (drawing || savedId != null) return;
            var entries = PendingAliases();
            dirty = name.Text != selected.Text("displayName") || memo.Text != selected.Text(body ? "note" : "notes") ||
                !body && (GroupId() != selected.Text("baseBody") || !entries.SequenceEqual(SavedAvatarModel.Strings(selected, "aliases")));
            var reason = !body && entries.Length > 32 ? "別名は32件までです。" :
                !body && entries.Any(a => a.Length > 80) ? "別名は1件80文字以内です。" :
                dirty && name.Text.Trim() == "" ? "表示名を入力してください。" : "";
            dialog.IsPrimaryButtonEnabled = dirty && reason == "";
            dialog.PrimaryButtonText = selected.Text("id") == "" ? "追加" : "保存";
            dialog.SecondaryButtonText = selected.Text("id") != "" && (body || !selected.Flag("isBuiltin")) ? "削除" : "";
            if (merge != null) merge.IsEnabled = !dirty;
            undo.Visibility = If(dirty);
            message.Text = reason.Length > 0 ? reason : dirty ? "未保存の変更があります" : body ? "素体名・メモは保存で確定" : "保存で確定";
        }
        void AliasChips()
        {
            chips.Children.Clear();
            foreach (var alias in aliases)
            {
                var remove = LiveButton(alias + "  ×", () => { aliases.Remove(alias); AliasChips(); Check(); });
                AutomationProperties.SetName(remove, alias + " を外す");
                chips.Children.Add(remove);
            }
        }
        void AddAliases()
        {
            var pending = PendingAliases();
            aliases.Clear();
            aliases.AddRange(pending);
            input.Text = "";
            AliasChips();
            Check();
        }
        void ShowMembershipUndo()
        {
            // Tab and draft changes don't undo an immediate save. Only offer
            // the reverse edit while its endpoints still match the latest read.
            if (lastMembership is { } edit &&
                Find(false, edit.AvatarId) is { ValueKind: JsonValueKind.Object } member &&
                member.Text("baseBody") == edit.To &&
                (edit.From == "" || groups.ContainsKey(edit.From)) &&
                (edit.To == "" || groups.ContainsKey(edit.To)))
            {
                var name = member.Text("displayName");
                lastMembership = edit with { Name = name };
                membershipStatus.Text = edit.To == "" ? $"「{name}」を「{groups[edit.From]}」から外しました。" :
                    edit.From == "" ? $"「{name}」を「{groups[edit.To]}」に入れました。" :
                    $"「{name}」を「{groups[edit.From]}」から「{groups[edit.To]}」へ移しました。";
                AutomationProperties.SetName(revertMember, $"「{name}」の所属を元に戻す");
                feedback.Visibility = revertMember.Visibility = Visibility.Visible;
                return;
            }
            lastMembership = null;
            feedback.Visibility = revertMember.Visibility = Visibility.Collapsed;
        }
        async Task SaveMembership(MembershipEdit edit, bool reverting = false)
        {
            if (Locked()) return;
            var selectedGroup = GroupId();
            bool editingMember = !body && selected.Text("id") == edit.AvatarId;
            // Keep an explicit draft selection. Follow the saved change only
            // when the group field still reflected the old membership.
            if (editingMember && selectedGroup == edit.From) selectedGroup = edit.To;
            savingMember = true;
            dialog.IsEnabled = false;
            feedback.Visibility = Visibility.Visible;
            revertMember.Visibility = Visibility.Collapsed;
            membershipStatus.Text = "所属を保存し、紐づけを再計算しています…";
            try
            {
                var latest = await Host.Send(new JsonObject
                {
                    ["op"] = "bodySave",
                    ["membership"] = new JsonObject { ["avatarId"] = edit.AvatarId, ["from"] = edit.From,
                        ["to"] = edit.To, ["confirmed"] = edit.From != "" && edit.To != "" }
                });
                reloadOnClose = true;
                drawing = true;
                ReadCatalog(latest);
                if (editingMember) selected = Find(false, edit.AvatarId);
                if (!body) SelectGroup(selectedGroup);
                drawing = false;
                lastMembership = reverting ? null : edit;
                if (reverting) membershipStatus.Text = $"「{edit.Name}」の所属を元に戻しました。";
                else ShowMembershipUndo();
                // Refresh just the membership and counts. Do not overwrite the
                // name or evidence currently being typed, even during undo.
                Related();
                Results();
                Check();
            }
            catch (Exception error)
            {
                membershipStatus.Text = error is InvalidOperationException ? error.Message : "所属の保存を確認できませんでした。対応表を読み直してください。";
            }
            finally
            {
                drawing = false;
                savingMember = false;
                dialog.IsEnabled = true;
                feedback.StartBringIntoView();
            }
        }
        revertMember.Click += async (_, _) =>
        {
            if (lastMembership is { } edit)
                await SaveMembership(edit with { From = edit.To, To = edit.From }, true);
        };
        void Related()
        {
            related.Children.Clear();
            var id = body ? selected.Text("id") : GroupId();
            if (id == "")
            {
                if (body) related.Children.Add(InspectorNote("素体を保存すると、続けてアバターを入れられます。"));
                return;
            }
            Button Link(JsonElement row) => LiveButton(workspace.State.AvatarLabel(row.Text("id")),
                () => OpenEntry(false, row, clearSearch: true));
            if (body)
            {
                DrawBodyMembers(related, id, avatars, groups, feedback, Link, edit => _ = SaveMembership(edit));
                return;
            }
            var rows = avatars.Where(a => a.Text("baseBody") == id && a.Text("id") != selected.Text("id")).ToArray();
            related.Children.Add(Label($"同じ素体　{rows.Length} 体", 13));
            var links = new CommandStrip { Spacing = 4 };
            foreach (var row in rows) links.Children.Add(Link(row));
            if (Find(true, id) is { ValueKind: JsonValueKind.Object } record)
                links.Children.Add(FileLink("素体を開く", () => OpenEntry(true, record)));
            related.Children.Add(links);
        }
        void Results()
        {
            // Selecting a row and saving membership both redraw the list.
            // Collapse expanded batches only when the search actually changes.
            var search = (body, query.Text, filter.SelectedIndex);
            if (previousSearch != search)
            {
                previousSearch = search;
                shown = 0;
                results.ChangeView(null, 0, null, true);
            }
            list.Children.Clear();
            var rows = (body ? bodies : avatars).Where(row =>
            {
                if (body) return SavedAvatarModel.Match(query.Text, row.Text("displayName"), row.Text("id"),
                    row.Text("note"), string.Join(" ", Members(row.Text("id"))));
                if (!(filter.SelectedIndex switch
                    {
                        1 => row.Flag("owned"), 2 => !row.Flag("isBuiltin"),
                        3 => row.Text("baseBody") == "", _ => true
                    })) return false;
                return SavedAvatarModel.Match(query.Text, row.Text("displayName"), row.Text("id"),
                    groups.GetValueOrDefault(row.Text("baseBody"), ""), string.Join(" ", SavedAvatarModel.Strings(row, "aliases")));
            }).ToArray();
            var total = body ? bodies.Length : avatars.Length;
            countLabel.Text = $"{total} 件中 {rows.Length} 件を表示";
            if (rows.Length == 0) list.Children.Add(InspectorNote("一致する項目がありません。"));
            var section = new StackPanel { Spacing = 4 };
            list.Children.Add(section);
            AppendBatch(section, rows, row =>
            {
                string id = row.Text("id");
                var title = body ? row.Text("displayName") : workspace.State.AvatarLabel(id);
                string detail, hint;
                if (body)
                {
                    var members = Members(id);
                    detail = members.Length == 0 ? "0 体　まだ入っていません" :
                        $"{members.Length} 体　{string.Join("、", members.Take(4))}";
                    hint = detail;
                }
                else
                {
                    var names = SavedAvatarModel.Strings(row, "aliases");
                    string Summary(IEnumerable<string> visible) => string.Join(" ・ ", new[] {
                        row.Flag("owned") ? "所持" : "", !row.Flag("isBuiltin") ? "追加" : "",
                        groups.GetValueOrDefault(row.Text("baseBody"), "素体なし"), string.Join("、", visible)
                    }.Where(t => t.Length > 0));
                    detail = Summary(names.Take(3));
                    hint = names.Length > 3 ? Summary(names) : detail;
                }
                bool isBody = body;
                void Edit() => OpenEntry(isBody, row);
                var button = LiveButton(title, Edit);
                AttachKnowledgeMenu(button, row, isBody, Edit, () => ShowAvatar(id),
                    () => _ = SaveMembership(new(id, row.Text("displayName"), row.Text("baseBody"), "")),
                    () => AfterClose(() => RemoveEntry(row)));
                var labels = new StackPanel { Spacing = 2 };
                labels.Children.Add(Label(title));
                labels.Children.Add(Label(detail, 12));
                button.HorizontalAlignment = HorizontalAlignment.Stretch;
                button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                button.Content = labels;
                AutomationProperties.SetName(button, title);
                AutomationProperties.SetHelpText(button, hint);
                ToolTipService.SetToolTip(button, title + "\n" + id + "\n" + hint);
                Highlight(button, id == selected.Text("id"));
                return button;
            }, initialCount: shown, onCount: count => shown = count);
        }
        void Draw()
        {
            drawing = true;
            ShowMembershipUndo();
            if (tabHost.Content is SelectorBar { IsLoaded: true } tabs)
            {
                var labels = TabLabels();
                for (int i = 0; i < labels.Length; ++i) tabs.Items[i].Text = labels[i];
                tabs.SelectedItem = tabs.Items[body ? 1 : 0];
            }
            AutomationProperties.SetName(query, body ? "素体を検索" : "アバターを検索");
            AutomationProperties.SetName(add, body ? "素体を追加" : "アバターを追加");
            query.PlaceholderText = body ? "素体名・アバター名・メモで検索" : "名前・別名・素体名で検索";
            filter.Visibility = If(!body);
            related.Children.Clear();
            fields.Children.Clear();
            if (!body || selected.Text("id") == "") fields.Children.Add(feedback);
            fields.Children.Add(draftBar);
            name.Text = selected.Text("displayName");
            name.Header = body ? "素体名" : "表示名";
            memo.Text = selected.Text(body ? "note" : "notes");
            memo.Header = body ? "根拠のメモ" : "メモ";
            memo.PlaceholderText = body ? "例：作者が共通素体と案内している" : "";
            fields.Children.Add(name);
            if (selected.Text("id") is { Length: > 0 } id) fields.Children.Add(InspectorNote("ID　" + id));
            if (!body)
            {
                if (selected.Flag("isBuiltin")) fields.Children.Add(InspectorNote("初期データのアバターは削除できません。"));
                aliases.Clear();
                aliases.AddRange(SavedAvatarModel.Strings(selected, "aliases"));
                input.Text = "";
                AliasChips();
                fields.Children.Add(Label("別名", 14));
                fields.Children.Add(chips);
                fields.Children.Add(aliasLine);
                SelectGroup(selected.Text("baseBody"));
                fields.Children.Add(group);
            }
            fields.Children.Add(InspectorNote(body ? "同じ素体のアバター間で衣装の対応を共有します。髪は対象外です。" :
                "共通素体は作者が明記した関係だけを登録してください。"));
            fields.Children.Add(memo);
            Related();
            fields.Children.Add(related);
            merge = null;
            if (!body && !selected.Flag("isBuiltin") && selected.Text("id") is { Length: > 0 } source)
            {
                merge = MergeAvatarSection(source, "ほかのアバターへ統合", target =>
                {
                    if (dirty) return;
                    mergeInto = target;
                    dialog.Hide();
                });
                fields.Children.Add(merge);
            }
            drawing = false;
            Results();
            Check();
            form.ChangeView(null, 0, null, true);
        }
        async Task<bool> RemoveEntry(JsonElement row)
        {
            string id = row.Text("id");
            if (id == "" || !body && row.Flag("isBuiltin")) return false;
            bool current = selected.Text("id") == id;
            if (body)
            {
                if (!await ConfirmLive("共通素体を削除しますか？",
                    $"「{row.Text("displayName")}」を削除し、所属する {Members(id).Length} 体の共通素体の指定を外します。" +
                    "この素体を通した衣装の対応は表示されなくなります。", "削除")) return false;
                await Request("bodyDelete", id);
                reloadOnClose = true;
            }
            else if (!await ChangeAvatar(id, null)) return false;

            // A context menu can target a different row. Keep the draft on
            // screen and remove just the committed record from this snapshot.
            if (body)
            {
                ReadCatalog(await Request("knowledge"));
            }
            else
            {
                avatars = avatars.Where(a => a.Text("id") != id).ToArray();
                IndexMembers();
            }
            if (current) { selected = default; Draw(); }
            else
            {
                ShowMembershipUndo();
                Related();
                Results();
                Check();
            }
            message.Text = $"「{row.Text("displayName")}」を削除しました。" + (dirty ? " 編集中の変更は未保存です。" : "");
            return false;
        }

        var aliasInput = input.WatchFilter();
        var nameInput = name.WatchFilter();
        var memoInput = memo.WatchFilter();
        var searchInput = query.WatchFilter();
        bool Composing() => aliasInput.Composing || nameInput.Composing || memoInput.Composing || searchInput.Composing;
        async Task SaveDraft()
        {
            if (savingDraft || savingMember || drawing || afterClose != null ||
                !dialog.IsPrimaryButtonEnabled || Composing()) return;
            savingDraft = true;
            dialog.IsEnabled = false;
            bool adding = selected.Text("id") == "";
            try
            {
                if (savedId == null)
                {
                    var payload = new JsonObject { ["displayName"] = name.Text.Trim(), [body ? "note" : "notes"] = memo.Text };
                    if (!adding) payload["id"] = selected.Text("id");
                    if (!body)
                    {
                        payload["aliases"] = ProjectTransfer.Values(PendingAliases());
                        if (GroupId() != "") payload["baseBody"] = GroupId();
                    }
                    var saved = await Host.Send(new JsonObject { ["op"] = body ? "bodySave" : "avatarSave",
                        [body ? "body" : "avatar"] = payload });
                    // A later read failure must never reissue a create.
                    savedId = saved.GetString() ?? "";
                    reloadOnClose = true;
                    dirty = false;
                }
                var latest = await Request("knowledge");
                if (!body)
                {
                    await ReloadLive();
                    reloadOnClose = false;
                }
                drawing = true;
                ReadCatalog(latest);
                selected = Find(body, savedId);
                savedId = null;
                if (adding) query.Text = "";
                Draw();
                message.Text = selected.ValueKind != JsonValueKind.Object ? "保存した項目が見つかりません。対応表を確認してください。" :
                    body ? adding ? "素体を追加しました。続けてアバターを入れられます。" : "素体名とメモを保存しました。" :
                    adding ? "アバターを追加し、紐づけを再計算しました。" : "対応表を保存し、紐づけを再計算しました。";
            }
            catch (Exception error)
            {
                if (savedId != null)
                {
                    dialog.SecondaryButtonText = "";
                    dialog.PrimaryButtonText = "再読み込み";
                    message.Text = "保存しましたが、対応表を更新できませんでした。再読み込みしてください。";
                }
                else message.Text = error is InvalidOperationException ? error.Message : "保存を確認できませんでした。対応表を確認してください。";
            }
            finally
            {
                drawing = false;
                savingDraft = false;
                form.IsEnabled = results.IsEnabled = tabHost.IsEnabled = add.IsEnabled =
                    query.IsEnabled = filter.IsEnabled = savedId == null;
                dialog.IsEnabled = true;
                message.StartBringIntoView();
            }
        }
        dialog.PrimaryButtonClick += async (_, e) =>
        {
            e.Cancel = true;
            await SaveDraft();
        };
        dialog.PreviewKeyDown += async (_, e) =>
        {
            if (e.Key != VirtualKey.S || !MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            e.Handled = true;
            if (!e.KeyStatus.WasKeyDown) await SaveDraft();
        };
        void SwitchTab(int index)
        {
            bool next = index == 1;
            if (next == body || Locked()) return;
            OpenEntry(next, Find(next, tabSelection.GetValueOrDefault(next, "")));
        }
        add.Click += (_, _) => OpenEntry(body, default);
        undo.Click += (_, _) => Draw();
        plus.Click += (_, _) => { if (!aliasInput.Composing) AddAliases(); };
        nameInput.Changed += _ => Check();
        memoInput.Changed += _ => Check();
        aliasInput.Changed += text =>
        {
            if (drawing) return;
            if (text.IndexOfAny([',', '、', '，', '\r', '\n']) >= 0) AddAliases();
            else Check();
        };
        input.LostFocus += (_, _) =>
        {
            if (!Locked() && !aliasInput.Composing && !body && input.Text.Trim().Length > 0) AddAliases();
        };
        input.PreviewKeyDown += (_, e) =>
        {
            if (aliasInput.Composing || Locked()) return;
            if (e.Key == VirtualKey.Enter) AddAliases();
            else if (e.Key == VirtualKey.Back && input.Text.Length == 0 && aliases.Count > 0)
            {
                if (!e.KeyStatus.WasKeyDown)
                {
                    aliases.RemoveAt(aliases.Count - 1);
                    AliasChips();
                    Check();
                }
            }
            else return;
            e.Handled = true;
        };
        group.SelectionChanged += (_, _) => { if (!drawing && !body) { Related(); Check(); } };
        searchInput.Changed += _ => { if (!drawing) Results(); };
        filter.SelectionChanged += (_, _) => { if (!drawing) Results(); };
        Draw();
        while (true)
        {
            // SelectorBar retains a separate focus/selection state in its
            // list when the dialog's popup closes. Start each popup from
            // the confirmed editor mode, including after a cancelled switch.
            tabHost.Content = LibraryPages.Choices("対応表の種類", TabLabels(), body ? 1 : 0, SwitchTab);
            var answer = await dialog.ShowAsync();
            if (afterClose is { } action)
            {
                afterClose = null;
                if (await action()) return;
                continue;
            }
            if (mergeInto is { } target)
            {
                mergeInto = null;
                if (await ChangeAvatar(selected.Text("id"), target)) return;
                continue;
            }
            if (answer == ContentDialogResult.Secondary)
            {
                await RemoveEntry(selected);
                continue;
            }
            if (dirty && !await ConfirmLive("編集を閉じますか？", body ?
                "未保存の素体名とメモを破棄します。保存済みの所属変更は残ります。" : "未保存の変更を破棄して閉じます。", "破棄する")) continue;
            if (reloadOnClose) await ReloadLive();
            return;
        }
    }
}
