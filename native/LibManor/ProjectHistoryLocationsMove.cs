using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // The user approves a list of store identities, not just project names.
    // A store is copied, verified and switched by one host request at a time.
    private async Task<bool> MoveHistoryDialog(DesktopHost host, HistoryLocation location,
        IReadOnlyList<HistoryMove> candidates, bool changing, bool individual, Func<bool> current,
        int unavailable = 0, bool enabled = true)
    {
        string Destination(HistoryMove item) => Path.Combine(location.Root, Path.GetFileName(item.Store));
        string title = individual ? "バックアップ先を変更" : changing ? "既定のバックアップ先を変更" : "既存の履歴をまとめて移動";
        var body = new StackPanel { Spacing = 9, MinWidth = Math.Clamp(ActualWidth - 110, 265, 425) };
        var scroll = new ScrollViewer { Content = body, MaxHeight = Math.Clamp(ActualHeight - 250, 180, 480) };
        var dialog = Prompt(title, scroll, "移動する", true);
        var selected = new HashSet<HistoryMove>();
        var explanation = Paragraph("");
        var counts = InspectorHeading("");
        var all = new Button();
        var boxes = new List<CheckBox>();
        bool selecting = false, running = false, attempted = false;
        void Refresh()
        {
            if (selecting) return;
            counts.Text = (changing ? "既存の履歴も移動しますか？" : "移動するプロジェクト") + $"　{selected.Count:N0} / {candidates.Count:N0} 件";
            all.Content = selected.Count == candidates.Count ? "選択を解除" : "すべて選択";
            dialog.PrimaryButtonText = individual ? "この場所に移動" :
                selected.Count > 0 ? (changing ? "変更して " : "") + $"{selected.Count:N0} 件を移動" :
                changing ? "既定のみ変更" : "移動する";
            dialog.IsPrimaryButtonEnabled = changing || selected.Count > 0;
            explanation.Text = selected.Count > 0
                ? "Unity を閉じてください。改変履歴・作業中のバックアップ・画像をコピーして検証し、保存先を切り替えてから元の履歴フォルダーを削除します。Unity プロジェクト本体は移動しません。"
                : changing ? "選択しなければ既存の履歴は今の場所に残ります。" : "";
        }

        if (individual)
        {
            var item = candidates.Single();
            selected.Add(item);
            body.Children.Add(InspectorHeading(item.Name, 16));
            body.Children.Add(Paragraph("現在のバックアップ先\n" + item.Store));
            body.Children.Add(Paragraph("移動後のバックアップ先\n" + HistoryPath(Destination(item))));
            body.Children.Add(InspectorNote("このプロジェクトの履歴だけを移動します。既定のバックアップ先は変更しません。"));
        }
        else
        {
            body.Children.Add(Paragraph((changing ? "変更後の既定のバックアップ先" : "既定のバックアップ先") + "\n" + HistoryPath(location.Root)));
            if (!enabled) body.Children.Add(InspectorNote("記録がオフのため、既定先だけを変更します。"));
            else if (candidates.Count == 0) body.Children.Add(InspectorNote("この場所に移動できる履歴はありません。"));
            else
            {
                body.Children.Add(LibraryPages.Band(counts, all, 360));
                body.Children.Add(InspectorNote("個別の保存先を使っている履歴も「すべて選択」に含まれます。"));
                var list = new StackPanel { Spacing = 6 };
                foreach (var item in candidates)
                {
                    var label = new StackPanel { Spacing = 3 };
                    label.Children.Add(InspectorHeading(item.Name + (item.State == "paused" ? "　一時停止中" : "")));
                    label.Children.Add(InspectorNote(item.Store));
                    var box = new CheckBox
                    {
                        Content = label, IsChecked = false, HorizontalAlignment = HorizontalAlignment.Stretch,
                        HorizontalContentAlignment = HorizontalAlignment.Stretch
                    };
                    AutomationProperties.SetName(box, item.Name + "　" + item.Store);
                    box.Checked += (_, _) => { selected.Add(item); Refresh(); };
                    box.Unchecked += (_, _) => { selected.Remove(item); Refresh(); };
                    boxes.Add(box);
                    list.Children.Add(box);
                }
                all.Click += (_, _) =>
                {
                    selecting = true;
                    bool check = selected.Count != candidates.Count;
                    foreach (var box in boxes) box.IsChecked = check;
                    selecting = false;
                    Refresh();
                };
                body.Children.Add(new ScrollViewer { Content = list, MaxHeight = Math.Clamp(ActualHeight * .27, 110, 240) });
            }
            if (unavailable > 0)
                body.Children.Add(InspectorNote($"初回保存中や再紐付け待ちなど、確認が必要な {unavailable:N0} 件は対象外です。"));
        }
        body.Children.Add(explanation);
        Refresh();

        dialog.Closing += (_, args) => { if (running) args.Cancel = true; };
        dialog.PrimaryButtonClick += async (_, args) =>
        {
            args.Cancel = true;
            if (running || attempted || !current() || client.Host != host) return;
            var targets = candidates.Where(selected.Contains).ToArray();
            if (!changing && targets.Length == 0) return;
            running = attempted = true;
            dialog.IsPrimaryButtonEnabled = false;
            dialog.PrimaryButtonText = dialog.CloseButtonText = "";
            dialog.Title = changing ? "既定の保存先を設定中" : "履歴を移動中";
            body.Children.Clear();
            var step = Paragraph(changing ? "保存先を設定しています…" : "移動先を確認しています…");
            var progress = new ProgressBar { Maximum = Math.Max(1, targets.Length), IsIndeterminate = changing };
            var report = new StackPanel { Spacing = 7 };
            int started = 0, moved = 0;
            bool stop = false;
            var halt = new Button { Content = "この項目の後で停止" };
            halt.Click += (_, _) =>
            {
                stop = true;
                halt.IsEnabled = false;
                halt.Content = "停止しています…";
            };
            body.Children.Add(step);
            body.Children.Add(progress);
            if (targets.Length > 1) body.Children.Add(halt);
            scroll.ChangeView(null, 0, null, true);
            try
            {
                if (changing)
                {
                    // Never start copying if the requested default was not committed.
                    var saved = await host.Send(new JsonObject
                    {
                        ["op"] = "historyWork", ["action"] = "setDefaultRoot",
                        ["parent"] = location.Parent, ["confirmed"] = true
                    });
                    if (!SameHistoryPath(saved.Text("historyRoot"), location.Root))
                        throw new InvalidOperationException("変更後の既定先を照合できません。設定を読み直してください。");
                    report.Children.Add(Paragraph("既定の保存先を変更しました。\n" + HistoryPath(saved.Text("historyRoot"))));
                }
                else if (location.Parent == null)
                {
                    var latest = await host.Send(new JsonObject { ["op"] = "historyWork", ["action"] = "settings" });
                    if (!SameHistoryPath(latest.Text("historyRoot"), location.Root))
                        throw new InvalidOperationException("既定の保存先が変わりました。移動先を確認し直してください。");
                }
                dialog.Title = "履歴を移動中";
                progress.IsIndeterminate = false;
                foreach (var item in targets)
                {
                    if (stop || !current() || client.Host != host) break;
                    started++;
                    step.Text = $"{started:N0} / {targets.Length:N0} 件　{item.Name} を移動中…";
                    halt.Visibility = started < targets.Length ? Visibility.Visible : Visibility.Collapsed;
                    var request = new JsonObject
                    {
                        ["op"] = "historyWork", ["action"] = "moveStore", ["id"] = item.Id,
                        ["expectedLocation"] = item.Key, ["confirmed"] = true
                    };
                    if (location.Parent != null) request["parent"] = location.Parent;
                    try
                    {
                        var result = await host.Send(request);
                        string path = result.Text("newStorePath");
                        if (!SameHistoryPath(result.Text("oldStorePath"), item.Store) || !SameHistoryPath(path, Destination(item)))
                        {
                            report.Children.Add(Paragraph(item.Name + " の移動結果を照合できません。再実行の前に保存先を確認してください。"));
                            break;
                        }
                        moved++;
                        report.Children.Add(InspectorHeading(item.Name + "　移動済み"));
                        report.Children.Add(Paragraph(HistoryPath(path), 13));
                        report.Children.Add(InspectorNote($"復元点 {result.Number("verifiedPoints"):N0} 件と画像 {result.Number("verifiedVisualBlobs"):N0} 件を検証済みです。"));
                        if (result.Text("warning") is { Length: > 0 } warning)
                            report.Children.Add(Paragraph("注意　" + warning));
                    }
                    catch (InvalidOperationException error)
                    {
                        report.Children.Add(Paragraph($"{item.Name} を移動できませんでした。\n{error.Message}"));
                    }
                    progress.Value = started;
                }
            }
            catch (Exception error)
            {
                report.Children.Add(Paragraph(error is InvalidOperationException ? error.Message :
                    "処理を続けられませんでした。再実行の前に保存先を確認してください。"));
            }
            finally
            {
                running = false;
                dialog.Title = targets.Length == 0 ? "バックアップ先の変更結果" : "履歴の移動結果";
                body.Children.Clear();
                if (targets.Length > 0) body.Children.Add(InspectorHeading($"{targets.Length:N0} 件中 {moved:N0} 件を移動しました。"));
                if (started < targets.Length) body.Children.Add(Paragraph($"残り {targets.Length - started:N0} 件は移動を開始していません。"));
                body.Children.Add(report);
                scroll.ChangeView(null, 0, null, true);
                dialog.CloseButtonText = "閉じる";
            }
        };
        if (Notice.Severity == InfoBarSeverity.Informational) Notice.IsOpen = false;
        await dialog.ShowAsync();
        return attempted;
    }
}
