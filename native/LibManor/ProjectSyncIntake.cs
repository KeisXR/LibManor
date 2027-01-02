using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task InspectSyncIntake(UnityProject project)
    {
        var owner = Host;
        var location = route;
        bool Current() => IsLoaded && owner == client.Host && ReferenceEquals(location, route);
        var check = await SyncWork("onboardCheck", project);
        if (!Current()) return;
        var revision = check.Text("revision");
        if (revision.Length != 32 || !revision.All(char.IsAsciiHexDigitLower) || check.Text("id") != project.Id ||
            !string.Equals(check.Text("source"), project.ProjectFolder, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("初回送信の対象を確認できません。");
        var options = new StackPanel { Spacing = 10 };
        options.Children.Add(Paragraph(project.Name, 16));
        options.Children.Add(Paragraph(check.Text("source"), 13));
        options.Children.Add(Paragraph(check.Text("server") + "　" + check.Text("username")));
        options.Children.Add(InspectorNote(BackupHint));
        var copy = new RadioButton { Content = "コピーを作って同期する場合", IsChecked = true };
        var original = new RadioButton { Content = "この場所で同期を始める場合" };
        if (check.Flag("inPlace"))
        {
            options.Children.Add(copy);
            options.Children.Add(original);
        }
        else options.Children.Add(Paragraph(IntakeMode(check.Text("mode"))));
        if (check.Text("mode") == "retry")
        {
            options.Children.Add(Paragraph("前回のリポジトリ名　" + check.Text("repoName")));
            AddRetryDetails(options, check);
        }
        options.Children.Add(Paragraph("プロジェクト内のファイルを調べ、設定済みサーバーにログインして送信先を確認します。"));
        options.Children.Add(InspectorNote("確認中は一時フォルダーを使います。プロジェクトの変更、コピーの作成、ファイルの送信は行いません。"));
        if (check.Flag("unencrypted"))
            options.Children.Add(Paragraph("この接続は暗号化されていません。ログイン情報や問い合わせ内容が通信経路上で読み取られる可能性があります。"));
        if (check.Text("mode") == "retry" && !check.Flag("abandoned"))
        {
            var dialog = ResolutionDialog("中断した取り込み", options, "サーバーに問い合わせる");
            dialog.SecondaryButtonText = "取り込みをやめる…";
            var action = await dialog.ShowAsync();
            if (!Current() || action == ContentDialogResult.None) return;
            if (action == ContentDialogResult.Secondary)
            {
                var details = new StackPanel { Spacing = 8 };
                details.Children.Add(Paragraph(project.ProjectFolder));
                details.Children.Add(Paragraph(check.Text("server") + "　" + check.Text("username") + "/" + check.Text("repoName")));
                details.Children.Add(Paragraph("作成・追記したファイルとサーバーのリポジトリは残ります。ファイルの送信は行いません。後で同じ場所から再開できます。"));
                if (check.Flag("lockHeld"))
                    details.Children.Add(Paragraph("サーバーに接続して、この PC のロックの解放を試みます。" +
                        (check.Flag("unencrypted") ? "通信は暗号化されません。" : "")));
                if (!await ConfirmLive("取り込みをやめますか？", details, "取り込みをやめる") || !Current()) return;
                var stopped = await SendSyncCommand(new JsonObject
                {
                    ["op"] = "syncWork", ["action"] = "onboardAbandon", ["id"] = project.Id,
                    ["revision"] = revision, ["confirmed"] = true
                }, "取り込みを取りやめています…");
                if (!Current()) return;
                if (!stopped.Flag("abandoned")) throw new InvalidOperationException("取り込みの状態を確認してください。");
                await Present("取り込みをやめました", Paragraph(stopped.Flag("lockHeld")
                    ? "ロックの解放を確認できませんでした。サーバーと接続状態を確認してください。"
                    : "ファイルとリポジトリは削除していません。「続きから取り込む」で再開できます。"));
                if (Current()) await UpdateProjects(await Request("projects"));
                return;
            }
        }
        else if (!await ConfirmLive("初回送信の内容を確認しますか？",
            new ScrollViewer { Content = options, MaxHeight = Math.Clamp(ActualHeight - 235, 180, 490) },
            "サーバーに問い合わせる") || !Current()) return;
        var report = await SendSyncCommand(new JsonObject
        {
            ["op"] = "syncWork", ["action"] = "onboardPlan", ["id"] = project.Id,
            ["revision"] = revision, ["confirmed"] = true, ["inPlace"] = check.Flag("inPlace") && original.IsChecked == true
        }, "初回送信の対象を確認しています…");
        if (Current()) await ShowSyncIntake(project, report);
    }

    private const string BackupHint = "試験的な機能です。Unity を閉じ、事前に ALCOM や VCC でバックアップを取ってください。自動バックアップは行いません。";

    private static void AddRetryDetails(StackPanel body, JsonElement report)
    {
        body.Children.Add(InspectorNote(report.Flag("retryInPlace") ? "前回と同じ元のプロジェクトで再開します。" : "前回作成したコピーで再開します。"));
        if (report.Flag("fixedName")) body.Children.Add(InspectorNote("前回作成したリポジトリを使います。名前は変更できません。"));
        if (report.Flag("lockHeld")) body.Children.Add(InspectorNote("前回のロックが残っている可能性があります。"));
        var files = report.Rows("remaining");
        if (files.Length > 0) body.Children.Add(InspectorNote("作成・変更済み　" + string.Join("、", files.Select(f => f.GetString()))));
    }

    private static string IntakeMode(string mode) => mode switch
    {
        "copy" => "コピーを作って同期する場合",
        "in-place" => "この場所で同期を始める場合",
        "retry" => "続きから取り込む",
        _ => "登録したフォルダーを同期する場合"
    };

    private async Task ShowSyncIntake(UnityProject project, JsonElement report, bool sample = false)
    {
        var owner = Host;
        var location = route;
        bool Current() => IsLoaded && owner == client.Host && ReferenceEquals(location, route);
        string? editedDest = null;
        (string Name, bool InPlace, string[] Keys)? retry = null;
        string error = "";
        while (Current())
        {
            var plan = SyncFirstSend.Read(project.Id, report);
            if (!string.Equals(report.Text("source"), project.ProjectFolder, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("プロジェクトの場所が変わりました。読み直してください。");
            var body = new StackPanel { Spacing = 9 };
            var title = plan.Mode switch { "retry" => "再開…", "in-place" => "この場所で始める…", _ => "初回送信…" };
            var heading = plan.Mode == "retry" ? "再開の確認" : "初回送信の確認";
            var dialog = ResolutionDialog(sample ? heading + "見本" : heading, body, title);
            dialog.SecondaryButtonText = "もう一度確認";
            if (sample) body.Children.Add(InspectorNote("動作確認用の見本です。コピー作成、サーバーへの接続や送信は行いません。"));
            if (error.Length > 0)
                body.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Warning, Message = error });
            body.Children.Add(Paragraph(project.Name, 17));
            body.Children.Add(InspectorNote(BackupHint));
            body.Children.Add(Paragraph(plan.Server + "　" + plan.Username));
            if (report.Flag("unencrypted")) body.Children.Add(Paragraph("この接続は暗号化されていません。"));
            var repo = new TextBox { Header = "リポジトリ名", Text = retry?.Name ?? plan.RepoName, IsSpellCheckEnabled = false, IsReadOnly = plan.FixedName };
            body.Children.Add(repo);
            if (plan.Mode == "retry") AddRetryDetails(body, report);
            if (report.Flag("nameTaken") && !plan.FixedName)
            {
                body.Children.Add(Paragraph("同名のリポジトリがあります。新しい名前で再検査するか、同期画面からサーバーにあるプロジェクトを取得してください。"));
                if (plan.AlternativeName.Length > 0)
                    body.Children.Add(LiveButton("候補を使う　" + plan.AlternativeName, () => repo.Text = plan.AlternativeName));
            }
            bool useOriginal = retry?.InPlace ?? plan.Mode == "in-place";
            var original = new RadioButton { Content = "この場所で同期を始める", IsChecked = useOriginal };
            var copy = new RadioButton { Content = "元のフォルダーを残してコピーを同期する", IsChecked = !useOriginal };
            if (plan.CanSwitch)
            {
                body.Children.Add(copy);
                body.Children.Add(original);
            }
            else body.Children.Add(Paragraph(IntakeMode(plan.Mode)));
            body.Children.Add(InspectorNote(project.ProjectFolder));
            var dest = new TextBox { Header = "コピー先", Text = editedDest ?? plan.SuggestedDest, IsSpellCheckEnabled = false };
            bool choosing = false;
            var browse = LiveButton("コピー先を選ぶ…", async () =>
            {
                if (choosing) return;
                choosing = true;
                try
                {
                    var folder = await PickImportPath(true);
                    if (folder != null && dest.IsLoaded && Current()) dest.Text = folder;
                }
                catch (Exception) { dest.Header = "コピー先を選べません。パスを入力してください。"; }
                finally { choosing = false; }
            });
            body.Children.Add(dest);
            body.Children.Add(browse);
            var changed = Paragraph("変更を反映するには「もう一度確認」でサーバーに問い合わせてください。");
            body.Children.Add(changed);
            body.Children.Add(InspectorHeading($"対象　{report.Number("files"):N0} ファイル　{TrialCopyReview.FormatBytes(report.Number("bytes"))}"));
            body.Children.Add(InspectorNote($"うち Git LFS　{report.Number("lfsFiles"):N0} ファイル　{TrialCopyReview.FormatBytes(report.Number("lfsBytes"))}"));
            if (!report.Flag("serverOk")) body.Children.Add(Paragraph("サーバーの確認が完了していません。"));
            if (report.Flag("rootMismatch")) body.Children.Add(Paragraph("接続先とサーバーのアドレス設定が一致しないため、送信できません。"));
            body.Children.Add(InspectorHeading($"要対応 {report.Number("blockCount"):N0} 件　注意 {report.Number("warningCount"):N0} 件"));
            foreach (var issue in report.Rows("issues"))
                body.Children.Add(Paragraph($"{(issue.Flag("blocking") ? "要対応" : "注意")}　{issue.Text("title")}　{issue.Number("count"):N0} 件", 13));
            if (report.Flag("choicesTruncated")) body.Children.Add(Paragraph("選択肢が多いため一部を表示しています。件数を減らして再検査するか、通常版で確認してください。"));
            var selected = (retry?.Keys ?? plan.Selected).ToHashSet(StringComparer.Ordinal);
            retry = null;
            bool InPlace() => original.IsChecked == true;
            void Validate()
            {
                bool different = plan.Changed(repo.Text, InPlace(), selected);
                bool copying = (plan.Mode is "copy" or "in-place") && !InPlace();
                dest.Visibility = browse.Visibility = copying ? Visibility.Visible : Visibility.Collapsed;
                changed.Visibility = different ? Visibility.Visible : Visibility.Collapsed;
                dialog.IsPrimaryButtonEnabled = !different && plan.CanSend && (!copying || dest.Text.Trim().Length > 0);
                dialog.IsSecondaryButtonEnabled = !sample && repo.Text.Trim().Length > 0;
            }
            var choices = report.Rows("choices");
            if (choices.Length > 0)
            {
                body.Children.Add(InspectorHeading("初回送信で書き足す設定"));
                body.Children.Add(InspectorNote("選択後に「もう一度確認」を押してください。検査中はファイルを書き換えません。"));
                foreach (var item in choices)
                {
                    string key = item.Text("key");
                    var option = new CheckBox { Content = Paragraph(item.Text("label"), 13), IsChecked = selected.Contains(key) };
                    option.Click += (_, _) =>
                    {
                        if (option.IsChecked == true) selected.Add(key);
                        else selected.Remove(key);
                        Validate();
                    };
                    body.Children.Add(option);
                }
            }
            var writes = report.Rows("writes");
            if (writes.Length > 0)
            {
                body.Children.Add(InspectorHeading(plan.Mode == "copy" ? "コピーに反映する内容" : "このフォルダーに反映する内容"));
                foreach (var write in writes) body.Children.Add(Paragraph(write.GetString() ?? "", 13));
            }
            repo.TextChanged += (_, _) => Validate();
            dest.TextChanged += (_, _) => Validate();
            original.Checked += (_, _) => Validate();
            original.Unchecked += (_, _) => Validate();
            copy.Checked += (_, _) => Validate();
            Validate();
            var result = await dialog.ShowAsync();
            if (!Current() || result == ContentDialogResult.None || choosing) return;
            string destination = dest.Text.Trim();
            editedDest = destination == plan.SuggestedDest ? null : destination;
            error = "";
            if (result == ContentDialogResult.Secondary)
            {
                if (sample) return;
                try
                {
                    report = await SendSyncCommand(plan.Recheck(repo.Text, InPlace(), selected),
                        "選択した内容で初回送信の対象を確認しています…");
                }
                catch (InvalidOperationException ex)
                {
                    retry = (repo.Text, InPlace(), selected.ToArray());
                    error = ex.Message;
                }
                continue;
            }
            if (plan.Changed(repo.Text, InPlace(), selected) || !plan.CanSend) continue;
            var summary = SendSummary(project, plan, report, destination);
            if (sample)
            {
                await Present("送信前の確認見本", summary);
                continue;
            }
            JsonElement confirmation;
            try { confirmation = await owner.Send(plan.Prepare(destination)); }
            catch (InvalidOperationException ex) { error = ex.Message; continue; }
            if (!Current()) return;
            var request = plan.Apply(confirmation, destination);
            if (!await ConfirmLive("この内容で初回送信しますか？",
                new ScrollViewer { Content = summary, MaxHeight = Math.Clamp(ActualHeight - 235, 180, 485) },
                plan.Mode switch { "copy" => "コピーして送信", "retry" => "送信を再開", _ => "初回送信" }) || !Current()) continue;
            var response = await SendSyncCommand(request, "初回送信を実行しています…");
            if (!Current()) return;
            await ShowFirstSendResult(response, plan.Mode == "copy" ? destination : project.ProjectFolder, plan.Mode);
            if (Current()) await UpdateProjects(await Request("projects"));
            return;
        }
    }

    private static StackPanel SendSummary(UnityProject project, SyncFirstSend plan, JsonElement report, string dest)
    {
        var summary = new StackPanel { Spacing = 8 };
        summary.Children.Add(Paragraph(project.Name, 17));
        summary.Children.Add(InspectorNote(BackupHint));
        summary.Children.Add(Paragraph(plan.Server + "\n" + plan.Username + "/" + plan.RepoName));
        string target = plan.FixedName ? "前回作成した非公開リポジトリに、" : "非公開リポジトリを作成し、";
        summary.Children.Add(Paragraph(target + $"{report.Number("files"):N0} ファイル（{TrialCopyReview.FormatBytes(report.Number("bytes"))}）を送信します。"));
        if (report.Flag("unencrypted")) summary.Children.Add(Paragraph("認証情報とファイルの通信は暗号化されません。"));
        if (plan.Mode == "copy")
        {
            summary.Children.Add(Paragraph("コピー先　" + dest));
            summary.Children.Add(Paragraph("元のフォルダーは変更しません。今後はコピー先を同期します。"));
        }
        else
        {
            summary.Children.Add(Paragraph(project.ProjectFolder));
            summary.Children.Add(Paragraph("このフォルダーに Git の履歴、除外・LFS の設定と同期用の記録を追加します。コピーは作成しません。"));
        }
        foreach (var choice in report.Rows("choices").Where(c => c.Flag("selected")))
            summary.Children.Add(Paragraph("・" + choice.Text("label"), 13));
        summary.Children.Add(InspectorNote("完了すると通常版と共有する同期設定がオンになります。処理中はアプリを閉じないでください。"));
        return summary;
    }

    private async Task ShowFirstSendResult(JsonElement response, string folder, string mode)
    {
        string status = response.Text("status");
        var result = new StackPanel { Spacing = 8 };
        result.Children.Add(Paragraph(status switch
        {
            "done" when response.Flag("enabled") => "初回送信が完了し、このプロジェクトの同期設定がオンになりました。自動同期は停止中です。",
            "done" => "送信は完了しました。同期設定をオンにできたか、通常版で確認してください。",
            "partial" => "送信が途中で止まりました。作成したファイルやサーバーの内容は残っています。下のフォルダーをプロジェクト一覧で選び、同期画面の「続きから取り込む」で確認してください。",
            "name-taken" => "サーバーに同じ名前のリポジトリがあります。別の名前で確認してください。",
            _ => "送信の完了を確認できません。再送する前に、保存先とサーバーに作成された内容を確認してください。"
        }));
        result.Children.Add(Paragraph(folder));
        if (status == "done" && mode == "copy")
            result.Children.Add(InspectorNote("今後はこちらのコピーを ALCOM の「既存のプロジェクトを追加」で登録して使ってください。"));
        if (response.Number("warnings") > 0)
            result.Children.Add(Paragraph("サーバー側の main ブランチの保護設定とプロジェクトの同期状態を確認してください。"));
        await Present("初回送信の結果", result);
    }

#if LIBMANOR_TRIAL_SMOKE
    private static JsonElement SampleIntake(UnityProject project, bool resume = false)
    {
        var sample = new JsonObject
        {
            ["id"] = project.Id, ["revision"] = new string('a', 32), ["source"] = project.ProjectFolder,
            ["server"] = "https://sync.example.invalid/", ["username"] = "sample", ["mode"] = "copy",
            ["suggestedDest"] = @"D:\Sample\Copy", ["repoName"] = "SyncSample", ["canRun"] = true,
            ["canSwitch"] = true, ["nameTaken"] = false, ["serverOk"] = true, ["blockCount"] = 0,
            ["warningCount"] = 1, ["choicesTruncated"] = false, ["files"] = 345, ["bytes"] = 52428800,
            ["lfsFiles"] = 12, ["lfsBytes"] = 31457280,
            ["choices"] = new JsonArray(new JsonObject { ["key"] = "sample", ["selected"] = false, ["label"] = "Assets/Hat.obj を LFS で送る" }),
            ["issues"] = new JsonArray(new JsonObject { ["blocking"] = false, ["title"] = "LFS 対象外のファイルがあります", ["count"] = 1 })
        };
        if (resume)
        {
            sample["mode"] = "retry";
            sample["canSwitch"] = false;
            sample["suggestedDest"] = "";
            sample["fixedName"] = true;
            sample["abandoned"] = false;
            sample["lockHeld"] = true;
            sample["retryInPlace"] = true;
            sample["remaining"] = new JsonArray(".git", ".gitignore（追記）");
        }
        using var data = JsonDocument.Parse(sample.ToJsonString());
        return data.RootElement.Clone();
    }
#endif
}
