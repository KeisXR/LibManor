using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private static string TrialHistoryConnection(bool listening) => listening
        ? "Unity 連携はオンです。導入前の記録と作業中のバックアップには、対応する試用版の Unity 拡張が必要です。"
        : "Unity 連携はオフです。導入前の記録と作業中のバックアップには、対応する試用版の Unity 拡張と起動ごとの接続が必要です。";

    private sealed partial class TrialHistoryView
    {
        private const string ManualScope = "次回からは Unity を閉じ、「今の状態を残す」で手動で記録します。";
        private const string ExitScope = "Unity の終了時に保存します。LibManor が Unity の起動を確認した後、LibManor を閉じている間に Unity が終了した場合は、次の LibManor 起動時に保存します。";
        private const string ImportScope = "導入前に自動記録するのは、試用版に対応した Unity 拡張から導入するときだけです。商品や保存済みファイルの一覧から直接 Unity へ渡す操作は対象外です。";

        private static string AutomaticScope(bool listening) =>
            ExitScope + "\n" + ImportScope + "\n" + TrialHistoryConnection(listening);

        private void ShowAutomaticStatus(bool listening)
        {
            var details = new StackPanel { Spacing = 6 };
            details.Children.Add(InspectorNote(ExitScope));
            details.Children.Add(InspectorNote(TrialHistoryConnection(listening)));
            details.Children.Add(Action("Unity 連携の設定…", () => page.EditorSettings(project)));
            body.Children.Add(InspectorNote(ImportScope));
            body.Children.Add(SavedDetails(listening ? "自動記録のタイミングと Unity 連携" : "Unity 連携はオフです・接続設定を開く", details));
        }

        private async Task SetAutomatic(bool enabled, bool paused, bool listening)
        {
            string label = enabled ? "自動記録に切り替える" : "手動記録に戻す";
            string effect = enabled ? AutomaticScope(listening)
                : "Unity 終了時や導入前の自動記録と、作業中の自動バックアップを停止します。これまでの記録は残ります。";
            if (paused) effect += "\n\n一時停止中です。変更は「記録を再開」を押した後に反映されます。";
            if (!await page.ConfirmLive(label, Scroll(Paragraph($"「{project.Name}」\n\n{effect}")), label)) return;
            await Send("automatic", new JsonObject { ["enabled"] = enabled, ["confirmed"] = true });
            page.LiveMessage(enabled ? "このプロジェクトを自動記録に設定しました。" : "このプロジェクトを手動記録に戻しました。");
        }

        private void ShowImportAlerts(StackPanel panel, JsonElement[] alerts, JsonElement[] points)
        {
            panel.Children.Clear();
            panel.Visibility = Visibility.Visible;
            panel.Children.Add(new InfoBar
            {
                IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Warning,
                Title = "パッケージ導入の完了を確認できませんでした",
                Message = "自動で再投入はしません。Unity で導入状況を確認してください。導入前の記録がある場合は別フォルダに復元できます。"
            });
            foreach (var entry in alerts)
            {
                string id = entry.Text("importId"), before = entry.Text("beforePointId");
                string label = "導入 ID " + id[..Math.Min(8, id.Length)];
                var state = entry.Text("state") switch
                {
                    "started" => "導入開始後に応答なし", "planned" => "導入予定のまま未完了",
                    _ => "導入結果を確認できません"
                };
                panel.Children.Add(Paragraph($"{label}　{state}"));
                var saved = points.FirstOrDefault(p => before != "" && p.Text("pointId") == before);
                bool available = saved.ValueKind == JsonValueKind.Object && saved.Text("reason") == "before_import" &&
                    saved.Text("status") != "missing";
                string origin = available ? $"導入前の世代 {saved.Number("generation")}" : "導入前の記録を確認できません";
                panel.Children.Add(InspectorNote($"{origin}　最終更新　{HistoryTime(entry.Text("updatedAt"))}"));
                var actions = new CommandStrip();
                var restore = Action("導入前の時点を別フォルダへ救出…", () => Restore(saved));
                restore.IsEnabled = available;
                AutomationProperties.SetName(restore, label + " の導入前の時点を別フォルダへ救出");
                actions.Children.Add(restore);
                var ack = Action("確認済みにする", () => Acknowledge(id, label));
                ack.IsEnabled = !string.IsNullOrWhiteSpace(id);
                AutomationProperties.SetName(ack, label + " を確認済みにする");
                actions.Children.Add(ack);
                panel.Children.Add(actions);
            }
        }

        private async Task Acknowledge(string id, string label)
        {
            if (!await page.ConfirmLive("導入結果を確認済みにしますか？",
                $"「{project.Name}」　{label}\n\nこの通知を一覧から外します。導入前の記録は残ります。パッケージを再投入することはありません。", "確認済みにする")) return;
            await Send("ack", new JsonObject { ["importId"] = id, ["confirmed"] = true });
            page.LiveMessage("導入結果を確認済みにしました。");
        }
    }
}
