using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record SavedView
    {
        internal string Query = "", Key = "", ProductQuery = "";
        internal int Group;
    }

    private readonly ConditionalWeakTable<LibraryClient, Dictionary<string, SavedView>> savedViews = new();

    private static JsonObject SavedRequest(string op, UnityProject project, JsonElement avatar) =>
        new() { ["op"] = op, ["id"] = project.Id, ["key"] = avatar.Text("key") };

    private static UIElement SavedPicture(string title, string path, int size) =>
        AssetRow.Artwork(new Asset { Title = title, Thumbnail = path == "" ? null : path }, size);

    private Button SavedRow(string title, string meta, string image, Action action, string? label = null)
    {
        var button = LiveButton("", action);
        button.HorizontalAlignment = button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Padding = new(10, 8, 12, 8);
        var info = SetItemInfo(SavedPicture(title, image, image.Length > 0 ? 56 : 36), title, meta);
        button.Content = LibraryPages.Line(info, new FontIcon { Glyph = "\uE76C", FontSize = 13 });
        AutomationProperties.SetName(button, label ?? title);
        ToolTipService.SetToolTip(button, title + "\n" + meta);
        return button;
    }

    private StackPanel SavedList(JsonElement catalog, SavedView view, Action<JsonElement> select)
    {
        var rows = catalog.Rows("avatars");
        var root = new StackPanel { Spacing = 10 };
        var query = new TextBox { PlaceholderText = "アバター名・シーン名・ファイル名で検索", Text = view.Query };
        AutomationProperties.SetName(query, "保存済みアバターを検索");
        var output = new StackPanel { Spacing = 6 };
        foreach (var warning in SavedAvatarModel.Strings(catalog, "warnings")) root.Children.Add(Paragraph(warning, 13));
        if (rows.Length == 0)
        {
            root.Children.Add(Paragraph("保存済みのアバターが見つかりませんでした。Unity でシーンか Prefab を保存し、一覧を読み直してください。"));
            return root;
        }
        root.Children.Add(query);
        root.Children.Add(output);
        query.TextChanged += (_, _) => { view.Query = query.Text; Draw(); };
        Draw();
        return root;

        void Draw()
        {
            output.Children.Clear();
            var visible = rows.Where(a => SavedAvatarModel.Match(view.Query, a.Text("name"), a.Text("source"))).ToArray();
            if (visible.Length == 0) output.Children.Add(Paragraph("条件に合うアバターがありません。"));
            foreach (var (kind, label) in new[] { ("scene", "シーン"), ("prefab", "Prefab") })
            {
                var group = visible.Where(a => a.Text("kind") == kind).ToArray();
                if (group.Length == 0) continue;
                output.Children.Add(Label($"{label}　{group.Length} 体", 16));
                var list = new StackPanel { Spacing = 5 };
                output.Children.Add(list);
                AppendBatch(list, group, a =>
                {
                    var name = a.Text("name");
                    var file = a.Text("source");
                    return SavedRow(name, (a.Flag("portraitOnline") ? "Unity で表示中 ・ " : "") +
                        (a.Flag("active") ? "" : "非表示 ・ ") + file,
                        a.Text("portraitPath"), () => select(a), $"{name}　{label}　{file}");
                });
            }
        }
    }

    private FrameworkElement SavedAvatarPage(UnityProject project)
    {
        var source = client;
        var state = savedViews.GetOrCreateValue(source);
        if (!state.TryGetValue(project.Id, out var view)) state[project.Id] = view = new SavedView();
        var page = new StackPanel { Spacing = 12 };
        JsonElement catalog = default;
        int generation = 0;
        bool Current(int job) => job == generation && page.IsLoaded && source == client;
        void Loading(string message)
        {
            page.Children.Clear();
            page.Children.Add(LiveLine(new ProgressRing { IsActive = true, Width = 18, Height = 18 }, Label(message)));
        }
        void Failure(Exception error)
        {
            page.Children.Clear();
            page.Children.Add(Paragraph(error is InvalidOperationException ? error.Message :
                "保存済みのアバターを確認できませんでした。プロジェクトを読み直してください。"));
            page.Children.Add(LiveButton("一覧を読み直す", () => { view.Key = ""; _ = Load(); }));
        }
        async Task Load()
        {
            int job = ++generation;
            Loading("シーンと Prefab からアバターを探しています…");
            try
            {
                var result = await Request("savedAvatars", project.Id);
                if (!Current(job)) return;
                catalog = result;
                var avatar = result.Rows("avatars").FirstOrDefault(a => a.Text("key") == view.Key);
                if (avatar.ValueKind == JsonValueKind.Object) await Inspect(avatar);
                else List(view.Key.Length > 0);
            }
            catch (Exception error) { if (Current(job)) Failure(error); }
        }
        void List(bool changed)
        {
            generation++;
            view.Key = "";
            page.Children.Clear();
            page.Children.Add(LibraryPages.Band(Label("保存済みのアバター", 18),
                LiveButton("読み直す", () => _ = Load()), 300));
            if (changed) page.Children.Add(Paragraph("保存内容が変わりました。もう一度選んでください。", 13));
            page.Children.Add(SavedList(catalog, view, avatar =>
            {
                RememberProjectStep();
                view.ProductQuery = "";
                view.Group = 0;
                _ = Inspect(avatar);
            }));
        }
        void Portrait(JsonElement avatar, bool clear) => LiveWork("アバター画像", async () =>
        {
            var request = SavedRequest("savedAvatarPortrait", project, avatar);
            if (clear) request["clear"] = true;
            else if (await PickPicture() is { } path) request["path"] = path;
            else return;
            await Host.Send(request);
            if (page.IsLoaded && source == client) await Load();
            LiveMessage(clear ? "手動で設定した画像を外しました。" : "アバター画像を変更しました。");
        }, compact: true);

        async Task Inspect(JsonElement avatar)
        {
            var job = ++generation;
            view.Key = avatar.Text("key");
            Loading("使用商品と使用ツールを調べています…");
            try
            {
                var result = await Host.Send(SavedRequest("savedAvatarInspect", project, avatar));
                if (!Current(job)) return;
                var draft = new SavedAvatarModel(result);
                page.Children.Clear();
                page.Children.Add(LiveButton("←  改変アバター一覧", () =>
                {
                    RememberProjectStep();
                    List(false);
                }));
                var info = SetItemInfo(SavedPicture(draft.Name, avatar.Text("portraitPath"), 72),
                    draft.Name, (avatar.Flag("portraitOnline") ? "Unity で表示中 ・ " : "") +
                        (avatar.Flag("active") ? "" : "非表示 ・ ") + avatar.Text("source"));
                ToolTipService.SetToolTip(info, avatar.Text("source"));
                var actions = new CommandStrip();
                actions.Children.Add(LibraryPages.AccentButton("マイセットに保存", () =>
                    LiveWork("使用商品を確認", () => ReviewSavedAvatar(project, avatar), compact: true)));
                actions.Children.Add(LiveButton("調べ直す", () => LiveWork("導入済みアセットを照合", async () =>
                {
                    if (!Current(job)) return;
                    var data = await Host.Send(new JsonObject { ["op"] = "projectScan", ["id"] = project.Id, ["force"] = true });
                    ApplyCompletedScan(source, project.Id, data);
                    if (Current(job)) await Load();
                })));
                if (avatar.Text("portraitId") != "")
                {
                    actions.Children.Add(LiveButton("画像を変更…", () => Portrait(avatar, false)));
                    if (avatar.Flag("portraitManual"))
                        actions.Children.Add(LiveButton("画像を外す", () => Portrait(avatar, true)));
                    else if (IsTrial && avatar.Flag("portraitOnline") && avatar.Text("kind") == "scene")
                        actions.Children.Add(Operation("Unity で撮り直す", async () =>
                        {
                            await Host.Send(SavedRequest("editorCapture", project, avatar));
                            LiveMessage("Unity に撮り直しを依頼しました。撮影後に画像を更新します。");
                        }));
                }
                page.Children.Add(LibraryPages.Band(info, actions, 790));
                page.Children.Add(SavedProducts(draft, view));
            }
            catch (Exception error) { if (Current(job)) Failure(error); }
        }

        var host = Host;
        void PortraitReady(string projectId)
        {
            if (projectId == project.Id) DispatcherQueue.TryEnqueue(() =>
            {
                if (page.IsLoaded && source == client) _ = Load();
            });
        }
        page.Loaded += async (_, _) =>
        {
            host.PortraitReady += PortraitReady;
            await Load();
            RestoreLoadedPageOffset(page);
        };
        page.Unloaded += (_, _) => { host.PortraitReady -= PortraitReady; generation++; };
        return page;
    }

    private static Expander SavedDetails(string label, UIElement body, bool expanded = false) => new()
    {
        Header = label, Content = body, HorizontalAlignment = HorizontalAlignment.Stretch,
        HorizontalContentAlignment = HorizontalAlignment.Stretch, IsExpanded = expanded
    };

    private StackPanel ToolRows(SetTool[] tools)
    {
        var body = new StackPanel { Spacing = 8 };
        body.Children.Add(Paragraph("商品とは別に記録します。Unity への一括 Import には含めません。設定の内容は保存されません。", 13));
        var products = workspace.State.Items.Concat(workspace.State.Worlds).Select(a => a.Id).ToHashSet();
        foreach (var tool in tools)
        {
            var text = Paragraph(tool.Name + "\n" + tool.Description);
            if (tool.BoothId is { Length: > 0 } id && (products.Contains(id) || client.Host != null))
            {
                var open = LiveButton("商品を見る", () => OpenProduct(id));
                AutomationProperties.SetName(open, tool.Name + "の商品を見る");
                body.Children.Add(LibraryPages.Band(text, open, 390));
            }
            else body.Children.Add(text);
        }
        return body;
    }

    private Expander RecordedTools(SetTool[] tools) => SavedDetails($"使用ツール　{tools.Length} 件", ToolRows(tools));

    private static FrameworkElement MissingProducts(SavedAvatarModel draft)
    {
        var text = new StackPanel { Spacing = 6 };
        if (draft.Unmatched != "") text.Children.Add(Paragraph("未照合　" + draft.Unmatched, 13));
        text.Children.Add(Paragraph("保存済みの配布ファイルが商品に結び付いているか確認し、プロジェクトの「調べ直す」で再照合してください。未保存の変更は含まれません。", 13));
        return SavedDetails("商品が見つからないとき", text);
    }

    private FrameworkElement SavedProducts(SavedAvatarModel draft, SavedView view)
    {
        var products = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(a => a.Id);
        var root = new StackPanel { Spacing = 10 };
        foreach (var warning in draft.Warnings) root.Children.Add(Paragraph(warning, 13));
        var query = new TextBox { PlaceholderText = "商品名・ファイル名・理由で検索", Text = view.ProductQuery };
        AutomationProperties.SetName(query, "このアバターの使用商品を検索");
        var rows = new StackPanel { Spacing = 6 };
        root.Children.Add(LibraryPages.Choices("アバターに使われているもの",
            [$"使用商品  {draft.Products.Length}", $"使用ツール  {draft.Tools.Length}"], view.Group,
            index => { view.Group = index; Draw(); }));
        root.Children.Add(query);
        root.Children.Add(rows);
        query.TextChanged += (_, _) => { view.ProductQuery = query.Text; Draw(); };
        Draw();
        return root;

        UIElement ProductRow(SavedAvatarModel.Product row)
        {
            var detail = new StackPanel { Spacing = 6 };
            detail.Children.Add(Paragraph(row.Description, 13));
            if (row.Evidence.Length > 0) detail.Children.Add(Paragraph("見つけた場所\n" + string.Join("\n", row.Evidence), 13));
            products.TryGetValue(row.Id, out var asset);
            var actions = new CommandStrip();
            if (asset != null)
            {
                actions.Children.Add(LiveButton("商品を見る", () => OpenProduct(row.Id)));
                if (asset.Saved)
                    actions.Children.Add(LiveButton("Unityで開く", () => RunFileShortcut(asset, null, true, row.Files)));
            }
            detail.Children.Add(actions);
            var expander = SavedDetails(row.Title, detail);
            expander.Header = SetItemInfo(SavedPicture(row.Title, asset?.Thumbnail ?? "", 36),
                row.Title, (row.Body ? "本体 ・ " : "") + row.Description);
            AutomationProperties.SetName(expander, row.Title + " の照合結果");
            return expander;
        }
        void Draw()
        {
            rows.Children.Clear();
            query.Visibility = If(view.Group == 0 && draft.Products.Length > 0);
            if (view.Group == 1)
            {
                if (draft.Tools.Length == 0) rows.Children.Add(Paragraph("このアバターに関連する使用ツールは見つかりませんでした。"));
                else rows.Children.Add(ToolRows(draft.Tools));
                return;
            }
            var matches = draft.Products.Where(p => p.Matches(view.ProductQuery)).ToArray();
            var other = matches.Where(p => !p.Recommended && !p.Body).ToArray();
            AppendBatch(rows, matches.Where(p => p.Recommended || p.Body).ToArray(), ProductRow);
            if (other.Length > 0)
            {
                var more = new StackPanel { Spacing = 6 };
                AppendBatch(more, other, ProductRow);
                rows.Children.Add(SavedDetails($"ほかの候補　{other.Length} 点", more, matches.Length == other.Length));
            }
            if (matches.Length == 0) rows.Children.Add(Paragraph(draft.Products.Length == 0
                ? "所持商品と一致した使用商品は見つかりませんでした。" : "条件に合う使用商品はありません。"));
            rows.Children.Add(MissingProducts(draft));
        }
    }
}
