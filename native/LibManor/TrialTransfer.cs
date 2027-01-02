using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.Storage.Pickers;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<string?> PickTrialTransferZip()
    {
        var picker = new FileOpenPicker();
        picker.FileTypeFilter.Add(".zip");
#if WINDOWS
        WinRT.Interop.InitializeWithWindow.Initialize(picker, pickerOwner);
#endif
        return (await picker.PickSingleFileAsync())?.Path;
    }

    private async Task<JsonElement> SendSettingsTransfer(DesktopHost owner, JsonObject request, Action? stopping = null)
    {
        var transferId = request["transferId"]!.GetValue<string>();
        var pending = owner.Send(request);
        var stop = new Button { Content = "中止" };
        stop.Click += (_, _) =>
        {
            if (!stop.IsEnabled || pending.IsCompleted || client.Host != owner) return;
            stop.IsEnabled = false;
            stop.Content = "中止しています…";
            stopping?.Invoke();
            owner.CancelTransfer(transferId);
        };
        Notice.ActionButton = stop;
        try { return await pending; }
        finally
        {
            if (Notice.ActionButton == stop) Notice.ClearValue(InfoBar.ActionButtonProperty);
        }
    }

    private async Task ExportTransferInSettings()
    {
        if (!IsTrial || client.Host is not { } owner) return;
        bool Current() => IsLoaded && client.Host == owner && route.Kind == Screen.Settings;
        string folder;
        RegistrationSummary? before;
        // A new destination always needs a fresh review. Keep the write itself
        // outside the loop, including when its result is uncertain.
        while (true)
        {
            if (!Current() || await PickImportPath(folder: true) is not { Length: > 0 } selected || !Current()) return;
            folder = selected;
            before = null;
            try { before = TrialComparison.CurrentOnly(await owner.Send(TrialComparison.Request(null))); }
            catch (InvalidOperationException) { }
            if (!Current()) return;
            var review = new StackPanel { Spacing = 10 };
            review.Children.Add(InspectorHeading("書き出す試用版　" + AboutVersion.Display));
            review.Children.Add(Paragraph(before?.Summary ?? "現在の登録件数を取得できませんでした。作成後に ZIP の件数を確認してください。"));
            review.Children.Add(Paragraph("購入履歴やアカウント情報を含む ZIP です。暗号化されません。"));
            review.Children.Add(InspectorNote("本人だけが使う、同期しないローカルフォルダーであることを確認してください。アプリの保存領域、一時フォルダー、Unity プロジェクト内には保存できません。"));
            review.Children.Add(InspectorHeading("保存先"));
            review.Children.Add(Paragraph(InspectionDisplay.Label(folder)));
            review.Children.Add(InspectorNote("登録内容やマイセットを保存し、復元を検査してから新しい ZIP を作ります。既存のファイルは上書きしません。素材や Unity プロジェクトの本体、改変履歴、ログイン状態、接続鍵は含みません。"));
            var confirm = Prompt("引き継ぎ用 ZIP を作りますか？",
                new ScrollViewer { Content = review, MaxHeight = 360 }, "ZIP を作る", destructive: true);
            confirm.SecondaryButtonText = "保存先を選び直す…";
            var decision = await confirm.ShowAsync();
            if (!Current()) return;
            if (decision == ContentDialogResult.Secondary) continue;
            if (decision != ContentDialogResult.Primary) return;
            break;
        }

        TrialExportReceipt receipt;
        try
        {
            var request = TrialTransferReview.ExportRequest(folder);
            receipt = TrialTransferReview.ParseExport(await SendSettingsTransfer(owner, request));
        }
        catch (Exception error)
        {
            if (!Current()) return;
            // A missing reply can follow a successful write. Never create a
            // second archive automatically, or claim the first was removed.
            string reason = error is InvalidOperationException ? error.Message : "ZIP の作成結果を確認できません。";
            LiveMessage(reason + "\n保存先を確認し、ZIP があれば「引き継ぎ用 ZIP を検査…」で確認してください。なければ「引き継ぎ用 ZIP を作る」からやり直せます。",
                InfoBarSeverity.Warning);
            return;
        }
        if (!Current()) return;
        var result = new StackPanel { Spacing = 10 };
        result.Children.Add(Paragraph("引き継ぎ形式 v1 の復元検査に成功しました。"));
        if (before != null && before != receipt.Counts)
        {
            result.Children.Add(Paragraph("作成前に確認した試用版と ZIP の登録件数が異なります。切り替える前に登録内容を確認してください。"));
            result.Children.Add(ComparisonTable(before, receipt.Counts, "作成した ZIP"));
        }
        else result.Children.Add(Paragraph(receipt.Summary));
        result.Children.Add(InspectorHeading("保存先"));
        result.Children.Add(Paragraph(InspectionDisplay.Label(Path.Combine(folder, receipt.Filename))));
        result.Children.Add(InspectorNote("ZIP は暗号化されていません。本人だけが使う場所で保管し、移行先の形式 v1 対応を確認してください。"));
        result.Children.Add(InspectorHeading("切り替える前に"));
        result.Children.Add(Paragraph("移行先で ZIP を読み込めるのは、新しいライブラリを作る前だけです。既存のライブラリに上書きや統合はできません。"));
        result.Children.Add(InspectorNote("素材、Unity プロジェクト、改変履歴は別に保管してください。復元後は保存先とプロジェクトを指定し、必要に応じて BOOTH に再ログインしてください。ブラウザ拡張を再ペアリングして、Unity 連携と MCP を設定し直してください。"));
        await Present("引き継ぎ用 ZIP を作成しました", result);
    }

    private async Task InspectTransferInSettings()
    {
        if (!IsTrial || client.Host is not { } owner) return;
        bool Current() => IsLoaded && client.Host == owner && route.Kind == Screen.Settings;
        while (Current())
        {
            if (await PickTrialTransferZip() is not { Length: > 0 } path || !Current()) return;
            TrialTransferReview review;
            bool stopping = false;
            try
            {
                var request = TrialTransferReview.InspectRequest(path);
                review = TrialTransferReview.Parse(await SendSettingsTransfer(owner, request, () => stopping = true));
            }
            catch (InvalidOperationException error)
            {
                if (!Current() || stopping) return;
                var failed = new StackPanel { Spacing = 10 };
                failed.Children.Add(Paragraph(InspectionDisplay.Label(path)));
                failed.Children.Add(Paragraph(error.Message));
                failed.Children.Add(InspectorNote("現在のライブラリは変更していません。ご自身が LibManor で作った引き継ぎ用 ZIP（形式 v1）を選んでください。"));
                if (!await ConfirmLive("引き継ぎ用 ZIP を検査できませんでした",
                    new ScrollViewer { Content = failed, MaxHeight = 360 }, "別の ZIP を検査…")) return;
                continue;
            }
            if (!Current()) return;

            // Keep both the file identity and the count comparison inside
            // this inspection. Neither authorizes a restore in Settings.
            var body = new StackPanel { Spacing = 10 };
            body.Children.Add(Paragraph(InspectionDisplay.Label(path)));
            body.Children.Add(InspectorNote($"形式 v1　検査日時　{DateTime.Now:yyyy/MM/dd HH:mm:ss}"));
            try
            {
                var counts = TrialComparison.Parse(await owner.Send(TrialComparison.Request(null)), null, review);
                if (!Current()) return;
                body.Children.Add(ComparisonTable(counts.Current, counts.Selected, "選んだ ZIP"));
            }
            catch (Exception)
            {
                if (!Current()) return;
                body.Children.Add(Paragraph(review.Summary));
                body.Children.Add(InspectorNote("試用版の件数を確認できなかったため、ZIP の件数だけを表示しています。"));
            }
            body.Children.Add(Paragraph("検査が完了しました。現在のライブラリは変更していません。復元できるのは新規作成前だけです。既存のライブラリへの上書きや統合はできません。"));
            body.Children.Add(InspectorNote("購入履歴やアカウント情報は暗号化されていません。ZIP は本人だけが使う同期対象外の場所に保管し、素材や Unity プロジェクトの本体、改変履歴は別に保全してください。ログイン状態や接続鍵は引き継げません。"));
            var dialog = Prompt("引き継ぎ用 ZIP の検査結果", new ScrollViewer { Content = body, MaxHeight = 420 }, "閉じる");
            dialog.CloseButtonText = "";
            dialog.SecondaryButtonText = "別の ZIP を検査…";
            if (await dialog.ShowAsync() != ContentDialogResult.Secondary) return;
        }
    }
}
