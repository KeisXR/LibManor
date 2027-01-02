using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    // A hidden registration has no Unity target, rescan or suggested imports.
    // Read the last scan only when the user opens its contents tab.
    private FrameworkElement HiddenProjectContents(LibraryClient owner, JsonElement registration)
    {
        var panel = new StackPanel { Spacing = 8 };
        var id = registration.Text("id");
        int generation = 0;
        bool Current(int version) => version == generation && panel.IsLoaded && client == owner &&
            projectSource == owner && route.Kind == Screen.Project && route.Key == id &&
            hiddenProjects.Contains(registration);
        panel.Loaded += async (_, _) =>
        {
            int version = ++generation;
            panel.Children.Clear();
            if (!Current(version)) return;
            panel.Children.Add(InspectorNote("前回の照合結果を確認しています…"));
            try
            {
                var data = await Request("hiddenProjectContents", id);
                if (!Current(version)) return;
                panel.Children.Clear();
                if (data.Text("id") != id) throw new InvalidOperationException();
                var scan = ProjectScan.Read(data);
                if (scan.Time > 0)
                    panel.Children.Add(InspectorNote($"前回の照合　{DateTimeOffset.FromUnixTimeSeconds(scan.Time).LocalDateTime:yyyy/M/d HH:mm}"));
                if (data.Flag("deferred") || owner.Discovery.Deliveries.Pending(id))
                {
                    panel.Children.Add(InspectorNote("Unity に渡した後の照合が必要です。非表示を解除し、Import の完了後に調べ直してください。"));
                    return;
                }
                if (!scan.Current)
                {
                    panel.Children.Add(InspectorNote((scan.Time == 0 ? "まだ調べていません。" : "前回の結果は現在の状態と一致するか確認できません。") +
                        "非表示を解除すると導入状況を調べられます。"));
                    return;
                }
                if (!scan.Complete) panel.Children.Add(InspectorNote("照合が途中までのため、確認できた商品だけを表示します。"));
                var shops = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(a => a.Id, a => a.Shop);
                var rows = ProjectMatch.Read(data, shops)
                    .Where(row => row.Product.Text("verdict") is "installed" or "partial").ToArray();
                if (rows.Length == 0)
                {
                    panel.Children.Add(InspectorNote("導入済みと確認できた商品はありません。"));
                    return;
                }
                var views = contentsOptions.GetOrCreateValue(owner);
                if (!views.TryGetValue(id, out var view)) views[id] = view = new();
                var search = new TextBox { PlaceholderText = "商品名・ショップ名・パッケージ名で絞り込む", Text = view.Query };
                AutomationProperties.SetName(search, "導入済みアセットを絞り込む");
                var list = new StackPanel { Spacing = 6 };
                panel.Children.Add(search);
                panel.Children.Add(list);
                void Draw()
                {
                    list.Children.Clear();
                    var filtered = ProjectMatch.Filter(rows, view.Query, "すべて");
                    list.Children.Add(InspectorNote($"該当 {filtered.Length:N0} 件　導入済み・一部導入済み {rows.Length:N0} 件"));
                    AppendBatch(list, filtered, row =>
                    {
                        var product = row.Product;
                        var productId = product.Text("boothId");
                        var title = product.Text("title");
                        var label = row.Label == "一部" ? "一部導入済み" : row.Label;
                        var details = new StackPanel { Spacing = 3 };
                        details.Children.Add(Paragraph(title, 15));
                        var packages = product.Rows("packages").Select(p => p.Text("name")).Distinct();
                        details.Children.Add(InspectorNote(string.Join("　", new[] { label, product.Text("versionText"),
                            string.Join("、", packages) }.Where(t => t.Length > 0))));
                        var open = LiveButton(title, () => { if (Current(version)) OpenProduct(productId); });
                        open.Content = details;
                        open.HorizontalAlignment = open.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                        AutomationProperties.SetName(open, $"{title}　{label}　商品を見る");
                        return open;
                    }, view.Limits.GetValueOrDefault("hidden", 40), count => view.Limits["hidden"] = count);
                }
                search.WatchFilter(text =>
                {
                    if (!Current(version) || text == view.Query) return;
                    view.Query = text;
                    view.Limits.Clear();
                    Draw();
                });
                Draw();
            }
            catch
            {
                if (!Current(version)) return;
                panel.Children.Clear();
                panel.Children.Add(InspectorNote("照合結果を確認できませんでした。プロジェクト一覧で読み直してください。"));
            }
        };
        panel.Unloaded += (_, _) => generation++;
        return panel;
    }
}
