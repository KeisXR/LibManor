using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private FrameworkElement LogActions(TextBox? search = null)
    {
        var row = new CommandStrip { Spacing = 6 };
        var unresolved = Operation("未収録の名前", UnresolvedNames);
        var target = TakeRecordTarget();
        if (target == "unresolved") FocusRecordTarget(unresolved);
        if (target == "classification-search" && search != null) FocusRecordTarget(search);
        bool recent = route.Key == "recent";
        row.Children.Add(LiveButton(recent ? "実行ごとの分類" : "直近の一覧",
            () => Navigate(new(Screen.Log, recent ? "" : "recent"))));
        row.Children.Add(unresolved);
        return row;
    }

    private void ClassificationMenu(MenuFlyout menu, Asset product) =>
        ClassificationMenu(menu, product, () => OpenProductLog(product));

    private void ClassificationMenu(MenuFlyout menu, Asset product, Action narrow)
    {
        ActionItem(menu, "分類を編集…", () => LiveWork("分類を編集", () => EditProductClassification(product), compact: true));
        ActionItem(menu, "この商品で絞り込む", narrow);
        if (BoothProductUrl(product) != null)
            ActionItem(menu, "BOOTH で開く", () => OpenBoothProduct(product));
        ActionItem(menu, "商品 ID をコピー", () => CopyLibraryText("商品 ID", product.Id));
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "管理対象から除外", () => ExcludeFromMenu(product, true));
    }

    private FrameworkElement UnresolvedNameRow(string name, long count, Action<string> search)
    {
        var text = Paragraph($"{name}　{count:N0} 件");
        var find = FileLink("対応表で探す", () => search(name));
        AutomationProperties.SetName(find, name + " を対応表で探す");
        var row = InspectorLine(text, find);
        var menu = new MenuFlyout();
        ActionItem(menu, "対応表で探す", () => search(name));
        ActionItem(menu, "名前をコピー", () => CopyLibraryText("名前", name));
        row.ContextFlyout = menu;
        return row;
    }

    private async Task UnresolvedNames()
    {
        var names = (await Request("unresolved")).EnumerateArray().ToArray();
        var body = new StackPanel { Spacing = 10 };
        var dialog = Prompt("未収録の名前", new ScrollViewer { MaxHeight = 360, Content = body,
            HorizontalContentAlignment = HorizontalAlignment.Stretch }, "対応表を編集");
        dialog.CloseButtonText = "閉じる";
        dialog.DefaultButton = ContentDialogButton.Close;
        string? query = null;
        if (names.Length == 0) body.Children.Add(InspectorNote("未収録の名前はありません。"));
        else
        {
            void CopyNames() => CopyLibraryText("未収録の名前", string.Join("\n",
                names.Select(n => $"- {n.Text("name")}（{n.Number("productCount")} 件）")));
            body.Children.Add(InspectorLine(InspectorHeading($"全 {names.Length:N0} 件"), LiveButton("一覧をコピー", CopyNames)));
            AppendBatch(body, names, n => UnresolvedNameRow(n.Text("name"), n.Number("productCount"), name =>
            {
                query = name;
                dialog.Hide();
            }));
        }
        var result = await dialog.ShowAsync();
        if (query != null || result == ContentDialogResult.Primary)
            await EditKnowledge(false, initialQuery: query ?? "");
    }

    private async Task ShowEntry(JsonElement entry, bool filtered)
    {
        var id = entry.Text("boothId");
        var product = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(p => p.Id == id);
        var reason = entry.Flag("undone") ? "取り消し済み" : entry.Text("undoBlocked");
        var title = entry.Text("title") == "" ? "分類記録" : entry.Text("title");
        var body = new StackPanel { Spacing = 10 };
        var dialog = Prompt(title, new ScrollViewer { MaxHeight = 380, Content = body },
            reason == "" ? "分類を戻す" : "", true);
        dialog.CloseButtonText = "閉じる";
        Func<Task>? next = null;
        void Follow(Func<Task> action)
        {
            next = action;
            dialog.Hide();
        }
        var detail = Paragraph(ClassificationDisplay.Details(entry));
        body.Children.Add(detail);
        if (ClassificationDisplay.Diagnostic(entry, product) is { } diagnostic)
        {
            void CopyDiagnostic() => CopyLibraryText("診断情報", diagnostic);
            void CopyId() => CopyLibraryText("商品 ID", id);
            var copies = new CommandStrip { Spacing = 4 };
            copies.Children.Add(FileLink("商品 ID をコピー", CopyId));
            var copy = FileLink("診断情報をコピー", CopyDiagnostic);
            const string fields = "商品 ID、変更前後のカテゴリ、信頼度、未収録の名前のみをコピーします。一部の名前は省略されます。";
            ToolTipService.SetToolTip(copy, fields);
            AutomationProperties.SetHelpText(copy, fields);
            copies.Children.Add(copy);
            body.Children.Add(copies);
            var copyMenu = new MenuFlyout();
            ActionItem(copyMenu, "商品 ID をコピー", CopyId);
            ActionItem(copyMenu, "診断情報をコピー", CopyDiagnostic);
            detail.ContextFlyout = copyMenu;
        }
        if (product != null)
            body.Children.Add(LiveButton("分類を編集…", () => Follow(() => EditProductClassification(product))));
        if (!filtered && id != "")
            body.Children.Add(FileLink("この商品で絞り込む", () => Follow(() =>
            {
                OpenClassificationLog(id);
                return Task.CompletedTask;
            })));
        var names = entry.Rows("unresolvedNames").Select(n => n.GetString() ?? "").Where(n => n != "").Distinct().ToArray();
        if (names.Length > 0)
        {
            void Search(string name) => Follow(() => EditKnowledge(false, initialQuery: name));
            var find = FileLink("未収録名を対応表で探す");
            if (names.Length == 1) find.Click += (_, _) => Search(names[0]);
            else
            {
                var menu = new MenuFlyout();
                foreach (var name in names) ActionItem(menu, name, () => Search(name));
                find.Flyout = menu;
            }
            body.Children.Add(find);
        }
        body.Children.Add(InspectorNote(reason != "" ? reason :
            "この商品の分類を変更前に戻しますか？\n次回の分類で同じ結果になる場合があります。"));
        var result = await dialog.ShowAsync();
        // Nested dialogs use this same XamlRoot. Only open them once the detail has closed.
        if (next != null) await next();
        else if (result == ContentDialogResult.Primary && reason == "")
        {
            await Host.Send(new JsonObject { ["op"] = "undoEntry", ["entry"] = entry.Number("id") });
            await ReloadLive();
            LiveMessage("変更前の分類に戻しました。");
        }
    }
}
