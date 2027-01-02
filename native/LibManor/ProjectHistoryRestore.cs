using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        private ScrollViewer Scroll(UIElement content) => new()
        {
            Content = content, MaxHeight = Math.Clamp(page.ActualHeight - 240, 185, 455)
        };

        private async Task<string?> Destination(JsonElement point, string initial, string error,
            HistoryVisualDisplay.RestorePair? photos)
        {
            var body = new StackPanel { Spacing = 8, MinWidth = Math.Clamp(page.ActualWidth - 120, 280, photos == null ? 420 : 650) };
            if (photos != null) body.Children.Add(RestoreHeader(photos, point));
            body.Children.Add(InspectorHeading($"{project.Name}　世代 {point.Number("generation")}　{HistoryTime(point.Text("capturedAt"))}"));
            if (point.Text("reason") == "working_backup")
                body.Children.Add(Paragraph("作業中のバックアップから、記録時のプロジェクト全体を復元します。"));
            if (point.Text("reason") == "unsaved_material")
                body.Children.Add(Paragraph("記録時のマテリアルの編集内容が入ります。未保存のシーンや Prefab の変更は含まれません。"));
            body.Children.Add(Paragraph("元のプロジェクトをそのまま残し、新しいフォルダーへ復元します。まだ存在しないフォルダーの絶対パスを指定してください。"));
            var input = new TextBox { Header = "復元先", Text = initial, PlaceholderText = @"D:\復元先\Project-復元" };
            var note = InspectorNote(error);
            var dialog = page.Prompt("別フォルダへ復元", Scroll(body), "復元計画を確認", true);
            if (photos != null) dialog.Resources["ContentDialogMaxWidth"] = 740d;
            dialog.IsPrimaryButtonEnabled = initial.Trim().Length > 0;
            input.TextChanged += (_, _) => dialog.IsPrimaryButtonEnabled = !string.IsNullOrWhiteSpace(input.Text);
            var browse = new Button { Content = "親フォルダーを選ぶ…" };
            browse.Click += async (_, _) =>
            {
                browse.IsEnabled = false;
                try
                {
                    if (await page.PickImportPath(true) is { Length: > 0 } parent)
                        input.Text = Path.Combine(parent, $"{project.Name}-復元-世代{point.Number("generation")}");
                }
                catch (Exception)
                {
                    note.Text = "フォルダーを選べませんでした。復元先を直接入力してください。";
                    note.Visibility = Visibility.Visible;
                }
                finally { browse.IsEnabled = true; }
            };
            browse.VerticalAlignment = VerticalAlignment.Bottom;
            body.Children.Add(LibraryPages.Band(input, browse, 440));
            note.Visibility = error.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
            body.Children.Add(note);
            if (await dialog.ShowAsync() != ContentDialogResult.Primary) return null;
            return input.Text.Trim().Trim('"');
        }

        private async Task Restore(JsonElement point, JsonElement? selectedPhoto = null)
        {
            var photos = HistoryVisualDisplay.RestorePhotos(historyPhotos, point.Text("pointId"), photoAvatar, selectedPhoto);
            string initial = "", error = "";
            while (Active)
            {
                string? input = await Destination(point, initial, error, photos);
                if (input == null || !Active) return;
                initial = input;
                JsonElement plan;
                try
                {
                    plan = await Send("plan", new JsonObject
                    {
                        ["pointId"] = point.Text("pointId"), ["destination"] = LocalImportPath(input)
                    });
                }
                catch (InvalidOperationException ex)
                {
                    error = ex.Message;
                    continue;
                }
                if (!Active) return;
                string destination = plan.Text("destination");
                long? required = Bytes(plan, "requiredBytes"), free = Bytes(plan, "destinationFreeBytes");
                long? missing = Bytes(plan, "missingCount");
                if (plan.Text("pointId") != point.Text("pointId") || plan.Text("exportId") == "" ||
                    !Path.IsPathFullyQualified(destination) || missing == null || required == null)
                    throw new InvalidOperationException("復元計画を確認できません。履歴を読み直してください。");

                bool allowed = missing == 0 && !(required > free);
                var details = new StackPanel { Spacing = 8 };
                if (photos != null)
                {
                    details.MinWidth = Math.Clamp(page.ActualWidth - 120, 280, 650);
                    details.Children.Add(RestoreHeader(photos, point, missing));
                }
                details.Children.Add(InspectorHeading($"{project.Name}　世代 {point.Number("generation")}"));
                details.Children.Add(InspectorNote(HistoryTime(point.Text("capturedAt"))));
                details.Children.Add(Paragraph(missing == 0 ? "ファイルの欠損はありません。" : $"欠損・破損が {missing:N0} 件あるため復元できません。"));
                details.Children.Add(Paragraph("復元先　" + destination));
                details.Children.Add(Paragraph($"必要容量　{FormatSize(required.Value)}　空き容量　{(free is long n ? FormatSize(n) : "未確認")}"));
                if (required > free) details.Children.Add(Paragraph("空き容量が足りません。別のドライブを選んでください。"));
                details.Children.Add(InspectorNote("復元範囲　" + plan.Text("restoreScope")));
                details.Children.Add(InspectorNote("除外　" + Lines(plan, "excludedItems")));
                ShowDifferences(details, plan);
                ShowDependencies(details, plan, "復元する時点の VPM パッケージ", "dependencyStatus", "dependencyNotes");
                ShowDependencies(details, plan, "現在の作業フォルダーの VPM パッケージ", "workspaceDependencyStatus", "workspaceDependencyNotes");
                details.Children.Add(Paragraph("元のプロジェクトは変更しません。Unity やパッケージの動作は未確認です。復元先を初めて開くときに Library が再生成されます。"));
                var dialog = page.Prompt("復元計画を確認", Scroll(details), "この内容で別フォルダへ復元", true);
                if (photos != null) dialog.Resources["ContentDialogMaxWidth"] = 740d;
                dialog.SecondaryButtonText = "復元先を変更";
                dialog.IsPrimaryButtonEnabled = allowed;
                var answer = await dialog.ShowAsync();
                if (answer == ContentDialogResult.Secondary) { error = ""; continue; }
                if (answer != ContentDialogResult.Primary || !allowed) return;
                // Only the exact plan displayed in the confirmation may be exported.
                var done = await Job("export", new JsonObject
                {
                    ["pointId"] = plan.Text("pointId"), ["exportId"] = plan.Text("exportId"),
                    ["destination"] = destination, ["confirmed"] = true
                });
                Restored(destination, done.Text("vpmNotice"));
                return;
            }
        }

        private static void ShowDifferences(StackPanel body, JsonElement plan)
        {
            if (!plan.Flag("workspaceDiffAvailable"))
            {
                body.Children.Add(InspectorNote("現在の作業フォルダーとの差分は未確認です。"));
                return;
            }
            var diff = plan.Rows("workspaceDiff");
            if (diff.Length == 0)
            {
                body.Children.Add(InspectorNote("現在の作業フォルダーとファイル内容は同じです。"));
                return;
            }
            int Count(string kind) => diff.Count(row => row.Text("change") == kind);
            var list = new StackPanel { Spacing = 4 };
            list.Children.Add(Paragraph($"追加 {Count("added"):N0}　変更 {Count("changed"):N0}　削除 {Count("deleted"):N0}"));
            foreach (var row in diff.Take(100))
            {
                string label = row.Text("change") switch { "added" => "追加", "deleted" => "削除", _ => "変更" };
                list.Children.Add(InspectorNote($"{label}　{row.Text("path")}"));
            }
            if (diff.Length > 100) list.Children.Add(InspectorNote("先頭の 100 件を表示しています。"));
            body.Children.Add(SavedDetails($"現在の作業フォルダーとの差分　{diff.Length:N0} 件", list));
        }

        private static void ShowDependencies(StackPanel body, JsonElement plan, string label, string status, string notes)
        {
            string value = plan.Text(status) switch
            {
                "missing" => "不足またはバージョン違いあり", "ok" => "確認済み", _ => "未確認"
            };
            body.Children.Add(Paragraph(label + "　" + value));
            if (Lines(plan, notes, "\n") is { Length: > 0 } details) body.Children.Add(InspectorNote(details));
        }

        private async Task Resume(JsonElement pending)
        {
            string destination = pending.Text("destination");
            if (!await page.ConfirmLive("中断した復元を再開しますか？",
                $"「{project.Name}」の復元を続けます。\n\n復元先\n{destination}\n\n元のプロジェクトは変更しません。復元先を Unity で開いている場合は閉じてください。",
                "復元を再開")) return;
            var done = await Job("resume", new JsonObject
            {
                ["exportId"] = pending.Text("exportId"), ["destination"] = destination, ["confirmed"] = true
            });
            Restored(destination, done.ValueKind == JsonValueKind.String ? done.GetString() ?? "" : done.Text("vpmNotice"));
        }

        private async Task Discard(JsonElement pending)
        {
            string destination = pending.Text("destination");
            if (destination == "" || pending.Text("exportId") == "") return;
            if (!await page.ConfirmLive("中断した復元を取り消しますか？",
                $"復元先\n{destination}\n\nこの復元の作業データを破棄します。続きから再開できなくなります。元のプロジェクトと保存した履歴は残ります。",
                "作業データを破棄")) return;
            await Send("cancelExport", new JsonObject
            {
                ["exportId"] = pending.Text("exportId"), ["destination"] = destination, ["confirmed"] = true
            });
            page.LiveMessage("中断した復元を取り消しました。");
        }

        private async Task LoadRestoreTargets(StackPanel targets, int ticket)
        {
            try
            {
                var reply = await Send("restoreTargets");
                if (!Active || revision != ticket) return;
                foreach (var target in reply.Rows("targets"))
                {
                    string path = target.Text("destination");
                    string missing = Lines(target, "missingPackages", "\n");
                    if (path == "" || missing == "") continue;
                    targets.Children.Add(ImportDivider());
                    targets.Children.Add(LibraryPages.Band(InspectorHeading("復元先で不足しているパッケージ", 16),
                        page.LiveButton("パスをコピー", () => page.CopyLibraryText("復元先のパス", path)), 390));
                    var folder = InspectorNote(path);
                    folder.IsTextSelectionEnabled = true;
                    targets.Children.Add(folder);
                    var packages = Paragraph(missing);
                    packages.IsTextSelectionEnabled = true;
                    targets.Children.Add(packages);
                    if (target.Text("blockedReason") is { Length: > 0 } reason) targets.Children.Add(InspectorNote(reason));
                    else
                    {
                        targets.Children.Add(InspectorNote("復元先のパッケージを ALCOM または VCC で確認してください。"));
                        if (target.Flag("registrationFailed") && target.Text("editorVersion") != "" && target.Text("exportId") != "")
                            targets.Children.Add(Action("復元先を再登録…", () => RetryRegistration(target)));
                    }
                }
            }
            catch (Exception error)
            {
                if (!Active || revision != ticket) return;
                targets.Children.Add(InspectorNote(error is InvalidOperationException ? error.Message : "復元先を確認できません。読み直してください。"));
            }
            if (targets.Children.Count != 0) targets.Visibility = Visibility.Visible;
        }

        private async Task RetryRegistration(JsonElement target)
        {
            if (!await page.ConfirmLive("復元先を再登録しますか？",
                $"復元先\n{target.Text("destination")}\n\nアプリ内の復元記録を保存し直します。プロジェクトの変更やパッケージの取得は行いません。",
                "再登録")) return;
            await Send("retryRegistration", new JsonObject { ["exportId"] = target.Text("exportId"), ["confirmed"] = true });
            page.LiveMessage("復元先の記録を保存し直しました。");
        }

        private void Restored(string destination, string note)
        {
            lastRestore.Children.Clear();
            lastRestore.Children.Add(LibraryPages.Band(InspectorHeading("別フォルダへ復元しました", 16),
                page.LiveButton("パスをコピー", () => page.CopyLibraryText("復元先のパス", destination)), 315));
            var path = InspectorNote(destination);
            path.IsTextSelectionEnabled = true;
            lastRestore.Children.Add(path);
            if (note != "") lastRestore.Children.Add(Paragraph(note));
            lastRestore.Visibility = Visibility.Visible;
            page.LiveMessage($"「{project.Name}」を別フォルダへ復元しました。");
        }
    }
}
