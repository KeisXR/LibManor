using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private FrameworkElement MovedProjectHistory(JsonElement[] moved, Func<bool> current, Func<Task> reload,
        string? projectId = null, Func<string, Func<Task>, Button>? projectAction = null)
    {
        var rows = new StackPanel { Spacing = 12 };
        bool offerAdd = false;
        Button Run(string label, Func<Task> work) => projectAction?.Invoke(label, work) ?? Operation(label, work);
        foreach (var item in moved)
        {
            var name = item.Text("name");
            var previous = HistoryPath(item.Text("projectPath"));
            var store = HistoryPath(item.Text("storePath"));
            var targets = item.Rows("targets").Where(t => t.Text("id") != "" &&
                (projectId == null || t.Text("id") == projectId) &&
                t.Text("path") != "" && t.Text("relinkKey") != "").ToArray();
            var row = new StackPanel { Spacing = 4 };
            row.Children.Add(Paragraph(name + "　再紐付け待ち"));
            row.Children.Add(InspectorNote("移動前　" + previous));
            row.Children.Add(InspectorNote("履歴の保存先　" + store));
            if (item.Text("blockedReason") is { Length: > 0 } blocked)
            {
                row.Children.Add(InspectorNote(blocked));
                row.Children.Add(LiveButton("保存済み履歴を別フォルダへ救出…", OpenRecovery));
            }
            else if (targets.Length == 0 || previous == "" || store == "")
            {
                offerAdd = projectId == null;
                row.Children.Add(InspectorNote("一致する移動先を確認できません。移動先を一覧に追加するか、保存先を接続して再確認してください。"));
            }
            else
            {
                if (targets.Length == 1)
                    row.Children.Add(InspectorNote("移動先の候補　" + HistoryPath(targets[0].Text("path"))));
                var relink = Run("移動先フォルダを選んで旧履歴に再紐付け…", async () =>
                {
                    if (!current()) return;
                    int index = targets.Length == 1 ? 0 : await PickOne("移動先の Unity プロジェクトを選択",
                        targets.Select(t => t.Text("name") + "　" + HistoryPath(t.Text("path"))).ToArray(), "次へ",
                        description: "移動前　" + previous);
                    if (index < 0 || !current()) return;
                    var target = targets[index];
                    var id = target.Text("id");
                    var next = target.Text("name");
                    var review = new StackPanel { Spacing = 10 };
                    review.Children.Add(Paragraph("移動前\n" + previous));
                    review.Children.Add(Paragraph("移動後\n" + HistoryPath(target.Text("path"))));
                    review.Children.Add(Paragraph("履歴の保存先\n" + store));
                    review.Children.Add(InspectorNote("同じプロジェクトの履歴であることを確認してください。手動記録で再開します。自動記録やパッケージの再投入は行いません。"));
                    if (!await ConfirmLive($"「{next}」を旧履歴に再紐付けしますか？", new ScrollViewer
                    {
                        Content = review, MaxHeight = Math.Clamp(ActualHeight - 250, 145, 410),
                        HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
                    }, "再紐付けする") || !current()) return;
                    try
                    {
                        await Host.Send(new JsonObject
                        {
                            ["op"] = "historyWork", ["action"] = "relinkMoved", ["id"] = id,
                            ["expectedLocation"] = target.Text("relinkKey"), ["confirmed"] = true
                        });
                        if (!current()) return;
                        string message = $"「{next}」を以前の履歴に再紐付けしました。";
                        if (projectId != null) LiveMessage(message);
                        else LiveMessage(message, actions: [
                            new("改変履歴を開く", () => LiveWork("改変履歴を開く", () => OpenTrialHistory(id)))]);
                    }
                    finally { if (current()) await reload(); }
                });
                AutomationProperties.SetName(relink, name + " の移動先フォルダを選んで旧履歴に再紐付け…");
                row.Children.Add(relink);
            }
            rows.Children.Add(row);
        }

        // Adding a project only refreshes the candidates. Never bind the selected
        // path directly or assume that a matching folder name is sufficient.
        if (projectId == null)
        {
            var actions = new CommandStrip { Spacing = 8 };
            if (offerAdd)
                actions.Children.Add(Operation("移動先をプロジェクト一覧に追加…", async () =>
                {
                    if (!current() || await PickImportPath(true) is not { Length: > 0 } path || !current()) return;
                    var result = await Host.Send(new JsonObject { ["op"] = "projectAdd", ["path"] = path });
                    if (current()) await UpdateProjects(result);
                }));
            actions.Children.Add(Operation("再確認", () => current() ? reload() : Task.CompletedTask));
            rows.Children.Add(actions);
        }
        return SavedDetails($"移動したプロジェクト　{moved.Length:N0} 件", rows, true);
    }
}
