using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<Func<Task<bool>>> SetupStorage(StackPanel body, Action<bool> enableNext)
    {
        var owner = Host;
        var status = await Request("status");
        if (client.Host != owner)
            throw new InvalidOperationException("ライブラリが切り替わりました。セットアップを開き直してください。");
        var savedFolder = status.Text("folder");
        bool routing = status.Flag("routeDownloads");
        bool listening = status.Flag("listening");
        bool picking = false, scanPending = false;

        body.Children.Add(Paragraph("BOOTH からダウンロードしたファイルをまとめる場所を決めます。すでにアセットが入っているフォルダも選べます。"));
        body.Children.Add(InspectorHeading("ライブラリのフォルダ"));
        var folder = new TextBox { IsReadOnly = true, PlaceholderText = "未設定", Text = savedFolder };
        AutomationProperties.SetName(folder, "ライブラリのフォルダ");
        var pick = new Button { Content = "フォルダを選ぶ" };
        body.Children.Add(ImportRow(folder, pick, 340));
        body.Children.Add(InspectorNote("ホームフォルダ全体やドライブ直下を避け、アセット用のフォルダを選んでください。登録済みのファイルは移動しません。"));
        var feedback = Paragraph("");
        feedback.Visibility = Visibility.Collapsed;
        body.Children.Add(feedback);

        body.Children.Add(InspectorHeading("ダウンロードしたファイルの扱い"));
        var choices = new CommandStrip { Spacing = 14 };
        const string group = "ダウンロードしたファイルの扱い";
        AutomationProperties.SetName(choices, group);
        var move = new RadioButton { Content = "ライブラリへ自動整理する", GroupName = group, IsChecked = routing };
        var keep = new RadioButton { Content = "ダウンロード先に置いたままにする", GroupName = group, IsChecked = !listening && !routing };
        choices.Children.Add(move);
        choices.Children.Add(keep);
        body.Children.Add(choices);
        body.Children.Add(InspectorNote("自動整理をオンにすると、BOOTH で自分で選んだファイルを商品ごとのフォルダへ移します。設定は次の接続でも有効です。オフの間は商品カードからのダウンロードが使えません。"));
        var hint = InspectorNote("");
        body.Children.Add(hint);

        bool Ready() => !picking && (!listening || keep.IsChecked == true || move.IsChecked == true && folder.Text.Length > 0);
        void Update()
        {
            move.IsEnabled = listening && folder.Text.Length > 0;
            keep.IsEnabled = listening;
            hint.Text = !listening
                ? "拡張機能の受信を停止中です。自動整理を変更するには「戻る」で受信を開始してください。"
                : "「次へ」で保存します。あとから「設定 → ライブラリ」で変更できます。";
            if (routing && folder.Text != savedFolder && move.IsChecked != true)
                hint.Text += " 保存先を変更すると自動整理はオフになります。";
            enableNext(Ready());
        }
        move.Checked += (_, _) => Update();
        keep.Checked += (_, _) => Update();
        Update();

        pick.Click += async (_, _) =>
        {
            picking = true;
            pick.IsEnabled = false;
            feedback.Visibility = Visibility.Collapsed;
            enableNext(false);
            try
            {
                if (await PickImportPath(true) is not { Length: > 0 } path || !pick.IsLoaded) return;
                var selected = LocalImportPath(path);
                if (folder.Text == selected) return;
                folder.Text = selected;
                // A previous opt-in never authorizes moving files to a new destination.
                move.IsChecked = !listening && routing && selected == savedFolder;
                if (!listening) keep.IsChecked = move.IsChecked != true;
            }
            catch (Exception)
            {
                feedback.Text = "フォルダを選べませんでした。この PC のアセット用フォルダを選んでください。";
                feedback.Visibility = Visibility.Visible;
            }
            finally
            {
                picking = false;
                pick.IsEnabled = true;
                if (pick.IsLoaded) Update();
            }
        };

        return async () =>
        {
            if (!Ready()) return false;
            string target = folder.Text;
            bool enable = move.IsChecked == true;
            var current = await Request("status");
            if (owner != client.Host || current.Text("folder") != savedFolder ||
                current.Flag("routeDownloads") != routing || current.Flag("listening") != listening)
                throw new InvalidOperationException("保存先または受信の設定が変わりました。「戻る」からもう一度確認してください。");

            if (target.Length > 0 && target != savedFolder)
            {
                var saved = await owner.Send(new JsonObject { ["op"] = "folder", ["path"] = target });
                liveFolder = savedFolder = target;
                if (saved.Flag("routeDisabled")) routing = false;
                scanPending = current.Number("products") > 0;
            }
            if (listening && enable != routing)
            {
                var saved = await owner.Send(new JsonObject
                {
                    ["op"] = "routeDownloads", ["folder"] = target,
                    ["enabled"] = enable, ["confirmed"] = enable
                });
                routing = saved.Flag("enabled");
                if (routing != enable) throw new InvalidOperationException("自動整理の設定を確認できませんでした。");
            }
            if (scanPending)
            {
                feedback.Text = "保存先をスキャンしています…";
                feedback.Visibility = Visibility.Visible;
                try { await ScanLibraryFolder(false); }
                finally { feedback.Visibility = Visibility.Collapsed; }
                scanPending = false;
            }
            return true;
        };
    }
}
