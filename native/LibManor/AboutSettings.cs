using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Reflection;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private static readonly (string Display, string? TrialBuild) AboutVersion = ReadAboutVersion();

    private static (string Display, string? TrialBuild) ReadAboutVersion()
    {
        var assembly = typeof(DesktopHost).Assembly;
        var version = $"LibManor {assembly.GetName().Version!.ToString(3)}";
        var build = assembly.GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(attribute => attribute.Key == "LibManorTrialBuild")?.Value;
        var display = IsTrial && !string.IsNullOrWhiteSpace(build) ? $"{version}　·　{build}" : version;
        return (display, IsTrial ? build : null);
    }

    private IEnumerable<Setting> AboutSettings()
    {
        if (IsTrial)
            yield return new("app-update", "アプリ情報", "アプリの更新",
                "この試用版はローカルで作成した未署名のアプリです。通常版（2.x）の更新は適用されません。サイドバーの「更新を確認」はアセット用です。",
                "アップデート 更新を確認 自動更新 配布元 GitHub Microsoft Store 更新内容 変更点 リリースノート 試用版 切り替え手順 Classic フォルダーを指定 同梱ファイル", Badge: "自動更新なし");
#if WINDOWS
        if (IsTrial && TrialClassic > 0)
            yield return new("trial-check-startup", "アプリ情報", "起動時にアップデートを確認",
                "起動時に 1 回だけ、同じ場所にある新しい Windows 試用版を確認します。外部通信やインストールは行いません。",
                "試用版 起動時 更新を確認 自動チェック Classic", () => prefs.CheckTrialOnStartup, value => prefs.CheckTrialOnStartup = value);
        if (IsTrial && client.Host != null)
            yield return new("trial-editions", "アプリ情報", "通常版のインストール状況",
                "Windows に登録された GitHub 版と Microsoft Store 版を確認します。ライブラリの読み込みや更新は行いません。",
                "通常版 配布元 配布版 更新先 ストア 乗り換え 切り替え 引き継ぎ GitHub Microsoft Store 2.x");
#endif
        yield return new("version", "アプリ情報", "バージョン", AboutVersion.Display,
            "版 バージョン WinUI ビルド 配布元 バージョン情報 アプリ情報とデータ", Badge: IsTrial ? "Windows 試用版" : "開発版");
        if (client.Host != null)
            yield return new("extension-version", "アプリ情報", "拡張機能のバージョン",
                "同梱版と最後に通信した拡張機能の版を確認します。", "Chrome Web Store Edge ブラウザ 手動版 配布元 最後の通信");
        if (IsTrial && client.Host != null)
        {
            yield return new("trial-transfer-export", "アプリ情報", "配布版の引き継ぎ",
                "登録内容や購入履歴を暗号化せずに保存し、復元できることを検査します。この PC で本人だけが使う、同期しないフォルダーを選んでください。",
                "引き継ぎ用 ZIP を作る 保存 書き出し エクスポート 退避 復元 移行 GitHub Microsoft Store",
                Command: "引き継ぎ用 ZIP を作る", Run: () => LiveWork("引き継ぎ用 ZIP を作成", ExportTransferInSettings));
            yield return new("trial-transfer", "アプリ情報", "引き継ぎ用 ZIP の検査",
                "ご自身が LibManor で作った ZIP を検査し、登録件数を確認します。現在のライブラリは変更しません。復元は試用版の初回起動時に限ります。",
                "引き継ぎ用 ZIP 移行 復元 検査 購入履歴 GitHub Microsoft Store",
                Command: "引き継ぎ用 ZIP を検査…", Run: () => LiveWork("引き継ぎ用 ZIP を検査", InspectTransferInSettings));
        }
        if (IsTrial)
            yield return new("privacy", "アプリ情報", "プライバシー",
                "試用版の保存データと外部通信について", "送信 個人情報 2.x 登録 購入履歴 分類 BOOTH 追加検査 同期 リモート");
    }

    // The publisher reads this same catalog. Do not use the editable
    // trial-build.json alongside the executable for this build's own notes.
    private static string[] EmbeddedTrialNotes(string build)
    {
        using var stream = typeof(DesktopHost).Assembly.GetManifestResourceStream("LibManor.TrialNotes.json");
        if (stream == null) return [];
        using var catalog = JsonDocument.Parse(stream);
        if (!catalog.RootElement.TryGetProperty(build, out var notes)) return [];
        return notes.EnumerateArray().Select(note => note.GetString()!).ToArray();
    }

    // The product version is shared by several local trials. Never substitute
    // another build's notes when the Classic number is absent or unknown.
    private static string[] TrialReleaseNotes(string? build) => build switch
    {
        "Classic 184" =>
        [
            "配布ファイルを選ぶ画面から、同じ書庫にある表示中のパッケージをまとめて検査できます。",
            "全体検索で一致した保存済みファイルを、商品カードの上部から選べます。",
            "マイセットで選んだファイルの送信順を候補一覧の下でも確認できます。",
            "ダウンロード後に保存状態が変わったとき、通知から該当する履歴に戻れます。"
        ],
        "Classic 183" =>
        [
            "アセット一覧を描き直すときに、マウスが行の上にある間は背景色を保つよう調整しました。",
            "非表示のプロジェクトを右クリックや「…」から一覧に戻せます。起動中の印も見やすくしました。",
            "左下の接続欄から BOOTH の読み込み設定に進めます。ペアリング済みのときはコードの操作を折りたたみました。"
        ],
        "Classic 182" =>
        [
            "アプリ情報で、PC に用意した試用版の番号と主要ファイルを確認できます。",
            "試用版の切り替え手順に、ログイン時と同梱拡張からの起動設定の登録状況を表示します。",
            "引き継ぎ用 ZIP を作る前に、ライブラリの登録件数を確認できます。"
        ],
        "Classic 181" =>
        [
            "アバター詳細で対応アイテムを絞ると、複数の候補から保存済みのファイルを選んで Unity に渡せます。",
            "プレビューで ZIP を 1 件に絞ると、「ファイルタブで見る」から直接中身を開けます。",
            "ファイルを渡す途中で起動した Unity は、検査結果から「戻る」で宛先を選び直せます。",
            "配布ファイルが 40 件を超える場合も、下矢印キーで続きに進めます。"
        ],
        "Classic 180" =>
        [
            "接続欄や一覧の表示が一時的に切り替わるとき、マウスを重ねた背景色を保つようにしました。",
            "全体検索で同じ商品を絞り込んでも、プレビュー内のファイル名や保存状態の条件を保ちます。",
            "編集中のマイセットから商品を選ぶと、一覧の検索条件を混ぜずにその行のファイルを表示します。"
        ],
        "Classic 179" =>
        [
            "試用版の登録件数を、選んだ版や引き継ぎ用 ZIP と並べて確認できます。",
            "アプリ情報から、復元後の設定や試用版の切り替えに必要な項目を直接開けます。",
            "全体検索を絞り込んだとき、同じ商品のプレビューを保ちます。",
            "マイセットでファイルの指定を変更すると、同じフォルダーの右パネルにも反映されます。"
        ],
        "Classic 178" =>
        [
            "購入履歴で購入した版と保存済みファイルが一致すると、その明細から Unity で開けます。",
            "配布ファイルの選択画面で、書庫内のパッケージをさらに表示して直接選べます。",
            "マイセットで指定したファイルの版や容量が変わった場合は、開く前に確認できます。",
            "検索結果のプロジェクトからフォルダを表示できます。"
        ],
        "Classic 177" =>
        [
            "対応表の行を右クリックして、詳細の表示、名前のコピー、素体からの解除などを選べます。",
            "変更を保存せずに移動するときは、確認をキャンセルすれば入力内容が残ります。",
            "対応表を Ctrl+S で保存し、続けて編集できます。アバターから所属する素体も開けます。"
        ],
        "Classic 176" =>
        [
            "拡張の接続設定から配布ファイルに戻ると、検索語や絞り込みを復元します。",
            "購入履歴から受信の開始や接続の再確認ができます。",
            "インポート画面の別タブからも、サイドバーで接続設定を開き直せます。",
            "対応表で所属アバター名やメモから素体を探せます。201 件目以降も表示できます。"
        ],
        "Classic 175" =>
        [
            "隠したプロジェクトの詳細や導入済みアセットを、一覧に戻さず確認できます。",
            "分類記録の詳細で商品 ID や分類の診断情報をコピーできます。"
        ],
        "Classic 174" =>
        [
            "マイセットから Unity を開けなかった場合も、その場で渡す先を選び直せます。",
            "一覧と詳細で同名プロジェクトを区別し、複数選択したまま一つの商品の情報を開いたりコピーしたりできます。",
            "自動分類の件数を確認して分類だけを中止できます。分類記録から商品の分類編集や対応表の検索にも進めます。"
        ],
        "Classic 173" =>
        [
            "Unity の起動候補で保存場所を確認できます。同名・同一バージョンで区別できない登録には理由を表示します。",
            "隠したプロジェクトの一覧から関連アバターを開き、元の位置に戻れます。",
            "もらったギフトの参考価格を確認中に、その場で進捗と件数を確認できます。"
        ],
        "Classic 172" =>
        [
            "通常版からコピーする前に、購入履歴やマイセット、プロジェクトなどの登録件数を確認できます。",
            "購入金額を隠す設定を保存できなかった場合も、同じライブラリで非表示を保ち、保存をやり直せます。"
        ],
        "Classic 171" =>
        [
            "Unity に渡す前に、商品全体と選んだパッケージの導入状況を分けて確認できるようになりました。"
        ],
        "Classic 170" =>
        [
            "Unity への送信履歴から、パッケージを再送せずに導入状況を照合できます。",
            "照合後にアバター詳細の導入済み表示と絞り込みを更新します。"
        ],
        "Classic 169" =>
        [
            "アプリ情報で更新内容と切り替え手順を確認できるようになりました。",
            "通常版と試用版の分類・名前照合・マイセットの処理を共通化しました。"
        ],
        string current => EmbeddedTrialNotes(current),
        _ => []
    };

    private Border TrialUpdateRow(Setting setting, Action? showTransfer, Func<string, Action?> showSetting,
        out FrameworkElement action)
    {
        var summary = new StackPanel { Spacing = 4 };
        summary.Children.Add(InspectorHeading(setting.Title));
        summary.Children.Add(InspectorNote(setting.Note));
        var row = new StackPanel { Spacing = 8 };
        row.Children.Add(LibraryPages.Band(summary, Label(setting.Badge!, 13), 400));
        AddTrialBuildCheck(row);
        var body = new StackPanel { Spacing = 8 };
        var notes = TrialReleaseNotes(AboutVersion.TrialBuild);
        if (notes.Length > 0)
        {
            body.Children.Add(InspectorHeading($"更新内容　{AboutVersion.Display}"));
            foreach (var note in notes) body.Children.Add(Paragraph("・" + note, 13));
        }
        body.Children.Add(InspectorHeading("新しい Windows 試用版に切り替えるには"));
        body.Children.Add(InspectorNote("試用版同士の切り替え専用です。通常版（2.x）と今の試用版は上書きせず、新しい試用版を別の空のフォルダーに用意してください。"));
        body.Children.Add(Paragraph("1. 今の試用版で作業を終えます。「ログイン時に起動」や「同梱拡張から試用版を起動」を使っている場合は、今の試用版でオフにします。", 13));
        var startup = new StackPanel { Spacing = 4 };
        body.Children.Add(startup);
        if (showTransfer != null)
        {
            body.Children.Add(InspectorNote("登録内容や購入履歴を手元に残すには、終了前に引き継ぎ用 ZIP を作れます。素材や Unity プロジェクト本体は含まれません。"));
            body.Children.Add(LiveButton("配布版の引き継ぎ設定を開く", showTransfer));
        }
        body.Children.Add(Paragraph("2. 今の試用版を終了します。バックグラウンドで動作している場合は、トレイの「終了」を選びます。", 13));
        body.Children.Add(Paragraph("3. 新しいフォルダーの LibManor.exe を起動し、「設定」→「アプリ情報」で版を確認します。手順 1 でオフにした項目は、必要に応じて新しい試用版でオンにします。", 13));
        var details = new Expander
        {
            Header = notes.Length > 0 ? "更新内容と切り替え手順" : "試用版の切り替え手順",
            Content = body, HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        action = details;
        AddTrialStartupReview(startup, details, showSetting);
        row.Children.Add(details);
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = row };
    }

    private void AddTrialStartupLinks(StackPanel body, Func<string, Action?> showSetting)
    {
        var links = new CommandStrip { Spacing = 8 };
        if (showSetting("launch-at-login") is { } login)
            links.Children.Add(LiveButton("ログイン時の起動設定を開く", login));
        if (showSetting("trial-url") is { } protocol)
            links.Children.Add(LiveButton("同梱拡張からの起動設定を開く", protocol));
        if (links.Children.Count != 0) body.Children.Add(links);
    }

    private IEnumerable<Setting> TrialRestoreSettings()
    {
        if (IsTrial && client.Host != null)
            yield return new("trial-after-restore", "アプリ情報", "引き継ぎ用 ZIP を復元した後の確認",
                "素材の保存先、Unity プロジェクトや拡張機能など、もう一度設定する項目を確認できます。",
                "復元後 移行後 引き継ぎ後 再設定 再登録 ペアリング BOOTH MCP ログイン時に起動");
    }

    private Border TrialRestoreRow(Setting setting, Func<string, Action?> showSetting, Action showProjects,
        out FrameworkElement action)
    {
        var body = new StackPanel { Spacing = 12 };
        body.Children.Add(InspectorNote("ZIP に素材や Unity プロジェクトの本体、改変履歴は含まれません。元のファイルを残したまま確認してください。"));
        void Step(string text, string label, Action? show)
        {
            if (show == null) return;
            body.Children.Add(LibraryPages.Band(Paragraph(text, 13), LiveButton(label, show), 500));
        }
        Step("ダウンロードした素材の保存先を指定します。保存先を変えてもファイルは移動しません。",
            "保存先の設定を開く", showSetting("library"));
        Step("手元の素材を商品に結び付けます。", "既存ファイルの取り込み設定を開く", showSetting("register"));
        Step("使用する Unity プロジェクトを確認し、一覧にないものを登録します。", "プロジェクト一覧を開く", showProjects);
        Step("ブラウザで BOOTH にログインし、拡張機能を試用版とペアリングし直します。",
            "拡張機能の接続設定を開く", showSetting("extension"));
        Step("Unity エディタ拡張を使う場合は、接続先を登録し直します。",
            "Unity 連携の設定を開く", showSetting("unity-bridge"));
        Step("AI エージェントから使う場合は、MCP の接続先と権限を確認します。",
            "AI エージェントの設定を開く", showSetting("agent"));
        AddTrialStartupLinks(body, showSetting);
        var guide = new Expander
        {
            Header = setting.Title, Content = body, HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        AutomationProperties.SetName(guide, setting.Title);
        action = guide;
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = guide };
    }

    private Border AboutDetails(Setting setting, out FrameworkElement action)
    {
        var body = new StackPanel { Spacing = 8 };
        var section = new Expander
        {
            Header = setting.Title, Content = body, HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        AutomationProperties.SetName(section, setting.Title);
        if (setting.Key == "privacy")
        {
            body.Children.Add(InspectorNote("登録内容・購入履歴・設定は端末内の試用版専用データに保存します。通常版（2.x）とは自動で同期しません。保存済みの素材や Unity プロジェクトは元の場所を参照します。"));
            body.Children.Add(InspectorNote("商品の分類は端末内で行います。購入情報の読み込みや商品情報の更新、画像の表示には BOOTH などと通信します。"));
            body.Children.Add(InspectorNote("追加検査をオンにすると、スクリプトや DLL などを Windows のセキュリティ製品に渡します。外部照会やサンプル提出はその製品の設定に従います。"));
            body.Children.Add(InspectorNote("リモートフォルダーを設定すると、ファイルの表示時に保存状況を照会します。プロジェクト同期を開始すると、指定したサーバーと変更を送受信します。"));
        }
        else
        {
            var detail = Paragraph("", 13);
            body.Children.Add(detail);
            int revision = 0;
            section.Expanding += async (_, _) =>
            {
                var owner = client.Host;
                var ticket = ++revision;
                detail.Text = "通信記録を確認しています…";
                string message;
                try
                {
                    var status = await Request("status");
                    message = ExtensionVersionText(status.GetProperty("integration"));
                }
                catch (Exception)
                {
                    message = "通信記録を確認できませんでした。閉じてもう一度開いてください。";
                }
                if (ticket == revision && client.Host == owner) detail.Text = message;
            };
        }
        action = section;
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = section };
    }

    private static string ExtensionVersionText(JsonElement info)
    {
        var expected = info.Text("expectedExtensionVersion");
        var bundled = "同梱版　" + (expected.Length > 0 ? "v" + expected : "未確認");
        var seen = ImportTime(info.Text("extensionLastSeenAt"));
        if (seen.Length == 0) return bundled + "\n最後に通信した拡張機能　未確認";
        var actual = info.Text("extensionVersion");
        var source = info.Text("extensionSource");
        var label = source switch
        {
            "chromeWebStore" => "Chrome Web Store 版",
            "manual" => "手動版",
            _ => "配布元不明"
        };
        var version = actual.Length > 0 ? "v" + actual : "バージョン未確認";
        var detail = $"{bundled}\n最後に通信した拡張機能　{label} {version}\n最後の通信　{seen}";
        if (actual.Length == 0 || expected.Length == 0 || actual == expected) return detail;
        return detail + "\n" + (source switch
        {
            "chromeWebStore" => "ストア版はブラウザが更新します。公開時期により同梱版とバージョンが異なることがあります。",
            "manual" => "同梱版とバージョンが異なります。インポート画面で拡張機能の切り替え方法を確認できます。",
            _ => "同梱版とバージョンが異なります。拡張機能の画面で配布元を確認してください。"
        });
    }
}
