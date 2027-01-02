using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class RecoveryView
    {
        private static string DisplayPath(string path) =>
            path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase) ? @"\\" + path[8..] :
            path.StartsWith(@"\\?\", StringComparison.Ordinal) ? path[4..] : path;

        private static bool SamePath(string left, string right)
        {
            static string Key(string path) => DisplayPath(path).Replace('/', '\\').TrimEnd('\\');
            return left != "" && right != "" && string.Equals(Key(left), Key(right), StringComparison.OrdinalIgnoreCase);
        }

        private void BuildDestination()
        {
            const string label = "救出先の新規フォルダー";
            rescue.Children.Add(InspectorHeading(label, 17));
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(destination, label);
            var browse = Work("親フォルダーを選択…", "救出先を選択しています", PickDestination);
            browse.VerticalAlignment = VerticalAlignment.Bottom;
            rescue.Children.Add(LibraryPages.Band(destination, browse, 510));
            protection.Children.Add(selectedPath);
            protection.Children.Add(InspectorNote("プロジェクトを移動した場合や保護情報が失われた場合は、現在の場所を指定して保護してください。"));
            protection.Children.Add(Work("元のプロジェクトを指定して保護…", "元のプロジェクトを確認しています", () => ConfirmInput(false)));
            protection.Children.Add(ImportDivider());
            protection.Children.Add(InspectorNote("元のプロジェクトを失ったときだけ、上で指定した新しいパスに救出先を限定できます。"));
            protection.Children.Add(Work("この新規パスだけ許可…", "限定救出の設定を確認しています", () => ConfirmInput(true)));
            rescue.Children.Add(protectionDetails);
        }

        private async Task PickDestination()
        {
            if (await page.PickImportPath(true) is { Length: > 0 } parent && Active)
                destination.Text = Path.Combine(LocalImportPath(parent), $"LibManor-救出-{DateTime.Now:yyyyMMdd-HHmmss}");
        }

        private async Task<bool> Confirm(string title, FrameworkElement content, string accept, bool allowed = true)
        {
            if (!Active) return false;
            var scroll = new ScrollViewer { Content = content, MaxHeight = Math.Clamp(page.ActualHeight - 245, 175, 445) };
            var dialog = page.Prompt(title, scroll, accept, true);
            dialog.IsPrimaryButtonEnabled = allowed;
            return await dialog.ShowAsync() == ContentDialogResult.Primary && Active && allowed;
        }

        private async Task ConfirmInput(bool limited)
        {
            string path;
            if (limited)
            {
                if (string.IsNullOrWhiteSpace(destination.Text)) await PickDestination();
                if (string.IsNullOrWhiteSpace(destination.Text)) return;
                path = LocalImportPath(destination.Text);
            }
            else
            {
                if (await page.PickImportPath(true) is not { Length: > 0 } source) return;
                path = LocalImportPath(source);
            }
            string title = limited ? "救出先をこの新規パスに限定しますか？" : "元のプロジェクトを保護しますか？";
            string explanation = limited
                ? "元のプロジェクトが消失した場合のみ続けてください。次の新規フォルダーだけを救出先に設定します。既存の Unity プロジェクト内には救出できません。"
                : "次のフォルダーを元のプロジェクトとして保護し、この中への復元を禁止します。プロジェクトの登録や自動記録は開始しません。";
            var details = Paragraph($"{StoreName}\n{DisplayPath(selected.Text("storePath"))}\n\n{explanation}\n\n{path}\n\n破損した保護情報は退避します。過去の移動先はすべて確認できない場合があります。");
            if (!await Confirm(title, details, limited ? "この新規パスだけ許可" : "指定して保護")) return;
            var input = limited ? new JsonObject { ["rescueOnly"] = path } : new JsonObject { ["source"] = path };
            input["confirmed"] = true;
            await Send("confirmInput", input);
            await LoadStores();
            Notify(limited ? "救出先を限定しました" : "元のプロジェクトを保護しました", "取り出したい世代の「別フォルダへの復元を計画」を選んでください。");
        }

        private static long? Amount(JsonElement data, string name) =>
            data.TryGetProperty(name, out var item) && item.ValueKind == JsonValueKind.Number &&
            item.TryGetInt64(out var value) && value >= 0 ? value : null;

        private async Task Plan(JsonElement point)
        {
            if (string.IsNullOrWhiteSpace(destination.Text)) await PickDestination();
            if (string.IsNullOrWhiteSpace(destination.Text)) return;
            string target = LocalImportPath(destination.Text);
            string id = point.Text("pointId"), store = StoreId;
            var plan = await Send("plan", new JsonObject { ["pointId"] = id, ["destination"] = target });
            string path = plan.Text("destination"), export = plan.Text("exportId");
            long? free = Amount(plan, "destinationFreeBytes");
            if (store != StoreId || !SamePath(selected.Text("storePath"), plan.Text("storePath")) ||
                plan.Text("pointId") != id || export == "" || !SamePath(target, path) ||
                Amount(plan, "requiredBytes") is not long required || Amount(plan, "missingCount") is not long missing)
                throw new InvalidOperationException("選択した履歴と復元計画を照合できません。一覧を更新してください。");

            var details = new StackPanel { Spacing = 8 };
            details.Children.Add(InspectorHeading(StoreName + "　" + Description(point)));
            details.Children.Add(Paragraph("救出先\n" + path));
            details.Children.Add(Paragraph($"必要容量　{FormatSize(required)}　空き容量　{(free is long n ? FormatSize(n) : "未確認")}"));
            if (required > free) details.Children.Add(Paragraph("空き容量が足りません。別のドライブを指定してください。"));
            details.Children.Add(Paragraph(missing > 0 ? $"破損・不足が {missing:N0} 件あるため復元できません。別の世代を選んでください。" : "ファイルの欠損はありません。"));
            details.Children.Add(InspectorNote("復元範囲　" + plan.Text("restoreScope")));
            var excluded = plan.Rows("excludedItems").Select(item => item.GetString());
            details.Children.Add(InspectorNote("除外　" + string.Join(" / ", excluded)));
            foreach (var note in plan.Rows("dependencyNotes")) details.Children.Add(InspectorNote(note.GetString() ?? ""));
            details.Children.Add(Paragraph("元のプロジェクトと本体データベースは変更しません。プロジェクト一覧への自動登録、VPM パッケージの取得、Unity の起動は行いません。"));
            if (!await Confirm("復元計画を確認", details, "この内容で救出", missing == 0 && !(required > free))) return;
            // This confirmation is valid only for the plan just displayed.
            if (StoreId != store || !SamePath(LocalImportPath(destination.Text), path))
                throw new InvalidOperationException("履歴または救出先が変更されました。もう一度復元計画を確認してください。");
            await Export("export", export, path, id);
        }

        private void Pending(JsonElement output)
        {
            var point = points.FirstOrDefault(p => p.Text("pointId") == output.Text("pointId"));
            string label = point.ValueKind == JsonValueKind.Object ? Description(point) : "時点　" + output.Text("pointId");
            string path = DisplayPath(output.Text("destination")), export = output.Text("exportId");
            var info = new StackPanel { Spacing = 4 };
            info.Children.Add(InspectorHeading(label));
            info.Children.Add(Paragraph(path, 13));
            var resume = Work("続きから復元…", "中断中の復元を確認しています", async () =>
            {
                if (!await Confirm("中断した復元を再開しますか？",
                    Paragraph($"{StoreName}\n{label}\n\n救出先\n{path}\n\n元のプロジェクトは変更しません。救出先を Unity で開いている場合は閉じてください。"), "復元を再開")) return;
                await Export("resume", export, LocalImportPath(path));
            });
            var discard = Work("取り消す…", "中断中の復元を取り消しています", async () =>
            {
                if (!await Confirm("中断中の復元を取り消しますか？",
                    Paragraph($"{StoreName}\n{label}\n\n救出先\n{path}\n\nこの復元の作業データを破棄します。続きから復元できなくなります。保存した履歴は残ります。"), "作業データを破棄")) return;
                await Send("cancelExport", new JsonObject
                {
                    ["exportId"] = export, ["destination"] = LocalImportPath(path), ["confirmed"] = true
                });
                await LoadPoints(false);
                Notify("中断中の復元を取り消しました");
            });
            resume.IsEnabled = discard.IsEnabled = export != "" && Path.IsPathFullyQualified(path);
            var actions = new CommandStrip { Spacing = 6 };
            actions.Children.Add(resume);
            actions.Children.Add(discard);
            timeline.Children.Add(LibraryPages.Band(info, actions, 630));
        }

        private async Task Export(string action, string export, string path, string? pointId = null)
        {
            var key = Guid.NewGuid().ToString("N");
            var args = new JsonObject
            {
                ["exportId"] = export, ["destination"] = path, ["jobKey"] = key, ["confirmed"] = true
            };
            if (pointId != null) args["pointId"] = pointId;
            BusyText("別フォルダーへ救出しています");
            var prompt = new Flyout();
            var panel = new StackPanel { Spacing = 8, MaxWidth = 280 };
            panel.Children.Add(Paragraph("救出を中断しますか？　中断した復元は一覧から確認できます。"));
            var pause = new Button { Content = "中断する" };
            var go = new Button { Content = "続ける" };
            panel.Children.Add(LibraryPages.Strip(go, pause));
            prompt.Content = panel;
            stop.Flyout = prompt;
            stop.Content = "処理を中断…";
            stop.IsEnabled = true;
            stop.Visibility = Visibility.Visible;
            var request = Send(action, args);
            go.Click += (_, _) => prompt.Hide();
            pause.Click += (_, _) =>
            {
                prompt.Hide();
                if (!Active || request.IsCompleted || !stop.IsEnabled) return;
                stop.IsEnabled = false;
                stop.Content = "中断しています…";
                recoveryHost.CancelHistory(key);
            };
            JsonElement result;
            try { result = await request; }
            catch (Exception failure)
            {
                // A failed or paused export may already have resumable output.
                if (Active)
                {
                    stop.Visibility = Visibility.Collapsed;
                    try { await LoadPoints(false); }
                    catch (Exception)
                    {
                        throw new InvalidOperationException(failure.Message + "\n中断した復元を確認できません。一覧を更新してください。", failure);
                    }
                }
                throw;
            }
            finally
            {
                prompt.Hide();
                stop.Flyout = null;
                stop.Visibility = Visibility.Collapsed;
            }
            if (!SamePath(result.Text("destination"), path))
                throw new InvalidOperationException("救出先を照合できません。再実行する前に出力先のフォルダーと履歴を確認してください。");
            destination.Text = "";
            string message = path;
            if (result.Text("vpmNotice") is { Length: > 0 } note) message += "\n" + note;
            try { await LoadPoints(false); }
            catch (Exception)
            {
                Notify("救出は完了しましたが、履歴を更新できませんでした", message + "\n一覧を更新してください。", InfoBarSeverity.Warning);
                return;
            }
            Notify("別フォルダーへ救出しました", message);
        }
    }
}
