using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private void PickSavedProject() => PickSavedProject(null);

    private void PickSavedProject(UnityProject? initial) => LiveWork("保存済みアバターから", async () =>
    {
        var project = initial;
        string search = "";
        var view = new SavedView();
        while (true)
        {
            if (project == null)
            {
                var projects = LibraryClient.ReadProjects(await Request("projects"))
                    .Where(p => p.State == "ok" && p.Kind != "world").ToArray();
                var query = new TextBox { PlaceholderText = "プロジェクト名・アバター名で検索", Text = search };
                AutomationProperties.SetName(query, "プロジェクトを検索");
                var list = new StackPanel { Spacing = 5 };
                var root = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(ActualWidth - 120, 300, 440) };
                root.Children.Add(Paragraph("保存済みのシーンや Prefab から選びます。Unity の起動やエディタ拡張の追加は不要です。"));
                root.Children.Add(query);
                root.Children.Add(new ScrollViewer { MaxHeight = 300, Content = list });
                var dialog = new ContentDialog
                {
                    Title = "プロジェクトを選ぶ", Content = root, XamlRoot = XamlRoot,
                    CloseButtonText = "キャンセル", SecondaryButtonText = "プロジェクト一覧へ"
                };
                var names = workspace.State.Avatars.ToDictionary(a => a.Id, a => a.Name);
                void Draw()
                {
                    list.Children.Clear();
                    search = query.Text;
                    var matches = projects.Where(p => SavedAvatarModel.Match(search, p.Name,
                        string.Join(" ", p.AvatarIds.Select(id => names.GetValueOrDefault(id))))).ToArray();
                    if (matches.Length == 0) list.Children.Add(Paragraph(projects.Length == 0 ?
                        "プロジェクト一覧から、アバターを保存したプロジェクトを追加してください。" : "条件に合うプロジェクトがありません。"));
                    AppendBatch(list, matches, item =>
                    {
                        var target = string.Join("・", item.AvatarIds.Select(id => names.GetValueOrDefault(id, id)));
                        return SavedRow(item.Name, string.Join(" ・ ", new[] { target, item.Version }.Where(v => v != "")),
                            item.Thumbnail ?? "", () => { project = item; dialog.Hide(); });
                    });
                }
                query.TextChanged += (_, _) => Draw();
                Draw();
                FileProgress.Visibility = Visibility.Collapsed;
                var result = await dialog.ShowAsync();
                if (result == ContentDialogResult.Secondary) Navigate(new(Screen.Projects));
                if (project == null) return;
                view.Query = "";
            }

            FileProgress.Visibility = Visibility.Visible;
            var catalog = await Request("savedAvatars", project.Id);
            JsonElement picked = default;
            var picker = new ContentDialog
            {
                Title = "保存済みのアバターを選ぶ", XamlRoot = XamlRoot, CloseButtonText = "キャンセル",
                SecondaryButtonText = "プロジェクトを変更"
            };
            var body = new StackPanel { Spacing = 8, MinWidth = Math.Clamp(ActualWidth - 120, 300, 440) };
            body.Children.Add(Label(project.Name, 16));
            body.Children.Add(Label("アバターを選ぶと、使われている商品の候補を確認できます。", 13));
            var saved = SavedList(catalog, view, item =>
            {
                picked = item;
                picker.Hide();
            });
            body.Children.Add(new ScrollViewer { MaxHeight = 320, Content = saved });
            picker.Content = body;
            FileProgress.Visibility = Visibility.Collapsed;
            var action = await picker.ShowAsync();
            if (action == ContentDialogResult.Secondary) { project = null; continue; }
            if (picked.ValueKind == JsonValueKind.Object) await ReviewSavedAvatar(project, picked);
            return;
        }
    }, compact: true);

    private async Task ReviewSavedAvatar(UnityProject project, JsonElement avatar, bool fromEditor = false)
    {
        while (true)
        {
            FileProgress.Visibility = Visibility.Visible;
            var data = fromEditor ? avatar : await Host.Send(SavedRequest("savedAvatarPrepare", project, avatar));
            var id = data.Text("id");
            bool created = false;
            try
            {
                var draft = new SavedAvatarModel(data);
                var avatars = workspace.State.Avatars;
                var products = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(a => a.Id);
                var root = new StackPanel { Spacing = 8, MinWidth = Math.Clamp(ActualWidth - 120, 300, 464) };
                var dialog = Prompt(fromEditor ? "Unity からマイセットを作る" : "保存済みアバターからマイセットを作る", root, "作成");
                var caption = Label(project.Name + "　" + (fromEditor ? "Unity で編集中" : data.Text("savedSource")), 13);
                ToolTipService.SetToolTip(caption, caption.Text);
                root.Children.Add(caption);
                var name = new TextBox { Header = "セット名", Text = draft.Name, MaxLength = 120 };
                var initial = avatars.FirstOrDefault(a => a.Id == draft.Target);
                string? targetId = initial?.Id;
                bool hasTarget = initial != null;
                var target = new StackPanel { Spacing = 5 };
                target.Children.Add(Label("対象アバター", 14));
                var button = new Button
                {
                    Content = initial?.Name ?? "対象を選んでください",
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left
                };
                AutomationProperties.SetName(button, "対象アバターを選択");
                target.Children.Add(button);
                var fields = new Grid { ColumnSpacing = 10 };
                fields.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
                fields.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
                Grid.SetColumn(target, 1);
                fields.Children.Add(name);
                fields.Children.Add(target);
                root.Children.Add(fields);
                var query = new TextBox { PlaceholderText = "商品名・ファイル名で検索", Visibility = If(draft.Products.Length > 12) };
                AutomationProperties.SetName(query, "候補を検索");
                root.Children.Add(query);
                var rows = new StackPanel { Spacing = 8 };
                var scroll = new ScrollViewer { Content = rows, MaxHeight = Math.Clamp(ActualHeight - 386, 150, 310) };
                root.Children.Add(scroll);
                var status = Label("", 13);
                root.Children.Add(status);
                if (fromEditor) dialog.CloseButtonText = "後で確認";
                dialog.SecondaryButtonText = fromEditor ? "破棄" : "調べ直す";
                var visible = new HashSet<string>();
                void Update()
                {
                    var hidden = draft.Chosen.Count(p => !visible.Contains(p));
                    var required = name.Text.Trim() == "" ? "セット名を入力してください" :
                        !hasTarget ? "対象または汎用を選んでください" :
                        draft.Chosen.Count == 0 ? "商品を1点以上選んでください" : "";
                    status.Text = required != "" ? required :
                        $"商品 {draft.Chosen.Count} 点 ・ 使用ツール {draft.Recorded.Count} 件" +
                        (hidden > 0 ? $"（検索結果のほかに {hidden} 点）" : "");
                    dialog.IsPrimaryButtonEnabled = required == "";
                    dialog.PrimaryButtonText = $"{draft.Chosen.Count} 商品で作成";
                }
                CheckBox Option(string label, object content, string key, HashSet<string> chosen)
                {
                    var check = new CheckBox
                    {
                        Content = content, IsChecked = chosen.Contains(key),
                        HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                        Padding = new(8, 4, 12, 4)
                    };
                    AutomationProperties.SetName(check, label);
                    check.Click += (_, _) =>
                    {
                        if (check.IsChecked == true) chosen.Add(key);
                        else chosen.Remove(key);
                        Update();
                    };
                    return check;
                }
                UIElement Candidate(SavedAvatarModel.Product item)
                {
                    var label = (item.Body ? "本体の商品も含める　" : "") + item.Title;
                    var info = new StackPanel { Spacing = 3 };
                    info.Children.Add(new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap });
                    info.Children.Add(new TextBlock { Text = item.Description, TextWrapping = TextWrapping.Wrap, FontSize = 12, Opacity = .8 });
                    var image = SavedPicture(item.Title, products.GetValueOrDefault(item.Id)?.Thumbnail ?? "", 36);
                    var content = new StackPanel { Spacing = 3 };
                    content.Children.Add(Option(label, LibraryPages.Line(image, info, false), item.Id, draft.Chosen));
                    if (item.Evidence.Length > 0)
                        content.Children.Add(SavedDetails("見つけた場所", Paragraph(string.Join("\n", item.Evidence), 13)));
                    return content;
                }
                void Draw()
                {
                    rows.Children.Clear();
                    var matches = draft.Products.Where(p => p.Body || p.Matches(query.Text)).ToArray();
                    visible = matches.Select(p => p.Id).ToHashSet();
                    AppendBatch(rows, matches.Where(p => p.Body).ToArray(), Candidate);
                    foreach (var warning in draft.Warnings) rows.Children.Add(Paragraph(warning, 13));
                    if (matches.Length == 0) rows.Children.Add(Paragraph(draft.Products.Length != 0 ? "該当する商品がありません。" :
                        fromEditor ? "所持商品を特定できませんでした。保存した配布ファイルを照合してから、Unity でもう一度送信してください。" :
                        "所持商品を特定できませんでした。保存した配布ファイルを照合するには「調べ直す」を押してください。"));
                    var recommended = matches.Where(p => !p.Body && (p.Recommended || query.Text.Trim() != "")).ToArray();
                    if (recommended.Length > 0)
                    {
                        rows.Children.Add(Label((query.Text.Trim() == "" ? "確認できた商品" : "検索結果") + $"　{recommended.Length} 点", 15));
                        var section = new StackPanel { Spacing = 6 };
                        rows.Children.Add(section);
                        AppendBatch(section, recommended, Candidate);
                    }
                    var other = matches.Where(p => !p.Body && !p.Recommended && query.Text.Trim() == "").ToArray();
                    if (other.Length > 0)
                    {
                        var section = new StackPanel { Spacing = 5 };
                        AppendBatch(section, other, Candidate);
                        rows.Children.Add(SavedDetails($"ほかの候補　{other.Length} 点", section, recommended.Length == 0));
                    }
                    if (draft.Tools.Length > 0)
                    {
                        var tools = new StackPanel { Spacing = 5 };
                        tools.Children.Add(Paragraph("商品とは別に記録し、Unity への一括 Import には含めません。", 13));
                        foreach (var tool in draft.Tools)
                        {
                            var text = new TextBlock { Text = tool.Name + "\n" + tool.Description, TextWrapping = TextWrapping.Wrap };
                            tools.Children.Add(Option(tool.Name + " を記録", text, tool.Kind, draft.Recorded));
                        }
                        rows.Children.Add(SavedDetails($"使用ツール　{draft.Tools.Length} 件", tools));
                    }
                    rows.Children.Add(MissingProducts(draft));
                    scroll.ChangeView(null, 0, null, true);
                    Update();
                }
                query.TextChanged += (_, _) => Draw();
                button.Flyout = AvatarTargetPicker(avatars, (id, title) =>
                {
                    targetId = id;
                    button.Content = title;
                    AutomationProperties.SetName(button, "対象アバターを選択　" + title);
                    hasTarget = true;
                    Update();
                });
                name.TextChanged += (_, _) => Update();
                Draw();
                FileProgress.Visibility = Visibility.Collapsed;
                var action = await dialog.ShowAsync();
                if (action == ContentDialogResult.None)
                {
                    if (fromEditor) LiveMessage("受信から 15 分以内に「マイセット → Unity から作成」で候補を確認できます。");
                    return;
                }
                FileProgress.Visibility = Visibility.Visible;
                if (action == ContentDialogResult.Primary)
                {
                    var result = await Host.Send(draft.Create(name.Text, targetId, fromEditor));
                    created = true;
                    await ReloadLive();
                    OpenSet(result.Text("id"));
                    LiveMessage($"「{name.Text.Trim()}」を作成しました。商品 {draft.Chosen.Count} 点 ・ 使用ツール {draft.Recorded.Count} 件");
                    return;
                }
                if (fromEditor)
                {
                    await Request("editorDismiss", id);
                    LiveMessage("Unity からの作成候補を破棄しました。");
                    return;
                }
            }
            finally
            {
                if (!fromEditor && !created)
                {
                    try { await Request("savedAvatarDismiss", id); }
                    catch (InvalidOperationException) { /* Expired or already closed. Never retry creation. */ }
                }
            }
            await Host.Send(new JsonObject { ["op"] = "projectScan", ["id"] = project.Id, ["force"] = true });
        }
    }

    private Flyout AvatarTargetPicker(Avatar[] avatars, Action<string?, string> select, bool allowGeneric = true)
    {
        var root = new StackPanel { Width = 260, Spacing = 5 };
        var flyout = new Flyout { Content = root };
        var search = new TextBox { PlaceholderText = "名前・別名で検索" };
        AutomationProperties.SetName(search, allowGeneric ? "対象アバターを検索" : "統合先を検索");
        var list = new StackPanel { Spacing = 3 };
        var scroll = new ScrollViewer { Content = list, MaxHeight = 245 };
        Button Choice(string? id, string title)
        {
            var choice = LiveButton(title, () => { select(id, title); flyout.Hide(); });
            choice.HorizontalAlignment = HorizontalAlignment.Stretch;
            choice.HorizontalContentAlignment = HorizontalAlignment.Left;
            return choice;
        }
        root.Children.Add(search);
        if (allowGeneric) root.Children.Add(Choice(null, "汎用"));
        root.Children.Add(scroll);
        void Draw()
        {
            list.Children.Clear();
            var matches = avatars.Where(a => SavedAvatarModel.Match(search.Text, a.Name, a.Id, a.Body, string.Join(" ", a.Aliases))).ToArray();
            if (matches.Length == 0) list.Children.Add(Paragraph("該当するアバターがありません。"));
            AppendBatch(list, matches, a => Choice(a.Id, a.Name));
            scroll.ChangeView(null, 0, null, true);
        }
        search.TextChanged += (_, _) => Draw();
        flyout.Opened += (_, _) =>
        {
            if (search.Text.Length == 0) Draw();
            else search.Text = "";
            search.Focus(FocusState.Programmatic);
        };
        return flyout;
    }
}
