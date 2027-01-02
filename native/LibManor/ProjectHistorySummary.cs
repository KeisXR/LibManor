using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed partial class TrialHistoryView
    {
        // The independent index comparison stays usable if the engine cannot
        // interpret a saved file. Never ask for a summary of the standard store.
        internal async Task ShowSummary(StackPanel content, string snapshot, bool working, JsonElement diff,
            JsonElement[] points, bool inline, Func<bool> current)
        {
            long from = diff.Number("from"), to = diff.Number("to");
            int ticket = revision;
            bool Current() => Active && revision == ticket && current();
            if (!Current()) return;
            var section = new StackPanel { Spacing = 6 };
            section.Children.Add(InspectorNote("保存した内容を比較しています…"));
            content.Children.Insert(1, section);
            try
            {
                var info = await Send("summary", new JsonObject
                {
                    ["comparison"] = new JsonObject
                    {
                        ["revision"] = snapshot, ["from"] = from, ["to"] = to, ["backups"] = working
                    }
                });
                if (!Current()) return;
                if (!info.Flag("trialHistory") || info.Text("revision") != snapshot ||
                    info.Number("from") != from || info.Number("to") != to || info.Flag("backups") != working)
                    throw new InvalidOperationException("履歴を読み直してから、もう一度比較してください。");
                section.Children.Clear();
                if (info.TryGetProperty("migration", out var migration) && migration.ValueKind == JsonValueKind.Object)
                {
                    section.Children.Add(InspectorHeading($"Unity 6 へ移行　{migration.Text("fromVersion")} → {migration.Text("toVersion")}", 15));
                    foreach (var update in migration.Rows("updates")) section.Children.Add(Paragraph(update.GetString() ?? ""));
                    section.Children.Add(InspectorNote(migration.Number("assetFiles") == 0
                        ? "Assets に変更なし" : $"Assets の変更　{migration.Number("assetFiles"):N0} ファイル"));
                    var settings = new StackPanel { Spacing = 5 };
                    SummaryLines(settings, migration.Rows("details"), migration.Number("detailCount"));
                    section.Children.Add(SavedDetails($"パッケージ {migration.Number("packageFiles"):N0} 件・プロジェクト設定 {migration.Number("settingsFiles"):N0} 件", settings));
                    var matches = points.Where(p => p.Number("generation") == from).Take(2).ToArray();
                    if (matches is [var before] && !diff.Flag("fromBackup"))
                    {
                        if (before.Flag("protected")) section.Children.Add(InspectorNote("移行前の履歴は保護済み"));
                        else if (inline && before.Text("pointId") != "")
                            section.Children.Add(Action("移行前の履歴を保護", async () =>
                            {
                                if (Current()) await Protect(before);
                            }));
                    }
                }
                var products = info.Rows("products");
                foreach (var product in products)
                {
                    string change = product.Text("change") == "added" ? "アセットを追加" : "アセットを削除";
                    string label = $"{change}　{product.Text("title")}（{product.Number("matched"):N0} ファイルの GUID が一致）";
                    string id = product.Text("boothId");
                    if (inline && product.Flag("linked") && id != "")
                        section.Children.Add(page.FileLink(label, () => { if (Current()) page.OpenProduct(id); }));
                    else section.Children.Add(Paragraph(label));
                }
                if (info.Number("productCount") > products.Length)
                    section.Children.Add(InspectorNote($"該当する {info.Number("productCount"):N0} 商品のうち {products.Length:N0} 件を表示しています。"));
                var lines = info.Rows("highlights");
                foreach (var line in lines.Take(5)) section.Children.Add(Paragraph(line.GetString() ?? ""));
                if (lines.Length > 5)
                {
                    var more = new StackPanel { Spacing = 5 };
                    SummaryLines(more, lines.Skip(5).ToArray(), info.Number("highlightCount") - 5);
                    section.Children.Add(SavedDetails($"ほか {info.Number("highlightCount") - 5:N0} 件の変更", more));
                }
                if (section.Children.Count == 0) content.Children.Remove(section);
            }
            catch (Exception)
            {
                if (!Current()) return;
                section.Children.Clear();
                section.Children.Add(InspectorNote("変更の要約を取得できませんでした。ファイルの比較結果を表示しています。履歴を読み直してお試しください。"));
            }
        }

        private void SummaryLines(StackPanel panel, JsonElement[] lines, long total)
        {
            int shown = 0;
            void More()
            {
                int end = Math.Min(lines.Length, shown + 100);
                for (; shown < end; shown++) panel.Children.Add(Paragraph(lines[shown].GetString() ?? ""));
                if (shown < lines.Length)
                    panel.Children.Add(page.LiveButton("さらに表示", () =>
                    {
                        panel.Children.RemoveAt(panel.Children.Count - 1);
                        More();
                    }));
                else if (shown < total)
                    panel.Children.Add(InspectorNote($"残り {total - shown:N0} 件は省略しました。ファイルの詳細も確認してください。"));
            }
            More();
        }
    }
}
