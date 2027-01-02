using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record MembershipEdit(string AvatarId, string Name, string From, string To);

    // Body membership is saved immediately. These actions remain usable while the
    // separate name and evidence fields have a draft, unlike links that leave it.
    private void DrawBodyMembers(StackPanel host, string bodyId, JsonElement[] avatars,
        Dictionary<string, string> groups, FrameworkElement feedback,
        Func<JsonElement, Button> link, Action<MembershipEdit> apply)
    {
        var rows = avatars.Where(a => a.Text("baseBody") == bodyId).ToArray();
        string BodyName(string id) => groups.GetValueOrDefault(id, id);
        host.Children.Add(InspectorHeading($"この素体のアバター　{rows.Length} 体"));
        host.Children.Add(InspectorNote("所属の追加・解除はすぐに保存します。作者が共通素体と明記している場合だけ追加してください。"));
        host.Children.Add(feedback);
        if (rows.Length == 0) host.Children.Add(InspectorNote("まだ入っていません。"));
        var chips = new CommandStrip { Spacing = 4 };
        foreach (var row in rows)
        {
            var id = row.Text("id");
            var name = workspace.State.AvatarLabel(id);
            var open = link(row);
            open.MaxWidth = 196;
            ToolTipService.SetToolTip(open, name + "（" + id + "）");
            var remove = LiveButton("×", () => apply(new(id, name, bodyId, "")));
            AutomationProperties.SetName(remove, name + " を素体から外す");
            ToolTipService.SetToolTip(remove, "この素体から外す");
            chips.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 1, Children = { open, remove } });
        }
        host.Children.Add(chips);

        var search = new TextBox { PlaceholderText = "入れるアバターを名前・別名で探す" };
        AutomationProperties.SetName(search, "入れるアバターを検索");
        var results = new StackPanel { Spacing = 4 };
        host.Children.Add(search);
        host.Children.Add(results);
        search.WatchSetFilter(text =>
        {
            results.Children.Clear();
            if (string.IsNullOrWhiteSpace(text)) return;
            var matches = avatars.Where(a => a.Text("baseBody") != bodyId &&
                SavedAvatarModel.Match(text, a.Text("displayName"), a.Text("id"),
                    string.Join(" ", SavedAvatarModel.Strings(a, "aliases")))).Take(8);
            foreach (var row in matches)
            {
                var id = row.Text("id");
                var name = workspace.State.AvatarLabel(id);
                var from = row.Text("baseBody");
                var edit = new MembershipEdit(id, name, from, bodyId);
                var labels = new StackPanel { Spacing = 2 };
                labels.Children.Add(Label("＋ " + name + (row.Flag("owned") ? "　所持" : "")));
                var add = new Button { Content = labels, HorizontalAlignment = HorizontalAlignment.Stretch,
                    HorizontalContentAlignment = HorizontalAlignment.Stretch };
                ToolTipService.SetToolTip(add, name + "（" + id + "）");
                if (from == "")
                {
                    AutomationProperties.SetName(add, name + " を素体に入れる");
                    add.Click += (_, _) => apply(edit);
                }
                else
                {
                    labels.Children.Add(InspectorNote($"現在は「{BodyName(from)}」。入れるとこちらへ移ります。"));
                    AutomationProperties.SetName(add, name + " を「" + BodyName(from) + "」から移す");
                    // A flyout keeps the search and unsaved evidence intact on cancel.
                    var confirm = new Flyout();
                    var prompt = new StackPanel { Spacing = 10, MaxWidth = 320 };
                    prompt.Children.Add(Paragraph($"「{name}」を「{BodyName(from)}」から「{BodyName(bodyId)}」へ移動しますか？"));
                    prompt.Children.Add(LiveLine(LiveButton("キャンセル", confirm.Hide),
                        LiveButton("移動する", () => { confirm.Hide(); apply(edit); })));
                    confirm.Content = prompt;
                    add.Flyout = confirm;
                }
                results.Children.Add(add);
            }
            if (results.Children.Count == 0) results.Children.Add(InspectorNote("入れられるアバターが見つかりません。"));
        });
    }
}
