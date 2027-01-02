using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private const string SwitchOffHint = "ファイル、.git、未送信のコミット、退避ブランチとサーバーのデータは残ります。この PC が持つロックは未送信の変更があっても解放します。";
    private const string SwitchChanged = "同期設定の確認内容が変わりました。登録と未送信の変更を確認してから、もう一度操作してください。";

    private async Task ShowProjectSwitch(UnityProject project, string operation, bool sample = false)
    {
        if (sample)
        {
#if LIBMANOR_TRIAL_SMOKE
            using var preview = JsonDocument.Parse("""
                {"state":"choose","unpushed":3,"committed":true,"conflict":false,"lastCommitAt":"2026-12-15T07:20:00Z"}
                """);
            await ChooseSwitchOff(project.Name, preview.RootElement, true, true);
#endif
            return;
        }
        var owner = Host;
        var location = route;
        bool Current() => IsLoaded && owner == client.Host && ReferenceEquals(location, route);
        string id = project.Id, folder = project.ProjectFolder;
        if (operation is not ("on" or "off") || id == "" || folder == "") throw new InvalidOperationException(SwitchChanged);
        bool turnOn = operation == "on";
        var plan = await owner.Send(new JsonObject { ["op"] = "syncWork", ["action"] = "switchPlan", ["id"] = id });
        if (!Current()) return;
        bool Matches(JsonElement row) => row.Text("id") == id && row.Text("operation") == operation;
        if (!Matches(plan) || plan.Text("folder") != folder ||
            !plan.TryGetProperty("unencrypted", out var transport) || transport.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidOperationException(SwitchChanged);
        string revision = SwitchRevision(plan);
        var body = new StackPanel { Spacing = 8 };
        body.Children.Add(Paragraph(ResolutionLabel(project.Name), 16));
        body.Children.Add(Paragraph(ResolutionLabel(folder), 13));
        body.Children.Add(Paragraph(turnOn
            ? "登録先のサーバーから履歴を取得し、オフの間にこの PC とサーバーの履歴が分かれていないか確認します。"
            : "この PC の変更を確認し、必要に応じてローカルにコミットします。未送信の変更があれば、送信するか選べます。ロックの解放時にサーバーに接続します。"));
        if (!turnOn) body.Children.Add(InspectorNote(SwitchOffHint));
        if (transport.GetBoolean()) body.Children.Add(Paragraph("この接続は暗号化されていません。認証情報や変更内容を第三者に読み取られる可能性があります。"));
        body.Children.Add(InspectorNote("通常版と共有する設定です。Unity と通常版を閉じてから操作してください。自動同期は停止したままです。"));
        if (!await ConfirmLive(turnOn ? "このプロジェクトの同期をオンにしますか？" : "このプロジェクトの同期をオフにしますか？",
            new ScrollViewer { Content = body, MaxHeight = Math.Clamp(ActualHeight - 235, 180, 435) },
            turnOn ? "同期をオンにする" : "同期をオフにする")) return;

        string mode = "ask";
        bool committed = false;
        while (Current())
        {
            var request = new JsonObject
            {
                ["op"] = "syncWork", ["action"] = "switchApply", ["id"] = id,
                ["revision"] = revision, ["operation"] = operation, ["confirmed"] = true
            };
            if (!turnOn) request["mode"] = mode;
            var result = await SendSyncCommand(request, turnOn ? "同期をオンにして履歴を確認しています…" :
                mode == "push" ? "未送信の変更を送信しています…" : "同期をオフにしています…");
            if (!Current()) return;
            if (!Matches(result)) throw new InvalidOperationException(SwitchChanged);
            committed |= result.Flag("committed");
            string state = result.Text("state");
            if (state == operation)
            {
                await Present(turnOn ? "同期設定をオンにしました" : "同期設定をオフにしました",
                    SwitchResult(project.Name, result, committed, mode));
                break;
            }
            if (turnOn || state is not ("choose" or "failed") ||
                !result.TryGetProperty("conflict", out var conflict) || conflict.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw new InvalidOperationException(SwitchChanged);
            // Each follow-up consumes a fresh review. Cancelling keeps sync on.
            string next = SwitchRevision(result);
            if (next == revision) throw new InvalidOperationException(SwitchChanged);
            revision = next;
            var choice = await ChooseSwitchOff(project.Name, result, committed);
            if (choice == ContentDialogResult.None) break;
            if (choice == ContentDialogResult.Primary && conflict.GetBoolean()) throw new InvalidOperationException(SwitchChanged);
            mode = choice == ContentDialogResult.Primary ? "push" : "keep";
        }
        if (Current()) await UpdateProjects(await Request("projects"));
    }

    private static string SwitchRevision(JsonElement row)
    {
        string value = row.Text("revision");
        return value.Length == 32 && value.All(char.IsAsciiHexDigit)
            ? value : throw new InvalidOperationException(SwitchChanged);
    }

    private async Task<ContentDialogResult> ChooseSwitchOff(string name, JsonElement result, bool committed, bool sample = false)
    {
        bool conflict = result.Flag("conflict");
        var body = new StackPanel { Spacing = 9 };
        body.Children.Add(Paragraph(ResolutionLabel(name), 16));
        if (sample) body.Children.Add(InspectorNote("動作確認用の見本です。どの操作でも送信や設定の変更は行いません。"));
        if (result.Text("state") == "failed")
            body.Children.Add(Paragraph("送信が完了しなかったため、同期設定はオンのままです。"));
        body.Children.Add(Paragraph($"この PC に未送信の変更が {result.Number("unpushed"):N0} 件あります。", 16));
        if (ResolutionTime(result.Text("lastCommitAt")) is { } time && time != "—")
            body.Children.Add(InspectorNote("最後のコミット　" + time));
        if (committed) body.Children.Add(Paragraph("今回の変更をこの PC にコミットしました。"));
        body.Children.Add(Paragraph(conflict
            ? "競合で一時停止中のため送信できません。オフにしても退避ブランチと競合の情報は残ります。"
            : "ほかの PC でも変更を使うには、サーバーに送信してから止めることをおすすめします。"));
        body.Children.Add(InspectorNote(SwitchOffHint));
        body.Children.Add(InspectorNote("「やめる」を選ぶと同期設定はオンのままです。"));
        var dialog = ResolutionDialog("同期をオフにする", body, "送信してから止める");
        dialog.IsPrimaryButtonEnabled = !conflict;
        dialog.SecondaryButtonText = "未送信のまま止める";
        dialog.CloseButtonText = "やめる";
        return await dialog.ShowAsync();
    }

    private static StackPanel SwitchResult(string name, JsonElement result, bool committed, string mode)
    {
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(Paragraph(ResolutionLabel(name), 16));
        if (result.Text("state") == "on")
        {
            panel.Children.Add(Paragraph(result.Flag("resumeChecked")
                ? "再開前の履歴の確認が終わりました。"
                : "設定は保存しましたが、再開前の確認が完了していません。接続とプロジェクトの状態を確認してください。"));
            if (result.Flag("conflict")) panel.Children.Add(Paragraph("競合があります。同期画面で解決してください。"));
            panel.Children.Add(InspectorNote("自動同期は停止中です。「プロジェクト同期」で対象を確認して開始してください。"));
            return panel;
        }
        if (committed) panel.Children.Add(Paragraph("変更をこの PC にコミットしました。"));
        if (result.Number("unpushed") > 0)
            panel.Children.Add(Paragraph($"未送信の変更 {result.Number("unpushed"):N0} 件はこの PC の main に残っています。"));
        else if (mode == "push") panel.Children.Add(Paragraph("未送信の変更を送信しました。"));
        panel.Children.Add(Paragraph("プロジェクトのファイル、Git の履歴、サーバーのデータは残ります。"));
        string info = result.Text("lock") switch
        {
            "released" => "この PC のロックを解放しました。",
            "pending" => "ロックの解放は保留中です。通常版でサーバーに接続し、解放を確認してください。",
            "error" => "ロックの解放を確認できませんでした。通常版で確認してください。",
            "other" => "ほかの PC が持っているロックはそのままです。",
            _ => ""
        };
        if (info != "") panel.Children.Add(Paragraph(info));
        if (result.Flag("warning") && result.Text("lock") is not ("pending" or "error"))
            panel.Children.Add(InspectorNote("同期設定の変更に注意事項があります。登録と未送信の状態を確認してください。"));
        return panel;
    }
}
