using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task ShowSyncHistory(SyncReview target) => await new SyncHistoryView(this, target).Show();

    // Only one dialog or host call is active. A history read authorizes its own
    // page of commit IDs and invalidates every earlier restoration review.
    private sealed class SyncHistoryView(MainPage page, SyncReview target)
    {
        private const int PageSize = 20;
        private const string Moved = "読んでいる間に履歴が進んだため、最初から読み直しました。";
        private const string BeforeRestore = "戻す前に、未記録の変更を記録し、サーバーから変更を取り込んで未送信の記録を送ります。オフライン、ほかの PC が使用中、競合中、Unity が開いている場合は戻せません。";
        private const string AfterRestore = "戻した結果は新しい記録として残り、ほかの PC にも同期されます。履歴は書き換えず、戻す前の状態にもまた戻せます。Library など追跡していないフォルダーは変えません。";
        private const string SelectionNote = "ファイルと .meta は組で、フォルダーは中身と .meta ごと戻します。";

        private static string Short(string id) => id[..Math.Min(7, id.Length)];
        private static JsonElement Object(JsonElement data, string key) =>
            data.ValueKind == JsonValueKind.Object && data.TryGetProperty(key, out var obj) ? obj : default;
        private static string Point(JsonElement entry) =>
            $"{entry.Text("short_id")}　{entry.Text("time")}　{(entry.Text("host") is { Length: > 0 } host ? ResolutionLabel(host) : "（不明）")}";
        private static string Counts(JsonElement plan) =>
            $"増える {plan.Number("appear")} 件　減る {plan.Number("disappear")} 件　変わる {plan.Number("change")} 件";
        private static string Range(JsonElement plan) => plan.Flag("whole") ? "プロジェクト全体" :
            $"選んだファイル・フォルダーのみ（.meta とフォルダーの中身を含めて {plan.Rows("selected").Length} 件）";

        private static string Marks(JsonElement entry)
        {
            var marks = new List<string>();
            if (entry.Flag("current")) marks.Add("いまの状態");
            if (!entry.Flag("sent")) marks.Add("未送信");
            if (entry.Text("restored_from") is { Length: > 0 } from) marks.Add($"{Short(from)} に戻した");
            else if (entry.Flag("auto_merged") || entry.Text("kind") == "auto-merge") marks.Add("自動でまとめた");
            else if (entry.Text("kind") == "recover") marks.Add("競合の解決");
            else if (entry.Text("kind") == "name-repair") marks.Add("名前の重複をまとめた");
            return string.Join(" ・ ", marks);
        }

        private static void Details(StackPanel body, string title, string[] lines)
        {
            if (lines.Length == 0) return;
            var details = new Expander
            {
                Header = $"{title}　{lines.Length} 件", HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            details.Expanding += (_, _) =>
            {
                if (details.Content != null) return;
                var rows = new StackPanel { Spacing = 5 };
                AppendBatch(rows, lines, line => Paragraph(ResolutionLabel(line), 13));
                details.Content = rows;
            };
            body.Children.Add(details);
        }

        private ContentDialog Dialog(string title, StackPanel body, string close)
        {
            var scroll = new ScrollViewer
            {
                Content = body, Padding = new(0, 0, 10, 0), HorizontalContentAlignment = HorizontalAlignment.Stretch,
                HorizontalScrollMode = ScrollMode.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Auto
            };
            var dialog = new ContentDialog
            {
                XamlRoot = page.XamlRoot, Title = title, CloseButtonText = close,
                Content = scroll,
                DefaultButton = ContentDialogButton.None
            };
            dialog.Resources["ContentDialogMaxWidth"] = 780d;
            void Fit()
            {
                scroll.Width = Math.Clamp(page.ActualWidth - 116, 250, 720);
                scroll.MaxHeight = Math.Clamp(page.ActualHeight - 240, 150, 540);
            }
            void Resize(object sender, SizeChangedEventArgs args) => Fit();
            Fit();
            scroll.Loaded += (_, _) => page.SizeChanged += Resize;
            scroll.Unloaded += (_, _) => page.SizeChanged -= Resize;
            return dialog;
        }

        internal async Task Show()
        {
            int skip = 0;
            var previous = new Stack<int>();
            string? head = null;
            string notice = "";
            void FirstPage(string message = "")
            {
                skip = 0;
                previous.Clear();
                notice = message;
                head = null;
            }
            while (page.IsLoaded)
            {
                var history = await target.Read("history", new JsonObject { ["skip"] = skip, ["limit"] = PageSize });
                if (!page.IsLoaded) return;
                if (head != null && history.Text("head") != head)
                {
                    FirstPage(Moved);
                    continue;
                }
                head = history.Text("head");
                var entries = history.Rows("entries").Where(e => e.Text("id").Length > 0)
                    .DistinctBy(e => e.Text("id")).ToArray();
                long next = history.Number("next_skip");
                double offset = 0;
                while (page.IsLoaded)
                {
                    var body = ResolutionBody(target, notice);
                    var dialog = Dialog("履歴・過去の状態に戻す", body, "同期に戻る");
                    var scroll = (ScrollViewer)dialog.Content;
                    if (offset > 0) scroll.Loaded += (_, _) => scroll.ChangeView(null, offset, null, true);
                    body.Children.Add(InspectorNote("この PC に取り込んだ記録を新しい順に表示します。履歴を読むときはサーバーに問い合わせません。"));
                    var about = new StackPanel { Spacing = 7 };
                    foreach (var line in new[] { BeforeRestore, AfterRestore, SelectionNote }) about.Children.Add(Paragraph(line));
                    body.Children.Add(new Expander
                    {
                        Header = "過去の状態に戻すとどうなりますか？", Content = about,
                        HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                    });
                    foreach (var line in ResolutionLines(history, "messages")) body.Children.Add(Paragraph(line));
                    if (entries.Length == 0) body.Children.Add(Paragraph("履歴はありません。"));
                    else body.Children.Add(InspectorNote($"{skip + 1} ～ {skip + entries.Length} 件目　未送信 {history.Number("unsent")} 件　未取得 {history.Number("behind")} 件"));
                    string? chosen = null;
                    foreach (var entry in entries)
                    {
                        var row = new StackPanel { Spacing = 4 };
                        row.Children.Add(Paragraph(Point(entry), 15));
                        var marks = Marks(entry);
                        if (marks.Length > 0) row.Children.Add(Paragraph(marks, 13));
                        row.Children.Add(InspectorNote($"追加 {entry.Number("added")}　変更 {entry.Number("modified")}　削除 {entry.Number("deleted")}"));
                        var files = entry.Rows("files");
                        var names = files.Take(5).Select(f => $"{f.Text("kind")} {ResolutionLabel(f.Text("path"))}").ToList();
                        var more = entry.Number("more_files") + Math.Max(0, files.Length - 5);
                        if (more > 0) names.Add($"ほか {more} 件");
                        if (names.Count > 0) row.Children.Add(Paragraph(string.Join("、", names), 13));
                        if (!entry.Flag("current") && entry.Text("id") != head)
                        {
                            var compare = page.LiveButton("この時点といまを比べる", () =>
                            {
                                if (chosen != null) return;
                                chosen = entry.Text("id");
                                offset = scroll.VerticalOffset;
                                dialog.Hide();
                            });
                            AutomationProperties.SetName(compare, $"{Point(entry)} の時点といまを比べる");
                            row.Children.Add(compare);
                        }
                        body.Children.Add(new Border
                        {
                            Child = row, BorderBrush = SettingsBrush("RuleBrush"),
                            BorderThickness = new Thickness(0, 1, 0, 0), Padding = new Thickness(0, 9, 0, 2)
                        });
                    }
                    dialog.PrimaryButtonText = next > skip && next <= int.MaxValue ? "もっと読む" : "";
                    dialog.SecondaryButtonText = previous.Count > 0 ? "前のページ" : "";
                    bool reload = false;
                    body.Children.Add(page.FileLink("履歴を読み直す", () => { reload = true; dialog.Hide(); }));
                    var result = await dialog.ShowAsync();
                    if (!page.IsLoaded) return;
                    notice = "";
                    if (chosen != null)
                    {
                        var refresh = await Compare(chosen, head, skip);
                        if (refresh == null) continue;
                        FirstPage(refresh);
                    }
                    else if (reload) FirstPage();
                    else if (result == ContentDialogResult.Primary && next > skip && next <= int.MaxValue)
                    {
                        previous.Push(skip);
                        skip = (int)next;
                    }
                    else if (result == ContentDialogResult.Secondary && previous.TryPop(out int earlier))
                        skip = earlier;
                    else return;
                    break;
                }
            }
        }

        private sealed class Draft
        {
            internal readonly HashSet<string> Picks = new(StringComparer.Ordinal);
            internal string Typed = "";
            // Clearing the final checkbox must never re-enable a whole-project restore.
            internal bool Editing;
            internal string[] Paths() => Picks.Concat(Typed.Split(['\r', '\n'],
                StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                .Distinct(StringComparer.Ordinal).ToArray();
        }

        private static string? PathProblem(string path)
        {
            if (string.IsNullOrWhiteSpace(path) || path != path.Trim() || path.IndexOfAny(['\0', ':']) >= 0 ||
                path[0] is '/' or '\\' or '-')
                return $"プロジェクト内の相対パスで指定してください（先頭の「-」は使えません）。\n{path}";
            string value = path[^1] is '/' or '\\' ? path[..^1] : path;
            return value.Split('/', '\\').Any(part => part.Trim() is "" or "." or "..")
                ? $"「.」「..」や空の区切りを含むパスは使えません。\n{path}" : null;
        }

        private enum Choice { Back, Select, Reselect, Whole, Apply }

        private static string? Block(JsonElement view, string reason)
        {
            if (!string.IsNullOrWhiteSpace(reason)) return reason;
            if (string.IsNullOrWhiteSpace(view.Text("head")))
                return "比べたいまの状態（履歴の先頭）が分からないため、戻せません。履歴を読み直してください。";
            if (Object(view, "blocking").ValueKind != JsonValueKind.Array || view.Rows("blocking").Length > 0)
                return "戻せない理由を確認してください。";
            if (view.Rows("changes").Length == 0) return "この範囲は選んだ時点と同じです。変更はありません。";
            if (!view.Flag("whole") && ResolutionLines(view, "selected").Length == 0)
                return "戻す範囲が空です。ファイルやフォルダーを選び直してください。";
            if (string.IsNullOrWhiteSpace(view.Text("review"))) return "この確認は使えません。履歴から確かめ直してください。";
            return null;
        }

        private async Task<Choice> Preview(JsonElement view, Draft draft, string? error)
        {
            var body = ResolutionBody(target, error ?? "");
            var dialog = Dialog("この時点といまを比べる", body, "履歴に戻る");
            bool whole = view.Flag("whole");
            var point = Object(view, "target");
            body.Children.Add(Paragraph("戻す先　" + Point(point)));
            if (point.Text("message") is { Length: > 0 } message) body.Children.Add(InspectorNote(message));
            body.Children.Add(Paragraph("範囲　" + Range(view)));
            body.Children.Add(Paragraph(Counts(view), 16));
            if (!whole)
            {
                Details(body, "指定したパス", ResolutionLines(view, "paths"));
                Details(body, "戻す範囲（.meta とフォルダーの中身を含む）", ResolutionLines(view, "selected"));
            }
            Details(body, "先に記録して送る未記録の変更", ResolutionLines(view, "uncommitted"));
            foreach (var line in ResolutionLines(view, "notes")) body.Children.Add(Paragraph(line));
            foreach (var line in ResolutionLines(view, "blocking")) body.Children.Add(ResolutionNotice("戻せません　" + line));
            var blocked = Block(view, target.RestoreBlock);
            if (blocked != null && view.Rows("blocking").Length == 0) body.Children.Add(ResolutionNotice(blocked));
            var pending = Paragraph("", 13);
            Choice action = Choice.Back;
            void Update()
            {
                if (whole && draft.Editing)
                {
                    var paths = draft.Paths();
                    string? problem = paths.Select(PathProblem).FirstOrDefault(p => p != null);
                    pending.Text = problem ?? (paths.Length == 0 ? "ファイルを選ぶか、相対パスを入力してください。" :
                        $"{paths.Length} 件を選択中です。選んだものだけで確かめてから戻してください。");
                    dialog.PrimaryButtonText = "選んだものだけで確かめる";
                    dialog.IsPrimaryButtonEnabled = paths.Length > 0 && problem == null;
                    dialog.SecondaryButtonText = "全体で確かめ直す";
                    action = Choice.Select;
                    return;
                }
                dialog.PrimaryButtonText = blocked == null ? whole ? "全体をこの時点に戻す…" : "選んだものを戻す…" : "";
                dialog.IsPrimaryButtonEnabled = blocked == null;
                dialog.SecondaryButtonText = whole ? "" : "選び直す";
                action = blocked == null ? Choice.Apply : Choice.Back;
            }
            if (whole)
            {
                body.Children.Add(Paragraph("一部だけ戻す", 16));
                body.Children.Add(InspectorNote("下の一覧で選ぶか、相対パスを 1 行に 1 つ入力してください。" + SelectionNote));
                var typed = new TextBox
                {
                    PlaceholderText = "Assets/Prefabs", AcceptsReturn = true, TextWrapping = TextWrapping.Wrap,
                    IsSpellCheckEnabled = false, Text = draft.Typed, MinHeight = 64, MaxHeight = 130
                };
                AutomationProperties.SetName(typed, "パスで選ぶ");
                typed.TextChanged += (_, _) =>
                {
                    if (draft.Typed == typed.Text) return;
                    draft.Typed = typed.Text;
                    draft.Editing = true;
                    Update();
                };
                body.Children.Add(typed);
                body.Children.Add(pending);
            }
            var changes = view.Rows("changes");
            if (changes.Length > 0) body.Children.Add(Paragraph("変わるファイル", 16));
            AppendBatch(body, changes, change =>
            {
                string path = change.Text("path");
                string line = $"{change.Text("change")}　{ResolutionLabel(path)}";
                if (!whole || path.Length == 0) return Paragraph(line);
                var pick = new CheckBox
                {
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                    Content = new TextBlock { Text = line, TextWrapping = TextWrapping.Wrap }, IsChecked = draft.Picks.Contains(path)
                };
                AutomationProperties.SetName(pick, line);
                pick.Click += (_, _) =>
                {
                    if (pick.IsChecked == true) draft.Picks.Add(path);
                    else draft.Picks.Remove(path);
                    draft.Editing = true;
                    Update();
                };
                return pick;
            });
            Update();
            var result = await dialog.ShowAsync();
            if (result == ContentDialogResult.Secondary) return whole ? Choice.Whole : Choice.Reselect;
            return result == ContentDialogResult.Primary && dialog.IsPrimaryButtonEnabled ? action : Choice.Back;
        }

        private async Task<bool> Confirm(JsonElement view)
        {
            var body = ResolutionBody(target, "");
            body.Children.Add(Paragraph("戻す先　" + Point(Object(view, "target"))));
            body.Children.Add(Paragraph("範囲　" + Range(view)));
            body.Children.Add(Paragraph(Counts(view), 16));
            if (!view.Flag("whole")) Details(body, "戻すファイル・フォルダー", ResolutionLines(view, "selected"));
            int uncommitted = view.Rows("uncommitted").Length;
            if (uncommitted > 0)
                body.Children.Add(ResolutionNotice($"未記録の変更 {uncommitted} 件も先に記録して送ります。範囲内の変更はその後、選んだ時点の内容に戻ります。"));
            body.Children.Add(Paragraph(BeforeRestore));
            body.Children.Add(Paragraph(AfterRestore));
            var dialog = Dialog(view.Flag("whole") ? "プロジェクト全体を戻しますか？" : "選んだものだけを戻しますか？", body, "キャンセル");
            dialog.PrimaryButtonText = view.Flag("whole") ? "全体を戻して同期" : "選んだものを戻して同期";
            dialog.DefaultButton = ContentDialogButton.Close;
            return await dialog.ShowAsync() == ContentDialogResult.Primary;
        }

        // null reopens the same visible page. A non-null result reloads the
        // latest page and discards the target, selection and consumed review.
        private async Task<string?> Compare(string commitId, string historyHead, int skip)
        {
            var draft = new Draft();
            string[] paths = [];
            JsonElement view = default;
            string? error = null;
            while (page.IsLoaded)
            {
                if (view.ValueKind == JsonValueKind.Undefined)
                {
                    try
                    {
                        view = await target.Read("restoreView", new JsonObject
                        {
                            ["target"] = commitId, ["paths"] = ProjectTransfer.Values(paths)
                        });
                    }
                    catch (InvalidOperationException ex) when (paths.Length > 0)
                    {
                        // New reviews supersede old ones. Re-read the whole diff
                        // in selection mode, preserving the user's draft.
                        error = ex.Message;
                        paths = [];
                        continue;
                    }
                    if (!page.IsLoaded) return null;
                    if (view.Text("head") != "" && view.Text("head") != historyHead) return Moved;
                    if (Object(view, "target").Text("id") != commitId ||
                        Object(view, "whole").ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                        view.Flag("whole") != (paths.Length == 0))
                        return "比較の対象か範囲が変わりました。戻していません。履歴から選び直してください。";
                }
                var choice = await Preview(view, draft, error);
                error = null;
                if (!page.IsLoaded || choice == Choice.Back) return null;
                if (choice == Choice.Apply)
                {
                    if (view.Flag("whole") && draft.Editing || Block(view, target.RestoreBlock) != null) return null;
                    if (!await Confirm(view)) continue;
                    // The host verifies target, range and head again before applying.
                    // Reading another page here would invalidate this review.
                    if (!page.IsLoaded || Block(view, target.RestoreBlock) != null) return null;
                    var result = await target.Apply("restoreApply", view.Text("review"));
                    if (!page.IsLoaded || !await Result(result, view) || !page.IsLoaded) return "";
                    // A refusal consumes the review too. Re-authorize the exact
                    // page and make a fresh preview before offering to retry.
                    var current = await target.Read("history", new JsonObject { ["skip"] = skip, ["limit"] = PageSize });
                    if (current.Text("head") != historyHead ||
                        !current.Rows("entries").Any(e => !e.Flag("current") && e.Text("id") == commitId)) return Moved;
                    view = default;
                    continue;
                }
                if (choice == Choice.Select)
                {
                    var selection = draft.Paths();
                    if (selection.Length == 0 || selection.Any(path => PathProblem(path) != null)) continue;
                    paths = selection;
                }
                else
                {
                    if (choice == Choice.Whole) draft = new Draft();
                    paths = [];
                }
                view = default;
            }
            return null;
        }

        private async Task<bool> Result(JsonElement result, JsonElement viewed)
        {
            var report = Object(result, "report");
            var plan = Object(result, "plan");
            var outcome = result.Text("outcome");
            bool clean = report.Text("phase") == "synced" && outcome is "restored" or "nothing";
            var body = ResolutionBody(target, "");
            var title = outcome switch
            {
                "restored" => clean ? "選んだ時点に戻して同期しました。" : "戻しましたが、同期の完了を確認できません。",
                "nothing" => "選んだ時点と同じなので、何も変えませんでした。",
                "refused" => "戻していません。理由を確認してから、もう一度比べてください。",
                _ => "結果を確認できませんでした。履歴と同期状況を確認してください。"
            };
            body.Children.Add(ResolutionNotice(title, clean ? InfoBarSeverity.Success : InfoBarSeverity.Warning));
            foreach (var message in ResolutionMessages(report))
                body.Children.Add(Paragraph(message));
            if (outcome == "restored")
            {
                if (plan.ValueKind == JsonValueKind.Object && Counts(viewed) != Counts(plan))
                    body.Children.Add(ResolutionNotice("確かめたあとに状態が変わったため、戻す直前に確かめ直した内容で戻しました。\n" + Counts(plan)));
                if (result.Text("before") is { Length: > 0 } before)
                    body.Children.Add(Paragraph($"元に戻すには、履歴の {Short(before)} の時点に戻してください。"));
            }
            var dialog = Dialog("復元の結果", body, "履歴を読み直す");
            if (outcome == "refused") dialog.PrimaryButtonText = "同じ範囲で比べ直す";
            return await dialog.ShowAsync() == ContentDialogResult.Primary && outcome == "refused";
        }
    }
}
