using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task ManageAgents()
    {
        string picked = "", outcome = "";
        while (true)
        {
            var agents = (await Request("agentClients")).EnumerateArray()
                .OrderByDescending(c => c.Flag("installed")).ThenBy(c => c.Text("label")).ToArray();
            if (agents.Length == 0) throw new InvalidOperationException("対応するエージェントを確認できません。");
            var selector = new ComboBox
            {
                Header = "AI エージェント", HorizontalAlignment = HorizontalAlignment.Stretch,
                ItemsSource = agents.Select(a => a.Text("label") + (!a.Flag("installed") ? "（見つかりません）" :
                    !a.Flag("verified") ? "（試験対応）" : "")).ToArray(),
                SelectedIndex = Math.Max(0, Array.FindIndex(agents, a => a.Text("id") == picked))
            };
            var content = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(ActualWidth - 128, 280, 432) };
            content.Children.Add(selector);
            var body = new StackPanel { Spacing = 10 };
            content.Children.Add(new ScrollViewer { Content = body, MaxHeight = Math.Clamp(ActualHeight - 300, 150, 380) });
            var dialog = new ContentDialog { Title = "AI エージェントの設定", XamlRoot = XamlRoot, Content = content, CloseButtonText = "閉じる" };
            JsonObject? pending = null;
            string caption = "", prompt = "";
            void Draw()
            {
                if (selector.SelectedIndex < 0) return;
                var agent = agents[selector.SelectedIndex];
                picked = agent.Text("id");
                string label = agent.Text("label"), config = agent.Text("config"), skill = agent.Text("skill");
                body.Children.Clear();
                void Change(string text, bool isSkill, bool add, string explanation)
                {
                    var button = LiveButton(text, () =>
                    {
                        pending = new JsonObject
                        {
                            ["op"] = isSkill ? "agentSkill" : "agentConfig", ["id"] = picked,
                            ["add"] = add, ["expected"] = isSkill ? skill : config,
                            ["replace"] = !isSkill && config == "otherPath", ["confirmed"] = true
                        };
                        caption = text;
                        prompt = label + "\n\n" + explanation;
                        if (!isSkill && agent.Text("configPath") is { Length: > 0 } path) prompt += "\n\n" + path;
                        dialog.Hide();
                    });
                    body.Children.Add(button);
                }
                if (outcome != "") body.Children.Add(Paragraph(outcome));
                body.Children.Add(Paragraph("接続先", 16));
                body.Children.Add(InspectorNote(config switch
                {
                    "current" => "この試用版に接続する設定です。",
                    "otherPath" => "別の LibManor に接続する設定があります。",
                    "unreadable" or "unknown" => "設定を確認できません。手動の設定を確認してください。",
                    "manual" => "手動設定に対応しています。",
                    _ => agent.Flag("installed") ? "まだ設定されていません。" : "この PC では見つかりませんでした。"
                }));
                if (agent.Flag("installed") && agent.Flag("automatic"))
                {
                    if (config == "current")
                        Change("接続設定を外す", false, false, "この試用版の vrclibman の登録を外します。他のサーバーの登録は残ります。");
                    if (config is "none" or "otherPath")
                        Change(config == "none" ? "設定する" : "試用版に切り替える", false, true,
                            (config == "otherPath" ? "既存の vrclibman の登録先が変わります。通常版に戻すには通常版で設定し直してください。\n\n" : "") +
                            "このフォルダーの LibManor.Host.exe を MCP サーバーに登録します。移動した場合は再設定が必要です。");
                }
                if (agent.Flag("installed") && skill != "unsupported")
                {
                    body.Children.Add(Paragraph("手順書（SKILL）", 16));
                    body.Children.Add(InspectorNote(skill switch
                    {
                        "current" => "この版の手順書が入っています。",
                        "outdated" => "古い版の手順書があります。",
                        "foreign" => "同じ名前の別の手順書があるため変更できません。",
                        _ => "ライブラリを探すための手順をエージェントに追加できます。"
                    }));
                    if (skill is "current" or "none" or "outdated")
                        Change(skill == "current" ? "手順書を外す" : skill == "outdated" ? "手順書を更新" : "手順書を追加",
                            true, skill != "current", "エージェントの手順書フォルダーを変更します。同じフォルダーを共有するほかのエージェントにも反映されます。");
                }
                if (agent.Text("note") is { Length: > 0 } remark) body.Children.Add(InspectorNote(remark));
                var manual = new StackPanel { Spacing = 8 };
                if (agent.Text("configPath") is { Length: > 0 } location) manual.Children.Add(Paragraph(location, 13));
                var code = agent.Text("manual");
                var text = new TextBox { Text = code, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, AcceptsReturn = true };
                AutomationProperties.SetName(text, "接続設定");
                manual.Children.Add(text);
                var copy = LiveButton("コピー", () => CopyLibraryText("接続設定", code));
                manual.Children.Add(copy);
                body.Children.Add(new Expander
                {
                    Header = "手動で設定する", Content = manual, IsExpanded = !agent.Flag("automatic"),
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                });
            }
            selector.SelectionChanged += (_, _) => { outcome = ""; Draw(); };
            Draw();
            FileProgress.Visibility = Visibility.Collapsed;
            await dialog.ShowAsync();
            if (pending == null) return;
            if (!await ConfirmLive(caption, prompt, caption)) continue;
            FileProgress.Visibility = Visibility.Visible;
            try
            {
                var result = await Host.Send(pending);
                outcome = $"{result.Text("label")} の設定を変更しました。エージェントを再起動してください。";
                if (result.Rows("backups").Length > 0) outcome += "\n変更前の設定をバックアップしました。";
            }
            catch (InvalidOperationException e) { outcome = e.Message; }
        }
    }
}
