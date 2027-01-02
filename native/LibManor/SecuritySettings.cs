using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Both settings share one host snapshot. A different settings category,
    // library or window load must never be updated by an earlier response.
    private sealed partial class SecuritySettings
    {
        private const string Privacy = "セキュリティ製品の設定によっては、外部への照会や、検査したファイルのサンプル提出が行われることがあります。";
        private const string Terms = "非公開の素材や再配布に制約のある商品は、利用規約と製品の設定を確認してください。";
        private const string Contents = "検査用のファイル名は匿名にしますが、スクリプトや DLL などの中身はそのままセキュリティ製品に渡します。";
        private static readonly (string Value, string Label, string Summary, string Help)[] Levels =
        [
            ("minimal", "最小限", "通信やファイル操作だけなら確認を省略",
                "外部への送信やファイルの削除を見過ごす可能性があります。"),
            ("standard", "標準", "通信やファイル操作があれば確認",
                "エディタ拡張や編集・ビルド時の処理（NDMF など）だけなら確認を省きます。"),
            ("strict", "厳格", "要確認の所見が 1 件でもあれば確認",
                "エディタ拡張だけでも確認します。参考情報だけなら確認を省きます。")
        ];

        private sealed record Policy(int Level, bool Scan, bool Supported);
        private readonly MainPage page;
        private readonly DesktopHost host;
        private readonly bool staged;
        private readonly StackPanel levelPanel = new() { Spacing = 9 };
        private readonly StackPanel selector = new() { Spacing = 10, Visibility = Visibility.Collapsed };
        private readonly TextBlock status = InspectorNote("確認レベルと追加検査の設定を読み込んでいます…");
        private readonly Button retry = new() { Content = "設定を読み直す", Visibility = Visibility.Collapsed };
        private readonly ToggleSwitch scan = new() { OnContent = "オン", OffContent = "オフ", IsEnabled = false };
        private readonly TextBlock scanNote = InspectorNote("");
        private readonly TextBlock scanBadge = InspectorNote("推奨");
        private readonly TextBlock scanPrivacy = InspectorNote("Windows の追加検査は Unity に渡すときだけ行い、結果は保存しません。" + Contents);
        private Policy? saved;
        private int revision, requested;
        private bool rendering, saving;
        private bool Active => levelPanel.IsLoaded && page.client.Host == host;
        private bool Current(int ticket) => Active && ticket == revision;

        internal SecuritySettings(MainPage page, DesktopHost host, bool staged = false)
        {
            this.page = page;
            this.host = host;
            this.staged = staged;
            AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
            // Setup reads once per visit and saves only on 「次へ」.
            if (staged) return;
            retry.Click += async (_, _) => await Read();
            levelPanel.Loaded += async (_, _) => await Read();
            levelPanel.Unloaded += (_, _) => revision++;
            scan.Toggled += (_, _) =>
            {
                if (rendering || !Active || saved == null || scan.IsOn == saved.Scan) return;
                bool enabled = scan.IsOn;
                scan.IsOn = saved.Scan;
                if (saving || !saved.Supported || !scan.IsEnabled) return;
                if (page.busy) { Show(saved, "処理が終わってから追加検査を設定してください。"); return; }
                page.LiveWork("Windows の追加検査", () => Save(enabled), compact: true);
            };
        }

        internal Border Row(Setting setting, out FrameworkElement action)
        {
            var row = new Border { Padding = new(0, 10, 0, 10), CornerRadius = new(6) };
            if (setting.Key == "security-confirmation")
            {
                levelPanel.Children.Add(InspectorHeading(setting.Title, 16));
                levelPanel.Children.Add(InspectorNote(setting.Note));
                BuildSelector(setting.Title);
                levelPanel.Children.Add(selector);
                levelPanel.Children.Add(status);
                levelPanel.Children.Add(retry);
                row.Child = levelPanel;
                action = slider;
                return row;
            }

            var heading = new StackPanel { Spacing = 4 };
            heading.Children.Add(LibraryPages.Line(InspectorHeading(setting.Title, 15), scanBadge));
            heading.Children.Add(InspectorNote(setting.Note));
            AutomationProperties.SetName(scan, setting.Title);
            AutomationProperties.SetHelpText(scan, Privacy + Terms);
            var panel = new StackPanel { Spacing = 8 };
            panel.Children.Add(LibraryPages.Band(heading, scan, 475));
            panel.Children.Add(scanNote);
            var scanDetails = new StackPanel { Spacing = 6 };
            scanDetails.Children.Add(InspectorNote("確認レベルはアプリと同梱の Unity 拡張で共通です。検査内容や Unity の Import 画面は変わりません。複数のパッケージでは、すべてが省略できる場合に限り確認画面を省きます。"));
            scanDetails.Children.Add(InspectorNote("AI エージェント連携（MCP）では、要確認の項目が 1 件でもあれば全件の受け渡しを中止します。"));
            scanDetails.Children.Add(InspectorNote("DLL などの内部処理は C# の静的解析の対象外です。検査で問題が見つからなくても、安全性は保証できません。"));
            scanDetails.Children.Add(InspectorNote("商品の「ファイル」で静的検査の結果を確認したり、別の版と比較したりできます。記録は端末に保存し、コードの本文や確認画面での選択は含めません。"));
            scanDetails.Children.Add(scanPrivacy);
            panel.Children.Add(SavedDetails("検査の範囲と保存する情報", scanDetails));
            row.Child = panel;
            action = scan;
            return row;
        }

        private async Task<Policy> Send(JsonObject? patch = null)
        {
            var request = new JsonObject { ["op"] = "inspectionSettings" };
            if (patch != null)
            {
                request["patch"] = patch;
                request["confirmed"] = true;
            }
            var reply = await host.Send(request);
            int level = Array.FindIndex(Levels, item => item.Value == reply.Text("importConfirmation"));
            if (level < 0 || !reply.TryGetProperty("windowsAvScan", out var av) ||
                av.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
                !reply.TryGetProperty("windowsAvScanSupported", out var supported) ||
                supported.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw new InvalidOperationException("検査の設定を確認できません。アプリとホストの版を確認してください。");
            return new Policy(level, av.GetBoolean(), supported.GetBoolean());
        }

        private void Show(Policy value, string message = "")
        {
            saved = value;
            requested = value.Level;
            selector.Visibility = Visibility.Visible;
            scan.Visibility = Visibility.Visible;
            scan.IsEnabled = value.Supported;
            scan.IsOn = value.Scan;
            scanNote.Text = value.Supported ? Privacy + Terms : "この環境では Windows の追加検査を利用できません。";
            scanBadge.Visibility = scanPrivacy.Visibility = value.Supported ? Visibility.Visible : Visibility.Collapsed;
            RenderLevel();
            status.Text = message;
            status.Visibility = message == "" ? Visibility.Collapsed : Visibility.Visible;
        }

        private async Task Read(string message = "")
        {
            if (!Active) return;
            int ticket = ++revision;
            saved = null;
            scan.IsEnabled = false;
            scan.Visibility = Visibility.Collapsed;
            scanNote.Text = Privacy + Terms;
            scanBadge.Visibility = scanPrivacy.Visibility = Visibility.Collapsed;
            selector.Visibility = Visibility.Collapsed;
            status.Visibility = Visibility.Visible;
            status.Text = "確認レベルと追加検査の設定を読み込んでいます…";
            retry.Visibility = Visibility.Collapsed;
            try
            {
                var value = await Send();
                if (Current(ticket)) Show(value, message);
            }
            catch (Exception ex)
            {
                if (!Current(ticket)) return;
                status.Text = message + (ex is InvalidOperationException ? ex.Message : "検査の設定を読み込めませんでした。");
                scanNote.Text = "現在の設定を確認できません。上の「設定を読み直す」を押してください。";
                retry.Visibility = Visibility.Visible;
            }
        }

        private void Choose(int index)
        {
            if (rendering || !Active || saved == null || requested == index) return;
            requested = index;
            RenderLevel();
            if (staged || saving) return;
            if (page.busy) { Show(saved, "処理が終わってから確認レベルを選んでください。"); return; }
            page.LiveWork("インポート時の確認レベル", () => Save(null), compact: true);
        }

        private async Task Save(bool? av)
        {
            if (!Active || saved == null || saving) return;
            int ticket = revision;
            saving = true;
            scan.IsEnabled = false;
            if (av.HasValue) SetLevelEnabled(false);
            try
            {
                if (av == true && !await page.ConfirmLive("Windows の追加検査をオンにしますか？",
                    Contents + "\n\n" + Privacy + "\n\n" + Terms, "オンにする")) return;
                if (!Current(ticket)) return;
                status.Text = "検査の設定を保存しています…";
                status.Visibility = Visibility.Visible;
                if (av is bool enabled)
                {
                    if (!saved.Supported || enabled == saved.Scan) { Show(saved); return; }
                    var next = await Send(new JsonObject { ["windowsAvScan"] = enabled });
                    if (!Current(ticket)) return;
                    if (next.Scan != enabled) throw new InvalidOperationException("追加検査の変更を確認できません。");
                    Show(next);
                    return;
                }
                // A drag may pass through more than one stop. Keep only the
                // latest requested position while a previous patch is in flight.
                while (Current(ticket) && requested != saved.Level)
                {
                    int target = requested;
                    var next = await Send(new JsonObject { ["importConfirmation"] = Levels[target].Value });
                    if (!Current(ticket)) return;
                    if (next.Level != target) throw new InvalidOperationException("確認レベルの変更を確認できません。");
                    saved = next;
                }
                if (Current(ticket)) Show(saved);
            }
            catch (Exception ex)
            {
                // A failed response does not tell us whether the host committed.
                // Read back once, never resend a mutation automatically.
                if (Current(ticket)) await Read((ex is InvalidOperationException ? ex.Message : "変更結果を確認できませんでした。") +
                    " 再度選択する前に、現在の設定を確認してください。");
            }
            finally
            {
                saving = false;
                if (av.HasValue) SetLevelEnabled(true);
                if (Active && saved != null) scan.IsEnabled = saved.Supported;
            }
        }
    }
}
