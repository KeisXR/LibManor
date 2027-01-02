using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Automation;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // The host binds the revision to this set of projects. A confirmation
    // belongs to a single preview, never the entire dialog.
    private sealed record SyncReview(string Name, string RestoreBlock,
        Func<string, string?, JsonObject?, Task<JsonElement>> Send)
    {
        internal Task<JsonElement> Read(string action, JsonObject? fields = null) =>
            Send(action, null, fields);

        internal Task<JsonElement> Apply(string action, string review, JsonObject? fields = null) =>
            review.Length == 0
                ? throw new InvalidOperationException("もう一度、変更内容を確認してください。")
                : Send(action, review, fields);
    }

    private SyncReview ReviewTarget(UnityProject? selected, JsonElement session, JsonElement status) =>
        new(status.Text("name"), status.Text("restoreBlock"), async (action, review, fields) =>
        {
            var request = fields ?? new JsonObject();
            request["op"] = "syncWork";
            request["action"] = action;
            request["id"] = selected?.Id;
            request["targetIndex"] = status.Number("targetIndex");
            request["revision"] = session.Text("revision");
            request["confirmed"] = review != null;
            request["review"] = review;
            var message = action switch
            {
                "restoreApply" => "変更を同期し、選んだ時点に戻しています",
                "conflictApply" => "選んだ変更を反映し、同期しています",
                "recoverOpen" => "同期を再開しています",
                "nameRepairApply" => "名前の重複をまとめています",
                "lockPlan" => "現在のロックを確認しています",
                "lockApply" => request["operation"]?.GetValue<string>() switch
                {
                    "wait" => "起動待ちを開始しています",
                    "cancel" => "起動待ちを取り消しています",
                    "takeover" => "ロックを引き継いでいます",
                    _ => "同期を再開しています"
                },
                "history" => "同期の履歴を読み込んでいます",
                _ => "変更内容を確認しています"
            };
            return await SendSyncCommand(request, status.Text("name") + "　" + message + "…");
        });

    private UIElement SyncStatusRow(JsonElement status, SyncReview target, bool showName,
        bool available, Action<Func<Task>> open, Dictionary<long, Action<JsonElement>>? observers = null,
        Action<string>? announce = null, bool highlighted = false)
    {
        var body = new StackPanel { Spacing = 6 };
        if (highlighted) body.Children.Add(InspectorNote("通知の対象"));
        if (showName) body.Children.Add(Paragraph(target.Name, 16));
        var state = Paragraph(SyncProgressDisplay.State(status));
        var progress = new StackPanel { Spacing = 4 };
        body.Children.Add(state);
        body.Children.Add(progress);
        PaintSyncSteps(progress, status);
        var updateLocks = SyncLockControls(body, target, available, open, announce);
        updateLocks(status);
        var actions = new StackPanel { Spacing = 6 };
        body.Children.Add(actions);
        var changed = InspectorNote("同期の状態が変わりました。「読み直す」で現在の操作を確認してください。");
        changed.Visibility = Visibility.Collapsed;
        body.Children.Add(changed);
        void Option(string label, Func<SyncReview, Task> show)
        {
            var button = LiveButton(label, () => open(() => show(target)));
            AutomationProperties.SetName(button, target.Name + "　" + label);
            actions.Children.Add(button);
        }
        if (available)
        {
            if (status.Flag("conflict")) Option("競合を解決する…", t => ShowSyncConflict(t));
            if (status.Flag("recover")) Option("復帰の操作を選ぶ…", ShowSyncRecovery);
            if (status.Flag("repairNames")) Option("名前の重複を直す…", ShowSyncNameRepair);
            if (status.Flag("history")) Option("履歴・過去に戻す…", ShowSyncHistory);
        }
        if (observers != null) observers[status.Number("targetIndex")] = current =>
        {
            string text = current.ValueKind == JsonValueKind.Object ? SyncProgressDisplay.State(current) : "状態を確認できません";
            if (state.Text != text) state.Text = text;
            PaintSyncSteps(progress, current);
            updateLocks(current);
            bool same = current.ValueKind == JsonValueKind.Object &&
                new[] { "conflict", "recover", "repairNames", "history" }.All(key => status.Flag(key) == current.Flag(key)) &&
                status.Text("restoreBlock") == current.Text("restoreBlock");
            actions.Visibility = If(same);
            changed.Visibility = If(!same && current.ValueKind == JsonValueKind.Object);
        };
        if (highlighted)
            return new Border { Child = body, Padding = new Thickness(12, 8, 12, 10),
                BorderBrush = SettingsBrush("LibManorIndicator"), BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(8) };
        return new Border { Child = body, Padding = new Thickness(0, 8, 0, 4),
            BorderBrush = SettingsBrush("RuleBrush"), BorderThickness = new Thickness(0, 1, 0, 0) };
    }
}
