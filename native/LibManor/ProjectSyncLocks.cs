using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private static string PeerDetail(JsonElement status)
    {
        if (status.Flag("lockLost") || !status.Flag("locked")) return "";
        string owner = ResolutionLabel(status.Text("lockOwner"));
        if (owner.Length == 0) return "";
        bool seen = status.Flag("lockSeen");
        string title = seen ? $"起動しようとしたとき、{owner} が使用中でした" : $"使用中　{owner}";
        string when = ResolutionTime(status.Text("lockHeartbeatAt"));
        return when == "—" ? title : title + (seen ? $"（最後の応答　{when}）" : $"（最終確認　{when}）");
    }

    // Retain each button while the polling loop updates the lock. Clicking
    // captures the exact row displayed, even if another poll is in flight.
    private Action<JsonElement> SyncLockControls(StackPanel body, SyncReview target, bool available,
        Action<Func<Task>> open, Action<string>? announce)
    {
        var panel = new StackPanel { Spacing = 6, Visibility = Visibility.Collapsed };
        body.Children.Add(panel);
        var peer = InspectorNote("");
        var outcome = Paragraph("");
        panel.Children.Add(peer);
        panel.Children.Add(outcome);
        var buttons = new Dictionary<string, Button>();
        JsonElement current = default;
        void Option(string operation, string caption, bool show)
        {
            if (!buttons.TryGetValue(operation, out var button))
            {
                if (!show) return;
                button = LiveButton(caption, () =>
                {
                    var captured = current;
                    open(async () =>
                    {
                        string result = await ShowSyncLockAction(target, captured, operation);
                        if (result.Length > 0) announce?.Invoke(result);
                    });
                });
                AutomationProperties.SetName(button, ResolutionLabel(target.Name) + "　" + caption);
                buttons.Add(operation, button);
                panel.Children.Add(button);
            }
            button.Visibility = If(show);
        }
        return row =>
        {
            current = row;
            string detail = PeerDetail(row);
            if (peer.Text != detail) peer.Text = detail;
            peer.Visibility = If(detail.Length > 0);
            string message = row.Text("waitMessage");
            if (outcome.Text != message) outcome.Text = message;
            outcome.Visibility = If(message.Length > 0);
            bool waiting = row.Flag("waitingLaunch");
            bool lost = row.Flag("lockLost");
            bool ready = available && !waiting && !row.Flag("syncing") && !row.Flag("running");
            Option("wait", "相手の終了を待って自動で開く", ready && !lost && row.Flag("canWait"));
            Option("takeover", "ロックを引き継ぐ…", ready && !lost && row.Flag("canTakeover") && row.Flag("stale"));
            Option("cancel", "起動待ちをやめる", waiting);
            Option("acknowledge", "確認して同期を再開…", ready && lost && row.Flag("canAcknowledge"));
            panel.Visibility = If(detail.Length > 0 || message.Length > 0 ||
                buttons.Values.Any(button => button.Visibility == Visibility.Visible));
        };
    }

    private async Task<string> ShowSyncLockAction(SyncReview target, JsonElement status, string operation)
    {
        var owner = Host;
        var location = route;
        bool Current() => IsLoaded && owner == client.Host && ReferenceEquals(location, route);
        var plan = await target.Read("lockPlan", new JsonObject
        {
            ["operation"] = operation, ["lockKey"] = status.Text("lockKey")
        });
        if (!Current()) return "";
        string review = SyncLockAction.Review(status, operation, plan);
        if (operation != "cancel")
        {
            string project = ResolutionLabel(plan.Text("name"));
            string peer = ResolutionLabel(plan.Text("owner"));
            string when = ResolutionTime(plan.Text("heartbeatAt"));
            var (title, details, accept) = operation switch
            {
                "wait" => ("相手の終了を待って自動で開きますか？",
                    $"「{project}」のロックが解除されたら、変更を同期し、Unity {plan.Text("version")} で開きます。" +
                    "すでに解除されている場合はすぐに同期を始めます。\nこの画面を閉じても待機は続きます。「起動待ちをやめる」で取り消せます。",
                    "起動を待つ"),
                "takeover" => ("ロックを引き継ぎますか？",
                    $"「{project}」のロックを {peer} から引き継ぎます。" +
                    (when == "—" ? "" : $"\n最後の応答　{when}") +
                    $"\n{peer} で Unity が確実に閉じていることを確認した場合だけ実行してください。",
                    "ロックを引き継ぐ"),
                "acknowledge" => ("同期を再開しますか？",
                    $"「{project}」の編集中に別の PC にロックが移ったため、この PC の変更は手元に残っています。" +
                    "再開するとサーバーと比べ直し、同じファイルを両方が変更していた場合は競合の解決が必要になります。",
                    "同期を再開"),
                _ => throw new InvalidOperationException("同期の操作を確認してください。")
            };
            if (!await ConfirmLive(title, new ScrollViewer
                { Content = Paragraph(details), MaxHeight = Math.Clamp(ActualHeight - 240, 160, 425) }, accept) || !Current())
                return "";
        }
        var response = await target.Apply("lockApply", review, new JsonObject { ["operation"] = operation });
        return Current() ? SyncLockAction.Result(operation, response) : "";
    }

#if LIBMANOR_TRIAL_SMOKE
    private async Task ShowSyncLockSample()
    {
        bool waiting = false, other = true, lost = true;
        string notice = "";
        static JsonElement Data(JsonObject data)
        {
            using var doc = JsonDocument.Parse(data.ToJsonString());
            return doc.RootElement.Clone();
        }
        while (IsLoaded)
        {
            Func<Task>? inspect = null;
            var panel = new StackPanel { Spacing = 8 };
            var dialog = ResolutionDialog("ロックと起動待ちの見本", panel, "");
            panel.Children.Add(InspectorNote("動作確認用の見本です。同期、ロックの変更、Unity の起動は行いません。"));
            if (notice.Length > 0) panel.Children.Add(InspectorNote(notice));
            foreach (bool recovery in new[] { false, true })
            {
                bool peer = !recovery && other, queued = peer && waiting, stopped = recovery && lost;
                string name = recovery ? "SyncLost" : "SyncSample";
                var status = Data(new JsonObject
                {
                    ["name"] = name, ["lockKey"] = new string(recovery ? 'a' : 'b', 64),
                    ["lockOwner"] = peer ? "PC-B" : "", ["lockHeartbeatAt"] = peer ? "2026-12-29T18:20:00Z" : "",
                    ["locked"] = peer, ["stale"] = peer, ["lockSeen"] = peer && !queued,
                    ["canWait"] = peer && !queued, ["canTakeover"] = peer && !queued, ["waitingLaunch"] = queued,
                    ["lockLost"] = stopped, ["canAcknowledge"] = stopped,
                    ["state"] = stopped ? "ロックを失ったため停止中" : queued ? "Unity の起動待ち" :
                        peer ? "別の PC が使用中です" : "同期済み"
                });
                Task<JsonElement> Send(string action, string? review, JsonObject? fields)
                {
                    string operation = fields!["operation"]!.GetValue<string>();
                    if (action == "lockPlan") return Task.FromResult(Data(new JsonObject
                    {
                        ["review"] = new string('c', 32), ["operation"] = operation, ["name"] = name,
                        ["owner"] = status.Text("lockOwner"), ["heartbeatAt"] = status.Text("lockHeartbeatAt"),
                        ["lockKey"] = status.Text("lockKey"), ["version"] = operation == "wait" ? "2022.3.22f1" : ""
                    }));
                    if (operation == "acknowledge") lost = false;
                    else if (operation == "takeover") other = false;
                    else waiting = operation == "wait";
                    return Task.FromResult(Data(new JsonObject
                    {
                        ["operation"] = operation, ["success"] = true, ["message"] = "見本の表示を更新しました。"
                    }));
                }
                panel.Children.Add(SyncStatusRow(status, new SyncReview(name, "", Send), true, true,
                    work => { inspect = work; dialog.Hide(); }, announce: message => notice = message));
            }
            await dialog.ShowAsync();
            if (inspect == null) return;
            await inspect();
        }
    }
#endif
}
