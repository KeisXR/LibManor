using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task ShowSyncReceive(bool isolated)
    {
        var owner = Host;
        bool Current() => IsLoaded && client.Host == owner;
        string filter = "";
        while (Current())
        {
            JsonElement listing;
            string site;
            bool plain;
            if (isolated)
            {
#if LIBMANOR_TRIAL_SMOKE
                site = "https://sync.example.invalid/　見本";
                plain = false;
                listing = SampleServerProjects();
#else
                return;
#endif
            }
            else
            {
                var check = await SyncWork("receiveCheck", null);
                if (!Current()) return;
                site = check.Text("serverUrl") + "　" + check.Text("username");
                plain = check.Flag("unencrypted");
                var panel = new StackPanel { Spacing = 8 };
                panel.Children.Add(Paragraph(site, 15));
                panel.Children.Add(Paragraph("このサーバーに問い合わせ、この PC にまだないプロジェクトを調べます。ファイルの取得は、保存先を選んだあとで確認します。"));
                if (plain) panel.Children.Add(Paragraph("この接続は暗号化されていません。認証情報が第三者に読み取られる可能性があります。"));
                if (!await ConfirmLive("サーバーにあるプロジェクト", panel, "サーバーの一覧を読み込む") || !Current()) return;
                listing = await SendSyncCommand(SyncReceive.List(check), "サーバーの一覧を読み込んでいます…");
                if (!Current()) return;
            }
            var rows = SyncReceive.Rows(listing);
            var revision = listing.Text("revision");
            var paths = rows.ToDictionary(r => r.Key, r => r.Destination);
            string error = "";
            while (Current())
            {
                var dialog = new ContentDialog
                {
                    XamlRoot = XamlRoot, Title = "サーバーにあるプロジェクト",
                    CloseButtonText = "戻る", SecondaryButtonText = isolated ? "" : "一覧を読み直す"
                };
                var body = new StackPanel { Spacing = 9 };
                dialog.Content = new ScrollViewer { Content = body, MaxHeight = Math.Clamp(ActualHeight - 240, 185, 490) };
                body.Children.Add(Paragraph(site));
                if (isolated) body.Children.Add(InspectorNote("動作確認用の見本です。サーバーへの接続やファイルの取得は行いません。"));
                if (error != "") body.Children.Add(new InfoBar { Severity = InfoBarSeverity.Warning, IsOpen = true, IsClosable = false, Message = error });
                var heading = InspectorHeading("");
                body.Children.Add(heading);
                if (listing.Number("here") > 0 || listing.Number("skipped") > 0)
                    body.Children.Add(InspectorNote($"この PC にあるもの {listing.Number("here")} 件　対象外 {listing.Number("skipped")} 件"));
                if (listing.Number("warnings") > 0)
                    body.Children.Add(Paragraph("一覧の確認中に注意事項がありました。表示されない場合はサーバーの URL、アクセス権、既定ブランチを確認してください。"));
                if (rows.Length == 0) body.Children.Add(Paragraph("取得できるプロジェクトはありません。"));
                else body.Children.Add(InspectorNote("クローン先には、この PC の新規フォルダーか空のフォルダーを指定してください。"));
                SyncReceive? selected = null;
                bool browseInProgress = false;
                var list = new StackPanel { Spacing = 10 };
                void Draw(string query)
                {
                    filter = query;
                    var search = new LibrarySearch(query);
                    var matches = rows.Where(r => search.Terms.Length == 0 || search.Matches(r.Name + " " + r.Details)).ToArray();
                    heading.Text = search.Terms.Length == 0
                        ? $"この PC にないプロジェクト　{rows.Length} 件"
                        : $"この PC にないプロジェクト　{matches.Length} / {rows.Length} 件";
                    list.Children.Clear();
                    if (matches.Length == 0 && rows.Length > 0) list.Children.Add(InspectorNote("一致するプロジェクトがありません。"));
                    AppendBatch(list, matches, row =>
                    {
                        var card = new StackPanel { Spacing = 5 };
                        card.Children.Add(Paragraph(row.Name, 16));
                        var details = InspectorNote(row.Details);
                        details.MaxLines = 0;
                        details.TextWrapping = TextWrapping.Wrap;
                        card.Children.Add(details);
                        var input = new TextBox { Text = paths[row.Key], Header = "クローン先", IsSpellCheckEnabled = false };
                        AutomationProperties.SetName(input, row.Name + " のクローン先");
                        var browse = LiveButton("選ぶ…", async () =>
                        {
                            if (browseInProgress) return;
                            browseInProgress = true;
                            try
                            {
                                var folder = await PickImportPath(true);
                                if (folder != null && input.IsLoaded && Current()) input.Text = folder;
                            }
                            catch (Exception) { input.Header = "フォルダーを選べません。パスを入力してください。"; }
                            finally { browseInProgress = false; }
                        });
                        var review = LiveButton("取得内容を確認…", () =>
                        {
                            if (browseInProgress || selected != null || !Current()) return;
                            selected = row;
                            dialog.Hide();
                        });
                        AutomationProperties.SetName(browse, row.Name + " のクローン先を選ぶ");
                        AutomationProperties.SetName(review, row.Name + " の取得内容を確認");
                        review.IsEnabled = paths[row.Key].Trim().Length > 0;
                        input.TextChanged += (_, _) =>
                        {
                            paths[row.Key] = input.Text;
                            review.IsEnabled = input.Text.Trim().Length > 0;
                        };
                        card.Children.Add(input);
                        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                        actions.Children.Add(browse);
                        actions.Children.Add(review);
                        card.Children.Add(actions);
                        return new Border { BorderThickness = new Thickness(0, 1, 0, 0), Padding = new Thickness(0, 9, 0, 0),
                            BorderBrush = SettingsBrush("RuleBrush"), Child = card };
                    });
                }
                if (rows.Length > 4 || filter.Length > 0)
                {
                    var query = new TextBox { PlaceholderText = "名前・作成者で絞り込む", Text = filter };
                    AutomationProperties.SetName(query, query.PlaceholderText);
                    query.WatchFilter(Draw);
                    body.Children.Add(query);
                }
                body.Children.Add(list);
                Draw(filter);
                var result = await dialog.ShowAsync();
                if (!Current()) return;
                if (result == ContentDialogResult.Secondary) break;
                if (selected == null) return;
                var dest = paths[selected.Key].Trim();
                error = "";
                if (isolated)
                {
                    await Present("取得内容の見本", ReceiveSummary(selected, dest, site, plain));
                    continue;
                }
                JsonElement plan;
                try
                {
                    plan = await owner.Send(selected.Plan(revision, dest));
                    revision = plan.Text("revision");
                }
                catch (InvalidOperationException ex) { error = ex.Message; continue; }
                if (!Current()) return;
                var request = selected.Apply(plan, dest);
                if (!await ConfirmLive("このプロジェクトを取得しますか？",
                    new ScrollViewer { Content = ReceiveSummary(selected, dest, site, plain), MaxHeight = Math.Clamp(ActualHeight - 240, 185, 415) },
                    "クローンして復元") || !Current()) continue;
                var outcome = await SendSyncCommand(request, "プロジェクトを取得して LFS と VPM を復元しています…");
                if (!Current()) return;
                string path = selected.VerifiedPath(outcome, dest);
                await ShowReceiveOutcome(outcome, path);
                if (Current()) await UpdateProjects(await Request("projects"));
                return;
            }
        }
    }

    private StackPanel ReceiveSummary(SyncReceive row, string path, string site, bool plain)
    {
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(Paragraph(row.Name, 17));
        panel.Children.Add(Paragraph(site));
        if (plain) panel.Children.Add(Paragraph("暗号化されていない HTTP で通信します。"));
        panel.Children.Add(InspectorHeading("クローン先"));
        panel.Children.Add(Paragraph(path));
        panel.Children.Add(Paragraph("プロジェクトを取得し、LFS のファイルと VPM パッケージを復元します。必要に応じてサーバー側の main ブランチに保護設定を追加します。"));
        panel.Children.Add(InspectorNote("復元が完了すると通常版と共有する同期設定がオンになります。この画面では自動同期は開始しません。処理が終わるまでアプリを閉じないでください。"));
        return panel;
    }

    private async Task ShowReceiveOutcome(JsonElement result, string path)
    {
        bool done = result.Flag("done"), enabled = result.Flag("enabled");
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(Paragraph(path));
        panel.Children.Add(Paragraph(enabled ? "復元が完了し、このプロジェクトの同期設定をオンにしました。自動同期は停止中です。"
            : done ? "復元は完了しましたが、同期設定をオンにできませんでした。通常版で登録を確認してください。"
            : "LFS または VPM の復元が未完了です。同期設定はオフです。通常版で登録を確認し、同期をオンにして復元を再試行してください。"));
        if (result.Number("warnings") > 0 || result.Text("protection") == "unknown")
            panel.Children.Add(Paragraph("サーバー側で main ブランチの保護設定を確認してください。"));
        panel.Children.Add(InspectorNote("復元後は ALCOM を開いて「既存のプロジェクトを追加」でこのフォルダーを選んでください（この PC で 1 回だけ）。"));
#if WINDOWS
        if (await ConfirmLive(done ? "取得と復元が完了しました" : "復元が必要です", panel, "フォルダーを開く"))
        {
            try
            {
                var folder = await Windows.Storage.StorageFolder.GetFolderFromPathAsync(path);
                if (await Windows.System.Launcher.LaunchFolderAsync(folder)) return;
            }
            catch (Exception) { }
            await Present("フォルダーを開けません", Paragraph(path));
        }
#else
        await Present("プロジェクトの取得結果", panel);
#endif
    }

#if LIBMANOR_TRIAL_SMOKE
    private static JsonElement SampleServerProjects()
    {
        var items = new JsonArray();
        foreach (var name in new[] { "Garden", "Studio", "Cafe", "Workshop", "Winter World" })
            items.Add(new JsonObject { ["key"] = (items.Count + 1).ToString("x32"), ["name"] = name,
                ["dest"] = @"D:\Sample\Projects\" + name, ["createdBy"] = "Sample",
                ["createdAt"] = "2026-12-10T06:00:00Z", ["updatedAt"] = "2026-12-20T01:00:00Z", ["sizeKb"] = 524288 });
        using var sample = JsonDocument.Parse(new JsonObject { ["projects"] = items, ["here"] = 2, ["skipped"] = 1 }.ToJsonString());
        return sample.RootElement.Clone();
    }
#endif
}
