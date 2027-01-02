using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // Settings search and global search share the same labels and jump targets.
    private sealed record Setting(string Key, string Category, string Title, string Note, string Keywords,
        Func<bool>? Read = null, Action<bool>? Write = null, string? Command = null, Action? Run = null, string? Badge = null,
        string? Parent = null);

    private static Setting[] WithSettingLinks(Setting[] rows)
    {
        var entries = new List<Setting>(rows);
        foreach (var link in LibrarySearch.SettingLinks)
        {
            // A shortcut is data only. Never copy the parent's command into a
            // search result or advertise controls unavailable in this build.
            if (rows.FirstOrDefault(row => row.Key == link.Parent) is not { } parent) continue;
            string keywords = link.Key.StartsWith("agent-perm-", StringComparison.Ordinal)
                ? $"AI エージェントの権限 {link.Keywords}" : link.Keywords;
            entries.Add(new(link.Key, parent.Category, link.Title, link.Note, keywords, Parent: link.Parent));
        }
        return entries.ToArray();
    }

    private static void FocusSettingsDialog(ContentDialog dialog, Control target)
    {
        target.AllowFocusWhenDisabled = true;
        dialog.Opened += (_, _) => target.DispatcherQueue.TryEnqueue(() =>
        {
            if (!dialog.IsLoaded || !target.IsLoaded) return;
            target.Focus(FocusState.Keyboard);
            target.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
        });
    }

    private IEnumerable<Setting> DesignSettings()
    {
        if (client.Host != null)
            yield return new("adult-images", "一般", "年齢制限のある商品の画像を表示する",
                "BOOTH で R-18 と判定された商品の画像をライブラリや拡張機能の一覧に表示します。商品名やファイルの操作、BOOTH のページには影響しません。",
                "R-18 R18 成人向け サムネイル プレビュー デザイン 18歳以上 画像の表示設定");
        yield return new("hero", "一般", "アバター詳細の見出し画像", "横長の画像は全面に、正方形や縦長の画像は名前の左に表示します。",
            "ヒーロー ヒーロー画像 見出し 画像なし 旧デザイン デザイン サイズ 小 大 320px 400px 見出し画像について");
    }

    private Border AvatarHeroSetting(Setting setting, out FrameworkElement action, bool guideOpen, Action<bool> rememberGuide)
    {
        (int Height, string Label, string Help)[] sizes =
        [
            (320, "小（320px）", "既定。ぼかした画像の上に名前を出します。"),
            (400, "大（400px）", "高めの見出し画像。"),
            (0, "画像なし", "名前だけの見出し。")
        ];
        int selected = Math.Max(0, Array.FindIndex(sizes, size => size.Height == prefs.AvatarHeroHeight));
        var description = InspectorNote(sizes[selected].Help);
        var copy = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        copy.Children.Add(InspectorHeading(setting.Title));
        copy.Children.Add(description);
        var choices = new CommandStrip { Spacing = 12, VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(choices, setting.Title);
        var options = new List<RadioButton>();
        foreach (var (height, label, help) in sizes)
        {
            int index = options.Count;
            // Like the 2.x radio group, Tab visits only the checked size.
            // Arrow keys still reach every option when the strip wraps.
            var option = new RadioButton { Content = label, GroupName = setting.Key, MinWidth = 0,
                IsChecked = index == selected, IsTabStop = index == selected };
            ToolTipService.SetToolTip(option, help);
            AutomationProperties.SetHelpText(option, help);
            option.Checked += (_, _) =>
            {
                if (!option.IsLoaded || index == selected) return;
                prefs.AvatarHeroHeight = height;
                if (!TrySavePreferences())
                {
                    prefs.AvatarHeroHeight = sizes[selected].Height;
                    options[selected].IsChecked = true;
                    return;
                }
                option.IsTabStop = true;
                options[selected].IsTabStop = false;
                selected = index;
                description.Text = help;
            };
            option.KeyDown += (_, e) =>
            {
                if (e.Handled || MultiKey() || Down(VirtualKey.Menu)) return;
                int step = e.Key switch
                {
                    VirtualKey.Left or VirtualKey.Up => -1,
                    VirtualKey.Right or VirtualKey.Down => 1,
                    _ => 0
                };
                if (step == 0) return;
                e.Handled = true;
                options[(index + step + options.Count) % options.Count].IsChecked = true;
                options[selected].Focus(FocusState.Keyboard);
            };
            options.Add(option);
            choices.Children.Add(option);
        }
        // A search result focuses the selected option, not its non-focusable panel.
        action = options[selected];
        var body = new StackPanel { Spacing = 8 };
        body.Children.Add(LibraryPages.Band(copy, choices, 600));
        var about = new StackPanel { Spacing = 6 };
        if (client.Host != null)
            about.Children.Add(InspectorNote("「小」か「大」を選ぶと、アバター詳細の右上の「…」から画像を変更できます。"));
        about.Children.Add(InspectorNote($"おすすめは横 2400 × 縦 1200 px（2：1）です。横長の画像は中央を切り抜いて広げ、幅が {AvatarHeroLayout.LowResolutionWidth}px 未満のときは粗く見えることをお知らせします。"));
        about.Children.Add(InspectorNote("正方形や縦長の画像は名前の左に表示します。ウィンドウが狭いときや低いときは、「小」と「大」が同じ高さになります。"));
        var guide = new Expander { Header = "見出し画像について", Content = about, IsExpanded = guideOpen,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        guide.RegisterPropertyChangedCallback(Expander.IsExpandedProperty,
            (sender, _) => rememberGuide(((Expander)sender).IsExpanded));
        body.Children.Add(guide);
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = body };
    }

    private Setting[] SettingIndex() => WithSettingLinks(
    [
        .. StartupSettings(),
        .. DesignSettings(),
        new("details", "一般", "商品を選択したときに詳細を開く",
            "商品を選ぶと右パネルにプレビューを表示します。", "自動表示 画像 詳細欄",
            () => AutoShow.IsChecked == true, value => AutoShow.IsChecked = value),
        new("grid", "一般", "グリッド表示", "アセットやワールドを画像中心のグリッドで表示します。", "カード 表紙 リスト 一覧",
            () => grid, value => grid = value),
        new("project-cards", "一般", "プロジェクトのカード表示", "プロジェクト一覧をカードで表示します。", "Unity リスト",
            () => prefs.ProjectCards, value => prefs.ProjectCards = value),
        new("avatar-items", "一般", "対応アイテムを展開する", "アバター詳細で対応アイテムの一覧を開いて表示します。", "アバター詳細 衣装 折りたたみ",
            () => prefs.AvatarItemsExpanded, value => prefs.AvatarItemsExpanded = value),
        new("motion", "一般", "動きを減らす", "ページや一覧の切り替え時のアニメーションを抑えます。", "アニメーション 動作 効果 視覚効果",
            () => prefs.ReduceMotion, value => prefs.ReduceMotion = Motion.Reduced = value),
        new("sidebar", "一般", "サイドバーをアイコンだけで表示",
            "メインメニューの名前を隠します。狭いウィンドウでは自動的に折りたたみます。", "ナビゲーション 左列 折り畳み",
            () => railClosed, value => railClosed = value),
        new("genres", "一般", "ジャンルをアイコンだけで表示", "ジャンル列の名前と件数を隠します。", "ジャンル欄 サイドバー 折り畳み",
            () => genreClosed, value => genreClosed = value),
        new("widths", "一般", "列幅を初期値に戻す", "サイドバー 212 px、ジャンル列 200 px、右パネル 300 px に戻します。",
            "リセット 既定 幅 サイズ", Command: "幅を戻す", Run: () =>
            {
                railWidth = 212;
                genreWidth = 200;
                prefs.PanelWidth = 300;
                Fit(true);
                SavePreferences();
            }),
        new("source", "ライブラリ", "使用中のライブラリ",
            LibraryLabel + "を使用中",
            "データベース 切り替え インポート バックアップ", Command: "インポートを開く", Run: () => Navigate(new(Screen.Import))),
        new("inventory", "ライブラリ", "ファイルの保存状況", "商品ごとに保存済み・未取得の情報を確認できます。",
            "ダウンロード 未取得 ローカル", Command: "一覧を開く", Run: () => Navigate(new(Screen.Downloads))),
        .. LibrarySettings(),
        .. AboutSettings(),
        .. TrialRestoreSettings()
    ]);

    private IEnumerable<Setting> LibrarySettings()
    {
        if (client.Host == null)
        {
            yield return new("library", "ライブラリ", "ライブラリのフォルダ", "保存先の変更は連携ライブラリで利用できます。", "保存先", Badge: "閲覧のみ");
            yield break;
        }
        Setting Command(string key, string category, string title, string note, string keywords, string label, Func<Task> work) =>
            new(key, category, title, note, keywords, Command: label, Run: () => LiveWork(title, work));
        yield return new("library", "ライブラリ", "ライブラリのフォルダ", "保存先を選ぶか、パスを入力して Enter を押すか別の項目へ移ると、確定してスキャンします。登録済みのファイルは移動しません。",
            "保存先 保存場所 ローカル フォルダ パス 移動先 スキャン ライブラリとダウンロード");
        yield return new("routing", "ライブラリ", "ダウンロードを自動整理", "自分でダウンロードしたファイルだけを商品別にライブラリへ移動します。",
            "保存先 整理 拡張機能 BOOTH 振り分け ダウンロードフォルダ", Command: "接続設定を開く", Run: () => Navigate(new(Screen.Settings, "extension")));
        if (IsTrial)
            yield return new("history-location", "ライブラリ", "改変履歴のバックアップ先",
                "新しく記録を始めるときの保存先を変更したり、保存済みの履歴を選んで移動したりできます。",
                "Unity 既定の保存先 フォルダ 移動 既定のバックアップ先 全プロジェクト 共通 標準 変更 一括移動 まとめて移動", Command: "保存先の設定", Run: () => Navigate(new(Screen.Settings, "unity-history")));
        yield return new("remote", "ライブラリ", "リモートライブラリ", "共有フォルダを選ぶか、パスを入力して Enter で確定します。配布ファイルは 1 件ずつ手動でコピーできます。",
            "共有 ネットワークドライブ NAS 共有フォルダ コピー リモート ローカル パス 解除");
        yield return new("asset-updates", "ライブラリ", "アセットの更新確認", "確認対象と自動確認を設定できます。", "アセット更新 自動確認 全商品 更新記録 アセットの更新設定");
        yield return new("extension", "BOOTH", "拡張機能の接続", "Chrome / Edge の拡張機能で、購入ライブラリや購入履歴を読み込みます。",
            "BOOTH の読み込み方 ペアリングコード 接続コード Chrome Edge ダウンロード", Command: "接続を確認", Run: () => Navigate(new(Screen.Import, "import-pairing-code")));
        if (IsTrial)
            yield return new("store", "BOOTH", ManualExtensionTitle, "ストア版と同梱版の導入・切り替えと更新手順を確認します。",
                "ブラウザ拡張機能 Chrome Edge ストアの URL をコピー 同梱版を用意する フォルダ パスをコピー 用意し直す");
        const string pairing = "拡張機能をつなぐ Chrome Web Store Chrome ウェブストア Edge 手動インストール 同梱版 接続できない コードをコピー コードを作り直す";
        if (!ExtensionEnabled)
            yield return new("pair", "BOOTH", "ペアリングコード", "拡張機能の受信を開始すると表示されます。", pairing, Parent: "extension");
        if (ExtensionEnabled)
        {
            yield return Command("pair", "BOOTH", "ペアリングコード", "拡張機能にコードを貼り付けて「接続する」を押します。", pairing, "コードを表示", () => Pair(false));
            yield return Command("renew", "BOOTH", "コードを作り直す", "接続済みの拡張機能は再接続が必要です。", "接続コード ペアリング", "作り直す", () => Pair(true));
            if (!IsTrial) yield return Command("store", "BOOTH", "ブラウザ拡張機能", "Chrome または Edge に拡張機能を追加します。", "ストア", "拡張機能を見る", OpenExtensionListing);
            if (IsTrial) yield return Command("offline", "BOOTH", "ブラウザ拡張の受信を停止", "接続設定は残ります。他の連携には影響しません。", "停止 オフライン", "受信を停止", StopExtension);
        }
#if WINDOWS
        if (IsTrial && Presence != null)
            yield return new("trial-url", "BOOTH", "同梱拡張から試用版を起動",
                "試用版の同梱拡張で「アプリで開く」を押すと、この試用版を起動します。受信は起動ごとに確認します。",
                "ブラウザ 起動 URL アプリで開く プロトコル Chrome Edge");
#endif
        yield return new("browser", "BOOTH", "商品ページを開くブラウザ", "商品やプレビューから BOOTH を開くときに使います。", "外部ブラウザ", Badge: "既定のブラウザ");
        yield return new("security", "セキュリティ", "アセットの事前検査",
            "パッケージの構造や配置先を確認します。C# のコードを実行せずに静的解析し、外部通信やアプリの起動に使う処理などを探します。",
            "Unityで開く 検査 静的検査 スクリプト DLL", Badge: "常時有効");
        if (IsTrial && client.Host != null)
        {
            yield return new("security-confirmation", "セキュリティ", "インポート時の確認レベル",
                "どのレベルでも検査を行い、DLL・解析未完了・高リスクは必ず確認します。脅威の検出やパッケージの構造不正があれば渡せません。",
                "Unityで開く 最小限 標準 厳格 省略 確認画面 3段階の違い 警告 NDMF エディタ拡張");
            yield return new("security-amsi", "セキュリティ", "Windows のセキュリティ製品による追加検査（AMSI）",
                "Microsoft Defender などにスクリプトや DLL の検査を依頼します。マルウェアを検出すると Unity への受け渡しを止めます。既定はオフです。",
                "ウイルス スキャン 外部照会 サンプル提出 プライバシー 検査の範囲と保存する情報", Badge: "推奨");
            yield return new("security-prefetch", "セキュリティ", "バックグラウンドでの先読み",
                "登録した手元のパッケージを順番に静的検査します。商品の「ファイル」で結果を確認し、再検査や以前の版との比較ができます。リモートの保存先は先読みしません。",
                "検査記録 キャッシュ 再検査 比較 Unity 自動照合", Badge: "自動");
        }
        yield return new("agent", "AI エージェント", "AI エージェント連携",
            "この起動中だけ、許可した範囲で AI エージェントからライブラリを利用できます。",
            "権限 MCP 接続用のコード 設定 手順書 SKILL Codex Claude Code Cursor Unity");
        yield return Command("register", "ライブラリ", "既存ファイルを取り込む", "フォルダーを選び、商品と結び付けるファイルを確認します。",
            "PC フォルダ 照合 登録 zip unitypackage", "選択", RegisterFiles);
        yield return Command("unlinked", "ライブラリ", "未照合を整理", "商品が未設定のファイルを選び、手動で関連付けます。",
            "手元 未紐付け 結び付ける 保存済み", "整理", UnlinkedFiles);
        yield return Command("exclusions", "対応表", "除外を管理", "商品を一覧から除外したり、除外を解除したりします。",
            "非表示 商品管理 戻す", "管理", ManageExclusions);
        yield return new("catalog", "対応表", "同梱の対応表", "アバターの対応表を確認し、GitHub から更新します。",
            "対応表を更新 アバター辞書 もちふぃった～ プロファイル一覧 えりんぎ 取得日 出典 利用規約 カタログ アプリ情報とデータ");
        yield return Command("avatars", "対応表", "アバター辞書", "名前や別名を編集したり、重複したアバターを統合したりします。",
            "対応 名前 知識 登録 エイリアス アバターを削除 統合 重複", "編集", () => EditKnowledge(false));
        yield return Command("bodies", "対応表", "共通素体", "共通の素体に含まれるアバターを確認・編集します。",
            "対応 継承 名前 アバター", "編集", () => EditKnowledge(true));
        yield return new("classification-history", "対応表", "分類記録を検索", "商品名や商品 ID から過去の分類を調べます。",
            "根拠 ログ 履歴 取り消し", Command: "検索", Run: () => Navigate(new(Screen.Log, "classification-search")));
        if (IsTrial)
        {
            if (client.Host != null)
            {
                yield return Command("trial-source", "アプリ情報", "コピー元の変更を確認",
                    "初回にコピーしたライブラリに変更があるか調べます。試用版のデータは上書きしません。",
                    "引き継ぎ 旧版 移行 VRCLibMan Preview 2.x", "確認する", CheckTrialSourceManually);
                yield return Command("trial-compare", "アプリ情報", "別の版と登録件数を比較",
                    "この試用版と、選んだ版の登録件数を並べて表示します。コピー元の記録がない場合も使えます。",
                    "引き継ぎ 旧版 移行 比較 VRCLibMan Preview 2.x アセット 注文", "比較する", CompareTrialRegistrations);
            }
            yield return Command("setup", "アプリ情報", "使い方", "初回の設定をもう一度進めます。登録済みの商品や設定は消えません。",
                "初回 セットアップ 準備 やり直す 再開 購入リスト 初回セットアップ アプリ情報とデータ", "セットアップを再表示", () => RunSetup(new()));
            yield return Command("guide", "アプリ情報", "使い方ガイド", "GitHub で通常版の画面付きガイドを開きます。試用版とは一部操作が異なります。",
                "ヘルプ 説明書 操作方法", "使い方ガイドを開く", SetupHelp);
        }
        yield return new("maintenance", "アプリ情報", "デバッグ・メンテナンス",
            "分類ルールの改善データの書き出しや、初期データ・対応表の再適用を行います。普段は閉じておきます。",
            "分類改善用データを書き出す JSON クリップボードにコピー その他 未分類 両方 初期データを追加 復元 対応表を再適用 再計算");
        yield return new("unity-editor", "Unity", "既定の Unity", "パッケージを渡すエディターを選びます。プロジェクトは指定のバージョンと一致する Unity でのみ開きます。",
            "Unityで開く 自動選択 Unity のバージョン インポート パス Unity を探す エディター");
        if (IsTrial)
            yield return Command("unity-bridge", "Unity", "Unity の中から使う",
                "試用版のエディタ拡張と接続し、編集中のアバターからマイセットを作成できます。起動するたびにオフになります。",
                "エディタ拡張 接続 連携 マイセット 写真 撮影 サムネイル Tools ALCOM ユーザーパッケージ", "接続設定", async () =>
                {
                    try { await EditorSettings(); }
                    finally { RefreshHistorySettings?.Invoke(); }
                });
        if (IsTrial)
            yield return Command("unity-project-sync", "Unity", "プロジェクト同期",
                "試験的な機能です。登録状況を確認し、同期を開始するかどうかを選べます。",
                "同期 Git Git LFS Forgejo 試験的 ペアリングコード 合言葉 接続の文字列 接続文字列", "同期の設定", () => ShowProjectSync(null));
        if (IsTrial)
            yield return new("unity-history", "Unity", "改変履歴を使う",
                "試用版で記録するプロジェクトを選びます。自動記録はプロジェクトごとに設定できます。",
                "ローカル履歴 履歴を残す 保存先 導入前 終了時 手動 自動記録 バックアップ 復元 保護 救出 独立救出 復旧 自動撮影 移動 容量 キャッシュ スナップショット 試験的");
        if (IsTrial)
            yield return Command("licenses", "アプリ情報", "ライセンス",
                "LibManor は Mozilla Public License 2.0（MPL-2.0）で公開しています。",
                "版 情報 通知 ソフトウェア MPL License WinUI 第三者のライセンス GitHub ソースコード", "ライセンス全文", ShowLicense);
    }

    private async Task PickLibraryFolder()
    {
        if (await PickImportPath(true) is not { Length: > 0 } path) return;
        var folder = LocalImportPath(path);
        var saved = await Host.Send(new JsonObject { ["op"] = "folder", ["path"] = folder });
        liveFolder = folder;
        LiveMessage(saved.Flag("routeDisabled") ? "保存先を変更し、自動整理をオフにしました。新しい保存先を確認してからオンにしてください。" : "保存先を変更しました。");
    }

    private async Task ShowLicense()
    {
        string[] documents = ["LICENSE", "THIRD_PARTY_NOTICES.md", "WINUI_NOTICES.txt"];
        var i = await PickOne("同梱のライセンスと通知", documents, "開く");
        if (i < 0) return;
        try
        {
            var lines = await File.ReadAllLinesAsync(Path.Combine(AppContext.BaseDirectory, documents[i]));
            // Keep the long third-party notices virtualized.
            var list = new ListView { Height = 370, SelectionMode = ListViewSelectionMode.None, ItemsSource = lines };
            ScrollViewer.SetHorizontalScrollMode(list, ScrollMode.Enabled);
            ScrollViewer.SetHorizontalScrollBarVisibility(list, ScrollBarVisibility.Auto);
            await new ContentDialog { Title = documents[i], Content = list, CloseButtonText = "閉じる", XamlRoot = XamlRoot }.ShowAsync();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new InvalidOperationException("文書を読み込めません。配布フォルダーの同梱物を確認してください。");
        }
    }

    private static Brush SettingsBrush(string key) => (Brush)Application.Current.Resources[key];
    private static TextBlock Heading(string text, double size)
    {
        var label = Label(text, size);
        label.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
        return label;
    }

    private static Grid SearchLine(FrameworkElement left, FrameworkElement right)
    {
        var row = new Grid { ColumnSpacing = 12 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(left);
        Grid.SetColumn(right, 1);
        row.Children.Add(right);
        return row;
    }

    private string activeSettingsCategory = "一般";
    // A library scan rebuilds the settings page without leaving it.
    private bool heroGuideOpen;
    private FrameworkElement PreferencesPage()
    {
        var entries = SettingIndex();
        (string Name, string Icon)[] categories =
        [
            ("一般", "\uE713"), ("ライブラリ", "\uE8B7"), ("BOOTH", "\uE719"),
            ("Unity", "\uE809"), ("セキュリティ", "\uEA18"), ("AI エージェント", "\uE99A"),
            ("対応表", "\uE8FD"), ("アプリ情報", "\uE946")
        ];
        var destination = entries.FirstOrDefault(s => s.Key == (route.Key == "folder" ? "library" : route.Key));
        if (destination != null) activeSettingsCategory = destination.Category;
        else if (categories.Any(c => c.Name == route.Key)) activeSettingsCategory = route.Key;
        var root = new Grid { RowSpacing = 12 };
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new(genreWidth) });
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        root.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new(1, GridUnitType.Star) });
        var content = new StackPanel { MaxWidth = 980, Spacing = 8, Padding = new(0, 0, 12, 24),
            HorizontalAlignment = HorizontalAlignment.Stretch };
        var sectionRows = new StackPanel { Spacing = 8 };
        content.SizeChanged += (_, e) =>
            sectionRows.Margin = new Thickness(0, 0, Math.Max(0, e.NewSize.Width - content.Padding.Right - 740), 0);
        var scroll = new ScrollViewer { Content = content, HorizontalScrollMode = ScrollMode.Disabled,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        root.Children.Add(scroll);
        var search = new TextBox { PlaceholderText = "設定を検索", Style = (Style)Application.Current.Resources["SearchField"] };
        AutomationProperties.SetName(search, "設定を検索");
        var searchInput = search.WatchFilter();
        var results = new List<Button>();
        var availability = new SearchAvailability(this);
        int sectionVersion = 0;
        // A control nested in a settings row can finish loading after the user
        // has already moved on. A new input takes precedence over that jump.
        int interaction = 0;
        root.PreviewKeyDown += (_, _) => interaction++;
        root.AddHandler(UIElement.PointerPressedEvent,
            new Microsoft.UI.Xaml.Input.PointerEventHandler((_, _) => interaction++), true);
        var buttons = new StackPanel { Spacing = 2 };
        var nav = new ScrollViewer { Content = buttons, IsTabStop = false };
        AutomationProperties.SetName(nav, "設定の項目");
        var side = new Grid { RowSpacing = 8 };
        side.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        side.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        side.RowDefinitions.Add(new RowDefinition { Height = new(1, GridUnitType.Star) });
        var title = Label("設定", 12);
        title.Margin = new Thickness(8,0,0,0);
        title.Foreground = SettingsBrush("MutedBrush");
        bool narrow = false, searchingSettings = false;
        SettingsLibraryStatus? libraryStatus = null;
        var links = new Dictionary<string, (Button Button, TextBlock Text)>();
        var toggle = new Button { Style = (Style)Resources["Quiet"], Width = 30, MinWidth = 0, Padding = new(0),
            Content = new FontIcon { Glyph = "\uE76B", FontSize = 14 } };
        var header = SearchLine(title, toggle);
        side.Children.Add(header);
        Grid.SetRow(search, 1);
        side.Children.Add(search);
        var find = new Button { Style = (Style)Resources["Quiet"], Width = 30, MinWidth = 0, Padding = new(0),
            Content = new FontIcon { Glyph = "\uE721", FontSize = 14 } };
        AutomationProperties.SetName(find, "設定を検索");
        ToolTipService.SetToolTip(find, "設定を検索");
        Grid.SetRow(find, 1);
        side.Children.Add(find);
        // Overlay the arrows so showing one never changes the measured viewport.
        const double edgeWidth = 32;
        Border PageButton(int direction, string name)
        {
            bool start = direction < 0;
            var button = new Button
            {
                Style = (Style)Resources["Quiet"], Width = edgeWidth, Padding = new(0),
                IsTabStop = false, VerticalAlignment = VerticalAlignment.Stretch,
                Content = new FontIcon { Glyph = start ? "\uE76B" : "\uE76C", FontSize = 14 }
            };
            AutomationProperties.SetName(button, name);
            ToolTipService.SetToolTip(button, name);
            button.Click += (_, _) =>
            {
                double step = Math.Max(80, nav.ViewportWidth * .7);
                double targetOffset = Math.Clamp(nav.HorizontalOffset + direction * step, 0, nav.ScrollableWidth);
                nav.ChangeView(targetOffset, null, null, !Motion.Enabled);
            };
            var edge = new Border { Child = button, Visibility = Visibility.Collapsed,
                HorizontalAlignment = start ? HorizontalAlignment.Left : HorizontalAlignment.Right };
            void Shade()
            {
                var color = ((SolidColorBrush)SettingsBrush("PageBrush")).Color;
                var fade = new LinearGradientBrush { StartPoint = new(start ? 0 : 1, 0), EndPoint = new(start ? 1 : 0, 0) };
                fade.GradientStops.Add(new GradientStop { Color = color, Offset = .6 });
                color.A = 0;
                fade.GradientStops.Add(new GradientStop { Color = color, Offset = 1 });
                edge.Background = fade;
            }
            edge.ActualThemeChanged += (_, _) => Shade();
            Shade();
            return edge;
        }
        var previous = PageButton(-1, "前の項目を表示");
        var next = PageButton(1, "続きの項目を表示");
        var navHost = new Grid { Children = { nav, previous, next } };
        void UpdateEdges()
        {
            bool overflow = narrow && nav.ViewportWidth > 0 && nav.ScrollableWidth > 1;
            previous.Visibility = If(overflow && nav.HorizontalOffset > 1);
            next.Visibility = If(overflow && nav.HorizontalOffset < nav.ScrollableWidth - 1);
        }
        void RevealCategory(Button button)
        {
            if (!button.IsLoaded) return;
            if (!narrow)
            {
                button.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
                return;
            }
            if (nav.ViewportWidth <= 0 || nav.ScrollableWidth <= 1) return;
            double left = button.TransformToVisual(buttons).TransformPoint(default).X;
            double offset = nav.HorizontalOffset;
            double start = offset + (offset > 1 ? edgeWidth : 0);
            double end = offset + nav.ViewportWidth - (offset < nav.ScrollableWidth - 1 ? edgeWidth : 0);
            if (left >= start && left + button.ActualWidth <= end) return;
            double center = left - (nav.ViewportWidth - button.ActualWidth) / 2;
            nav.ChangeView(Math.Clamp(center, 0, nav.ScrollableWidth), null, null, !Motion.Enabled);
        }
        bool measureQueued = false;
        void Remeasure()
        {
            if (measureQueued) return;
            // Wait for the ScrollViewer to publish its new extent and viewport.
            measureQueued = DispatcherQueue.TryEnqueue(() =>
            {
                measureQueued = false;
                if (!nav.IsLoaded) return;
                UpdateEdges();
                if (!narrow || !links.TryGetValue(activeSettingsCategory, out var active)) return;
                var focused = links.Values.Select(link => link.Button).FirstOrDefault(b => b.FocusState == FocusState.Keyboard);
                RevealCategory(focused ?? active.Button);
            });
        }
        nav.ViewChanged += (_, _) => UpdateEdges();
        nav.Loaded += (_, _) => Remeasure();
        nav.SizeChanged += (_, _) => Remeasure();
        buttons.SizeChanged += (_, _) => Remeasure();
        Grid.SetRow(navHost, 2);
        side.Children.Add(navHost);
        root.Children.Add(side);
        var divider = new ResizeGrip { Width = 6, Style = (Style)Resources["Divider"] };
        AutomationProperties.SetName(divider, "設定の項目の幅");
        ToolTipService.SetToolTip(divider, "幅を変更　ダブルクリックで初期値に戻す");
        Grid.SetColumn(divider, 1);
        Grid.SetRowSpan(divider, 2);
        root.Children.Add(divider);
        divider.Bind(() => genreWidth, value => { genreWidth = Math.Clamp(value, 160, 320); LayoutSettings(); },
            SavePreferences, 200);

        toggle.Click += (_, _) => Collapse(!genreClosed);
        find.Click += (_, _) => { Collapse(false); search.Focus(FocusState.Keyboard); };
        foreach (var (name, icon) in categories)
        {
            var text = Label(name);
            var line = LibraryPages.Line(new FontIcon { Glyph = icon, FontSize = 16 }, text, false);
            var button = InspectorRow(line, name);
            button.Click += (_, _) => Select(name);
            button.GotFocus += (_, _) =>
            {
                if (narrow && button.FocusState == FocusState.Keyboard) RevealCategory(button);
            };
            links[name] = (button, text);
            buttons.Children.Add(button);
        }
        void Collapse(bool value)
        {
            genreClosed = value;
            LayoutSettings();
            SavePreferences();
        }
        void LayoutSettings()
        {
            bool icons = !narrow && genreClosed;
            Grid.SetRowSpan(side, narrow ? 1 : 2);
            Grid.SetColumnSpan(side, narrow ? 3 : 1);
            header.Visibility = If(!narrow);
            title.Visibility = If(!icons);
            search.Visibility = If(!icons);
            find.Visibility = If(icons);
            var hint = icons ? "設定の項目を開く" : "設定の項目を閉じる";
            ((FontIcon)toggle.Content).Glyph = icons ? "\uE89F" : "\uE8A0";
            AutomationProperties.SetName(toggle, hint);
            ToolTipService.SetToolTip(toggle, hint);
            root.ColumnDefinitions[0].Width = new(narrow ? 0 : icons ? 52 : genreWidth);
            side.Margin = narrow ? new Thickness(18,14,18,0) : new Thickness(6,14,8,8);
            divider.Visibility = If(!narrow);
            divider.IsHitTestVisible = divider.IsTabStop = !icons;
            buttons.Orientation = narrow ? Orientation.Horizontal : Orientation.Vertical;
            buttons.Spacing = narrow ? 4 : 2;
            nav.HorizontalScrollMode = narrow ? ScrollMode.Enabled : ScrollMode.Disabled;
            nav.HorizontalScrollBarVisibility = narrow ? ScrollBarVisibility.Auto : ScrollBarVisibility.Disabled;
            nav.VerticalScrollMode = narrow ? ScrollMode.Disabled : ScrollMode.Enabled;
            nav.VerticalScrollBarVisibility = narrow ? ScrollBarVisibility.Disabled : ScrollBarVisibility.Auto;
            side.RowDefinitions[2].Height = narrow ? GridLength.Auto : new(1, GridUnitType.Star);
            foreach (var (button, text) in links.Values)
            {
                text.Visibility = If(!icons);
                button.Padding = narrow ? new Thickness(12, 6, 12, 6) : new Thickness(6, 5, 6, 5);
                button.HorizontalContentAlignment = icons ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
            }
            UpdateEdges();
            Grid.SetColumn(scroll, narrow ? 0 : 2);
            Grid.SetColumnSpan(scroll, narrow ? 3 : 1);
            Grid.SetRow(scroll, narrow ? 1 : 0);
            Grid.SetRowSpan(scroll, narrow ? 1 : 2);
            scroll.Margin = narrow ? new Thickness(18,8,6,0) : new Thickness(48,48,36,0);
        }
        root.SizeChanged += (_, e) => { narrow = e.NewSize.Width <= 800; LayoutSettings(); };
        navHost.PointerWheelChanged += (_, e) =>
        {
            var wheel = e.GetCurrentPoint(nav).Properties;
            if (!narrow || Down(VirtualKey.Control) || wheel.MouseWheelDelta == 0) return;
            double delta = wheel.MouseWheelDelta / 2d * (wheel.IsHorizontalMouseWheel ? 1 : -1);
            bool canPan = delta < 0 ? nav.HorizontalOffset > 1 : nav.HorizontalOffset < nav.ScrollableWidth - 1;
            if (canPan)
                nav.ChangeView(Math.Clamp(nav.HorizontalOffset + delta, 0, nav.ScrollableWidth), null, null, true);
            else if (!wheel.IsHorizontalMouseWheel && scroll.ScrollableHeight > 0)
                // The body is a sibling, so the wheel cannot bubble to it at either edge.
                scroll.ChangeView(null, Math.Clamp(scroll.VerticalOffset + delta, 0, scroll.ScrollableHeight), null, true);
            else return;
            e.Handled = true;
        };

        void PageHeader(bool searching)
        {
            sectionVersion++;
            results.Clear();
            libraryStatus?.CancelRead();
            libraryStatus = null;
            content.Children.Clear();
            foreach (var (name, pair) in links) Highlight(pair.Button, !searching && name == activeSettingsCategory);
            var saved = InspectorNote("自動保存済み");
            saved.Visibility = If(searching || activeSettingsCategory is not ("対応表" or "ライブラリ"));
            var overview = new StackPanel { Spacing = 3 };
            overview.Children.Add(Heading("設定", 20));
            overview.Children.Add(InspectorNote("表示の設定は自動保存されます。対応表の変更は編集画面で確定します。"));
            var top = LibraryPages.Band(overview, saved, 580);
            top.Margin = new Thickness(0,6,0,22);
            content.Children.Add(top);
            scroll.ChangeView(null, 0, null, true);
        }
        SecuritySettings? security = null;
        Border SettingRow(Setting setting, out FrameworkElement action, Setting? link, Func<bool> currentJump)
        {
#if WINDOWS
            if (setting.Key is "startup" or "launch-at-login" && Presence != null)
                return StartupRow(setting, out action);
#endif
            if (setting.Key == "agent") return AgentSettings(setting.Title, setting.Note, out action, link?.Key, currentJump);
            if (setting.Key == "store" && IsTrial)
                return new Border { Padding = new(0, 12, 0, 12), Child = ExtensionInstallation(null, out action) };
            if (setting.Key == "asset-updates") return AssetUpdateSettings(out action, link?.Key);
            if (setting.Key == "unity-editor") return UnityEditorSettings(setting, out action, link?.Key);
            if (setting.Key == "unity-history") return HistorySettings(setting.Title, setting.Note, out action);
            if (setting.Key is "security-confirmation" or "security-amsi")
                return (security ??= new SecuritySettings(this, Host)).Row(setting, out action);
            if (setting.Key == "catalog") return CatalogSettings(setting.Title, out action);
            if (setting.Key == "hero") return AvatarHeroSetting(setting, out action, heroGuideOpen, open => heroGuideOpen = open);
            if (setting.Key == "maintenance") return MaintenanceSettings(setting.Title, setting.Note, out action, link?.Key);
            // Keep the expanded guide as the Back target, even when it was
            // opened manually in the App info category rather than by search.
            void FollowGuide(Route next)
            {
                if (!root.IsLoaded || route.Kind != Screen.Settings) return;
                route = new(Screen.Settings, setting.Key);
                Navigate(next);
            }
            Action? ShowSetting(string key) => entries.Any(item => item.Key == key)
                ? () => FollowGuide(new(Screen.Settings, key)) : null;
#if WINDOWS
            if (setting.Key == "trial-editions" && IsTrial && client.Host != null)
                return new Border { Padding = new(0, 8, 0, 8), Child = EditionCheck(false, out action, setting) };
#endif
            if (setting.Key == "trial-after-restore" && IsTrial)
                return TrialRestoreRow(setting, ShowSetting, () => FollowGuide(new(Screen.Projects)), out action);
            if (setting.Key == "app-update" && IsTrial)
            {
                var transfer = entries.FirstOrDefault(item => item.Key == "trial-transfer-export");
                return TrialUpdateRow(setting, transfer == null ? null : () => Select(transfer.Category, transfer),
                    ShowSetting, out action);
            }
            if (setting.Key is "extension-version" or "privacy") return AboutDetails(setting, out action);
            var copy = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
            var label = Paragraph(setting.Title);
            label.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
            label.IsTextSelectionEnabled = false;
            copy.Children.Add(label);
            var note = InspectorNote(setting.Note);
            copy.Children.Add(note);
            if (setting.Key == "security-prefetch") copy.Children.Add(IndexStatus(prefetch: true));
#if WINDOWS
            if (setting.Key == "pair" && ExtensionEnabled)
            {
                var shortcut = CopyPairingCodeButton();
                action = shortcut;
                var show = LiveButton("ペアリングコードを表示", () => setting.Run?.Invoke());
                return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6),
                    Child = LibraryPages.Band(copy, ImportButtons(shortcut, show), 640) };
            }
#endif
            if (setting.Badge != null) action = Label(setting.Badge, 13);
            else if (setting.Key == "adult-images") action = AdultImageSwitch(setting);
            else if (setting.Key == "library")
            {
                var status = libraryStatus ??= new SettingsLibraryStatus(this);
                copy.Children.Add(status.Editor(status.Folder, setting.Title));
                copy.Children.Add(status.Feedback);
                copy.Children.Add(status.Retry);
                action = status.Folder;
                return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = copy };
            }
            else if (setting.Key == "remote")
            {
                var status = libraryStatus ??= new SettingsLibraryStatus(this);
                copy.Children.Add(status.Editor(status.Remote, setting.Title));
                action = status.Remote;
                return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6), Child = copy };
            }
            else if (setting.Key == "routing" && ExtensionEnabled)
            {
                var status = libraryStatus ??= new SettingsLibraryStatus(this);
                action = status.Routing;
            }
#if WINDOWS
            else if (setting.Key == "trial-url" && IsTrial) action = TrialProtocolSwitch(setting, note);
#endif
            else if (setting.Key == "extension" && !ExtensionEnabled) action = StartReceiver();
            else if (setting.Key == "unity-bridge" && link != null)
                action = Operation("接続設定", async () =>
                {
                    try { await EditorSettings(shortcut: link.Key); }
                    finally { RefreshHistorySettings?.Invoke(); }
                });
            else if (setting.Read != null && setting.Write != null)
            {
                var control = new ToggleSwitch { IsOn = setting.Read(), OnContent = "", OffContent = "", MinWidth = 48 };
                control.Toggled += (_, _) =>
                {
                    if (setting.Key == "trial-check-startup")
                    {
                        if (control.IsOn == prefs.CheckTrialOnStartup) return;
                        bool previous = prefs.CheckTrialOnStartup;
                        setting.Write(control.IsOn);
                        if (!TrySavePreferences())
                        {
                            setting.Write(previous);
                            control.IsOn = previous;
                        }
                        else if (!control.IsOn) CancelStartupBuildCheck();
                        return;
                    }
                    setting.Write(control.IsOn);
                    Fit(true);
                    LayoutSettings();
                    SavePreferences();
                };
                action = control;
            }
            else
            {
                var run = new Button { Content = setting.Command };
                run.Click += (_, _) =>
                {
                    setting.Run?.Invoke();
                    if (setting.Key == "widths")
                    {
                        LayoutSettings();
                        note.Text = "列幅を初期値に戻しました。";
                    }
                };
                action = run;
            }
            if (link != null) copy.Children.Add(InspectorNote(link.Note));
            action.VerticalAlignment = VerticalAlignment.Center;
            AutomationProperties.SetName(action, setting.Key is "setup" or "guide" or "trial-transfer-export" or "trial-transfer"
                ? setting.Command! : setting.Title);
            return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6),
                Child = LibraryPages.Band(copy, action, 400) };
        }
        void Select(string category, Setting? target = null, bool animate = true)
        {
            searchingSettings = false;
            availability.Clear();
            searchInput.Restore("");
            if (search.Text.Length != 0) search.Text = "";
            activeSettingsCategory = category;
            // Child links are one-shot. On Back or refresh restore the parent
            // row, without reopening a permissions dialog or stealing focus.
            var link = target?.Parent != null ? target : null;
            if (link != null) target = entries.FirstOrDefault(s => s.Key == link.Parent);
            // Keep Back and repeated links in sync with the visible section.
            // Selecting a category itself does not push a new history entry.
            if (route.Kind == Screen.Settings) route = new(Screen.Settings, target?.Key ?? category);
            security = null;
            PageHeader(false);
            var version = sectionVersion;
            var inputAtSelection = interaction;
            bool CurrentJump() => root.IsLoaded && route.Kind == Screen.Settings && version == sectionVersion &&
                inputAtSelection == interaction && !searchInput.Composing && search.Text.Length == 0;
            var categoryTitle = Heading(category == "BOOTH" ? "BOOTH の読み込み方" : category, 16);
            if (category == "対応表" && entries.Any(s => s.Key == "maintenance-tools"))
                content.Children.Add(LibraryPages.Band(categoryTitle,
                    LiveButton("「メンテナンス」へ", () => Navigate(new(Screen.Settings, "maintenance-tools"))), 360));
            else content.Children.Add(categoryTitle);
            if (category == "一般") content.Children.Add(InspectorNote("起動と常駐、表示の外観を設定します。"));
            sectionRows.Children.Clear();
            content.Children.Add(sectionRows);
            var section = entries.Where(s => s.Category == category && s.Parent == null)
                .OrderBy(s => s.Key switch
                {
                    "trial-check-startup" => -3,
                    "trial-editions" => -3,
                    "trial-transfer-export" or "trial-transfer" => -3,
                    "trial-after-restore" => -3,
                    "catalog" or "app-update" => -3, "library" or "version" or "avatars" => -2,
                    "routing" or "bodies" or "extension-version" => -1, "maintenance" => 1, _ => 0
                }).ToArray();
            if (section.Length == 0)
                content.Children.Add(InspectorNote("見本のライブラリではこの設定を利用できません。"));
            foreach (var setting in section)
            {
                var group = setting.Key switch
                {
                    "startup" => "起動と常駐", "adult-images" => "デザイン", "hero" when client.Host == null => "デザイン",
                    "library" => "保存先", "unity-editor" => "エディタ",
                    "avatars" => "対応表を編集", "trial-editions" => "通常版と引き継ぎ",
                    "app-update" => "アップデート", "version" => "使い方・情報", _ => null
                };
                sectionRows.Children.Add(new Border { Height = 1, Background = SettingsBrush("RuleBrush") });
                if (group != null) sectionRows.Children.Add(InspectorNote(group));
                var row = SettingRow(setting, out var action, setting.Key == target?.Key ? link : null, CurrentJump);
                sectionRows.Children.Add(row);
                if (setting.Key != target?.Key) continue;
                if (action is Expander expander) expander.IsExpanded = true;
                if (action is Control disabled && !disabled.IsEnabled) disabled.AllowFocusWhenDisabled = true;
                row.Loaded += (_, _) => DispatcherQueue.TryEnqueue(() =>
                {
                    if (!row.IsLoaded || !CurrentJump()) return;
                    // AgentSettings resolves its own target after the status read.
                    // Centering its parent here can undo the child's focus and scroll.
                    if (link?.Parent != "agent")
                    {
                        scroll.UpdateLayout();
                        if (action is Control control) control.Focus(FocusState.Keyboard);
                        double y = row.TransformToVisual(content).TransformPoint(default).Y;
                        scroll.ChangeView(null, Math.Max(0, y - (scroll.ViewportHeight - row.ActualHeight) / 2), null, true);
                        if (link != null && action is Control child && child.IsLoaded)
                            child.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
                    }
                    row.Background = SettingsBrush("SelectedBrush");
                    var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(2) };
                    timer.Tick += (_, _) => { timer.Stop(); row.Background = null; };
                    timer.Start();
                });
            }
            if (animate) Motion.Enter(content);
            DispatcherQueue.TryEnqueue(() =>
            {
                if (root.IsLoaded && version == sectionVersion && activeSettingsCategory == category) RevealCategory(links[category].Button);
            });
        }

        Setting[] hits = [];
        void Describe(Button row, TextBlock note, Setting hit, int version)
        {
            AutomationProperties.SetHelpText(row, $"{hit.Category}　{hit.Note}");
            availability.Describe(row, hit.Parent, () => version == sectionVersion && root.IsLoaded, hint =>
            {
                note.Text = hint;
                AutomationProperties.SetHelpText(row, $"{hit.Category}　{note.Text}");
            });
        }
        var sections = categories.Where(c => entries.Any(s => s.Category == c.Name))
            .Select(c => new Setting(c.Name, c.Name, c.Name == "BOOTH" ? "BOOTH の読み込み方" : c.Name,
                "このカテゴリの設定を表示します。", LibrarySearch.SettingCategories[c.Name])).ToArray();
        void FocusHit(int index)
        {
            if (index < 0)
            {
                if (search.Visibility == Visibility.Visible) search.Focus(FocusState.Keyboard);
                else find.Focus(FocusState.Keyboard);
                return;
            }
            if (index >= results.Count) return;
            var row = results[index];
            if (row.Focus(FocusState.Keyboard))
                row.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
        }
        searchInput.Changed += text =>
        {
            var query = new LibrarySearch(text);
            if (query.Terms.Length == 0)
            {
                hits = [];
                if (searchingSettings) Select(activeSettingsCategory);
                return;
            }
            searchingSettings = true;
            hits = entries.Where(s => query.Matches($"設定 {s.Category} {s.Title} {s.Note} {s.Keywords} {s.Command} {s.Badge}"))
                .Concat(sections.Where(s => query.Matches($"設定 {s.Title} {s.Keywords}")))
                .OrderByDescending(s => Workspace.Fold(s.Title) == query.Query)
                .ThenByDescending(s => query.Terms.Count(Workspace.Fold(s.Title).Contains)).ToArray();
            PageHeader(true);
            var version = sectionVersion;
            var heading = Heading($"「{search.Text.Trim()}」の検索結果", 20);
            content.Children.Add(heading);
            content.Children.Add(InspectorNote(hits.Length != 0 ? $"{hits.Length} 件の設定が見つかりました" : "一致する設定項目が見つかりませんでした。"));
            foreach (var hit in hits)
            {
                var copy = new StackPanel { Spacing = 4 };
                copy.Children.Add(Heading(hit.Title, 14));
                var note = InspectorNote(hit.Note);
                copy.Children.Add(note);
                string path = hit.Key == hit.Category ? "設定" :
                    hit.Key.StartsWith("agent-perm-", StringComparison.Ordinal) ? "AI エージェントの権限" : hit.Category;
                var result = InspectorRow(LibraryPages.Band(copy, Label(path, 13), 380), hit.Title);
                Describe(result, note, hit, version);
                int index = results.Count;
                results.Add(result);
                result.Click += (_, _) =>
                {
                    if (version == sectionVersion && result.IsLoaded && !searchInput.Composing)
                        Select(hit.Category, hit);
                };
                result.PreviewKeyDown += (_, e) =>
                {
                    if (e.Handled || version != sectionVersion || MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
                    int next = e.Key switch
                    {
                        VirtualKey.Up => index - 1,
                        VirtualKey.Down => Math.Min(index + 1, results.Count - 1),
                        VirtualKey.Home => 0,
                        VirtualKey.End => results.Count - 1,
                        VirtualKey.Escape => -1,
                        _ => -2
                    };
                    if (next == -2) return;
                    e.Handled = true;
                    FocusHit(next);
                };
                content.Children.Add(result);
            }
        };
        search.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || searchInput.Composing || MultiKey() || Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
            if (e.Key == VirtualKey.Escape && search.Text.Length > 0)
            {
                e.Handled = true;
                search.Text = "";
                return;
            }
            if (!searchingSettings || hits.Length == 0 || searchInput.Text != search.Text ||
                e.Key is not (VirtualKey.Enter or VirtualKey.Down)) return;
            e.Handled = true;
            if (e.Key == VirtualKey.Down) FocusHit(0);
            else Select(hits[0].Category, hits[0]);
        };
        LayoutSettings();
        Select(activeSettingsCategory, destination, false);
        return root;
    }
}
