using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private static bool IsTrial => DesktopHost.IsTrial;
    private bool recoveryBusy, canRecover, retryWithNewHost;
    private bool InRecovery => RescueHost?.Content != null;

    private void RescueTrial(object sender, RoutedEventArgs e) => OpenRecovery();

    private void OpenRecovery() => OpenRecovery(null, null);

    private void OpenRecovery(HistoryStoreTarget? target, Action? returned)
    {
        if (!IsTrial || busy || InRecovery || client.Host is not { } host) return;
        var view = HistoryRecovery(host, () =>
        {
            if (recoveryBusy || !InRecovery) return;
            RescueHost.Visibility = Visibility.Collapsed;
            RescueHost.Content = null;
            busy = false;
            ShowTrialWelcome(!ready);
            if (ready)
            {
                Fit();
                if (openPending) DispatcherQueue.TryEnqueue(OpenFromExtension);
            }
            else TrialRetry.Focus(FocusState.Programmatic);
            returned?.Invoke();
        }, target);
        // Keep the current settings view alive but suspend other shell actions.
        busy = true;
        ResetNotices();
        ShowTrialWelcome(true);
        TrialWelcome.Visibility = Visibility.Collapsed;
        RescueHost.Content = view;
        RescueHost.Visibility = Visibility.Visible;
    }

    private void ShowTrialWelcome(bool show)
    {
        TrialWelcome.Visibility = If(show);
        Rail.Visibility = SearchArea.Visibility = PanelLauncher.Visibility = If(!show);
        MainToggle.Visibility = Previous.Visibility = Next.Visibility = If(!show);
    }

    private TrialCopyReview? trialReview;
    private TrialCopyReview? confirmedTrialCopy;
    private TrialCopySource? lastTrialSource;
    private string? trialSetupProblem;
    private bool trialPreparing;
    private TrialTransferReview? zipReview;
    private string? zipTransferId, zipReceipt;

    private void ClearZipReview()
    {
        zipReview = null;
        TrialZipReview.Visibility = TrialZipCancel.Visibility = Visibility.Collapsed;
        TrialZipName.Text = TrialZipSummary.Text = "";
    }

    private void TrialWaiting(string message)
    {
        ClearZipReview();
        trialReview = null;
        trialSourceReview = null;
        TrialChangesPanel.Visibility = Visibility.Collapsed;
        TrialTitle.Text = "ライブラリを準備する";
        TrialReviewPanel.Visibility = TrialChoices.Visibility = TrialRetry.Visibility = TrialRescue.Visibility = Visibility.Collapsed;
        TrialCopy.Visibility = Visibility.Collapsed;
        TrialProgress.Visibility = TrialStatus.Visibility = Visibility.Visible;
        TrialProgress.IsIndeterminate = true;
        TrialProgress.Value = 0;
        TrialStatus.Text = message;
    }

    private static string TrialProblem(Exception error) => error is InvalidOperationException ? error.Message :
        "ライブラリの準備に失敗しました。保存先とホストを確認してください。";

    private void TrialFailed(Exception error)
    {
        ClearZipReview();
        ready = false;
        retryWithNewHost = true;
        trialReview = null;
        trialSourceReview = null;
        TrialChangesPanel.Visibility = Visibility.Collapsed;
        ShowTrialWelcome(true);
        TrialReviewPanel.Visibility = TrialProgress.Visibility = TrialChoices.Visibility = Visibility.Collapsed;
        TrialTitle.Text = "ライブラリを開けません";
        TrialRescue.Visibility = If(canRecover);
        TrialRetry.Visibility = TrialStatus.Visibility = Visibility.Visible;
        TrialStatus.Text = TrialProblem(error);
    }

    private async Task<bool> TrialReady()
    {
        TrialWaiting("試用版の保存先を確認しています…");
        bool deferred = deferTrialSourceOnce;
        deferTrialSourceOnce = false;
        if (!deferred) trialSourceNotice = null;
        // Recheck the DB under a fresh lease after an uncertain write or a recovery-only session.
        if (retryWithNewHost)
        {
            if (await Host.StopAsync() is { } reason) throw new InvalidOperationException(reason);
            retryWithNewHost = false;
        }
        canRecover = false;
        var hello = await Host.HelloAsync();
        if (!hello.TryGetProperty("ready", out var existing) || existing.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidOperationException("試用版のライブラリがあるか確認できません。もう一度確認してください。");
        canRecover = existing.GetBoolean() && hello.Text("historyBuild").Length > 0 &&
            hello.Rows("capabilities").Any(c => c.GetString() == "historyRecovery");
        if (hello.Flag("recoveryOnly"))
        {
            TrialFailed(new InvalidOperationException(hello.Text("recoveryReason") is { Length: > 0 } error ?
                error : "試用版の保存先を確認してください。"));
            return false;
        }
        if (existing.GetBoolean())
        {
            existingTrialFound = true;
            if (!deferred && confirmedTrialCopy == null && !createdEmptyForSetup && trialSetupProblem == null &&
                !await CheckTrialSourceOnStartup()) return false;
        }
        else if (existingTrialFound)
            throw new InvalidOperationException("使用中の試用版のライブラリが見つかりません。保存先を確認してください。");
        if (existing.GetBoolean()) return true;
        zipReceipt = null;
        confirmedTrialCopy = null;
        ShowTrialChoices(trialSetupProblem);
        trialSetupProblem = null;
        return false;
    }

    private void ShowTrialChoices(string? problem = null)
    {
        bool fromZip = zipReview != null || zipTransferId != null;
        ClearZipReview();
        trialReview = null;
        TrialTitle.Text = "ライブラリを準備する";
        TrialReviewPanel.Visibility = TrialProgress.Visibility = TrialStatus.Visibility = Visibility.Collapsed;
        TrialChoices.Visibility = Visibility.Visible;
#if WINDOWS
        TrialEditionCheck.Child = EditionCheck(firstRun: true, out _);
        TrialEditionCheck.Visibility = Visibility.Visible;
#endif
        TrialChoiceError.Message = problem ?? "";
        TrialChoiceError.Visibility = If(problem != null);
        TrialChoiceError.IsOpen = problem != null;
        TrialWelcome.ChangeView(null, 0, null, true);
        var previous = lastTrialSource == TrialCopySource.Legacy ? TrialLegacy :
            lastTrialSource == TrialCopySource.Preview ? TrialPreview : TrialInspect;
        TrialOtherSources.IsExpanded = previous != TrialInspect;
        if (fromZip) TrialZip.Focus(FocusState.Programmatic);
        else previous.Focus(FocusState.Programmatic);
    }

    private async void InspectTrial(object sender, RoutedEventArgs e)
    {
        if (busy || ready || !IsTrial || InRecovery) return;
        // Rechecking consumes the old review. Capture its source first.
        if (sender is not Button button) return;
        var source = button == TrialRecheck ? trialReview?.Source :
            TrialChoices.Visibility != Visibility.Visible ? null :
            button == TrialInspect ? TrialCopySource.LibManor :
            button == TrialLegacy ? TrialCopySource.Legacy :
            button == TrialPreview ? TrialCopySource.Preview : null;
        if (source == null) return;
        lastTrialSource = source;
        busy = true;
        try
        {
            TrialWaiting($"{source.Label} の商品と画像、試用版の保存先の空き容量を確認しています…");
            var review = TrialCopyReview.Parse(await Host.Send(source.InspectRequest()), source);
            ShowTrialReview(review);
        }
        catch (Exception error)
        {
            // An inspection never writes the trial library. The other startup choice is still available.
            ShowTrialChoices($"{source.Label} の確認　{TrialProblem(error)}");
        }
        finally { busy = false; }
    }

    private static void ShowTrialBytes(TextBlock text, long bytes)
    {
        text.Text = TrialCopyReview.FormatBytes(bytes);
        ToolTipService.SetToolTip(text, $"{bytes:N0} バイト");
    }

    private void SizeTrialActions(object sender, SizeChangedEventArgs e)
    {
        TrialActions.Orientation = e.NewSize.Width < 380 ? Orientation.Vertical : Orientation.Horizontal;
    }

    private void ShowTrialReview(TrialCopyReview review)
    {
        trialReview = review;
        TrialProgress.Visibility = TrialStatus.Visibility = Visibility.Collapsed;
        TrialTitle.Text = "コピーする内容を確認";
        TrialSource.Text = $"この PC の {review.Source.Label} から商品 {review.Products:N0} 件（除外中を含む）と画像 {review.Files - 1:N0} 件（{TrialCopyReview.FormatBytes(review.ImageBytes)}）をコピーします。元のライブラリは変更しません。他の版のデータは取り込まれません。コピー後は別の版に切り替えられません。\n" +
            "Unity プロジェクトは元の場所を参照します。Unity で Import を確定すると、そのプロジェクトに反映されます。";
        TrialRegistrationCounts.Text = review.Counts?.Summary ?? "";
        TrialRegistrations.Visibility = If(review.Counts != null);
        var root = Path.GetPathRoot(DesktopHost.TrialDirectory);
        TrialDestination.Text = root is { Length: >= 2 } && char.IsAsciiLetter(root[0]) && root[1] == ':'
            ? $"試用版の保存先　{root[0]} ドライブ" : "試用版の保存先";
        ToolTipService.SetToolTip(TrialDestination, DesktopHost.TrialDirectory);
        ShowTrialBytes(TrialRequired, review.Bytes);
        ShowTrialBytes(TrialAvailable, review.AvailableBytes);
        TrialBalanceLabel.Text = review.CanCopy ? "必要量を差し引いた残り" : "不足している容量";
        ShowTrialBytes(TrialBalance, review.CanCopy ? review.AvailableBytes - review.Bytes : review.ShortfallBytes);
        TrialShortage.Message = review.CanCopy ? "" :
            "保存先に空きを確保し、「空き容量を再確認」を押してください。コピーはまだ始まっていません。";
        TrialShortage.Visibility = If(!review.CanCopy);
        TrialShortage.IsOpen = !review.CanCopy;
        TrialCopy.Visibility = If(review.CanCopy);
        TrialReviewPanel.Visibility = Visibility.Visible;
        TrialWelcome.ChangeView(null, 0, null, true);
        TrialRecheck.Focus(FocusState.Programmatic);
    }

    private void LeaveTrialReview(object sender, RoutedEventArgs e)
    {
        if (!busy && !ready && (trialReview != null || zipReview != null)) ShowTrialChoices();
    }

    private void TrialKeyDown(object sender, KeyRoutedEventArgs e)
    {
        if (busy || ready || (trialReview == null && zipReview == null) || e.Handled) return;
        if (e.Key == VirtualKey.Escape || e.Key == VirtualKey.GoBack || e.Key == VirtualKey.Left && Down(VirtualKey.Menu))
        {
            ShowTrialChoices();
            e.Handled = true;
        }
    }

    private async void CopyTrial(object sender, RoutedEventArgs e) => await PrepareTrial(true);
    private async void StartEmptyTrial(object sender, RoutedEventArgs e) => await PrepareTrial(false);

    private async Task<JsonElement> RunTrialZip(JsonObject request, string title)
    {
        TrialWaiting("ファイルと保存先を確認しています…");
        TrialTitle.Text = title;
        zipTransferId = request["transferId"]!.GetValue<string>();
        TrialZipCancel.Content = "中止";
        TrialZipCancel.IsEnabled = true;
        TrialZipCancel.Visibility = Visibility.Visible;
        try { return await Host.Send(request); }
        finally
        {
            zipTransferId = null;
            TrialZipCancel.Visibility = Visibility.Collapsed;
        }
    }

    private void CancelTrialZip(object sender, RoutedEventArgs e)
    {
        if (zipTransferId == null || !TrialZipCancel.IsEnabled) return;
        TrialZipCancel.IsEnabled = false;
        TrialZipCancel.Content = "中止しています…";
        Host.CancelTransfer(zipTransferId);
    }

    private async void InspectTrialZip(object sender, RoutedEventArgs e)
    {
        if (busy || ready || !IsTrial || InRecovery || TrialChoices.Visibility != Visibility.Visible) return;
        busy = true;
        lastTrialSource = null;
        try
        {
            if (await PickTrialTransferZip() is not { Length: > 0 } path) return;
            var request = TrialTransferReview.InspectRequest(path);
            zipReview = TrialTransferReview.Parse(await RunTrialZip(request, "引き継ぎ用 ZIP を検査しています"));
            TrialProgress.Visibility = TrialStatus.Visibility = Visibility.Collapsed;
            TrialTitle.Text = "復元する内容を確認";
            TrialZipName.Text = InspectionDisplay.Label(Path.GetFileName(path));
            TrialZipSummary.Text = zipReview.Summary;
            TrialZipReview.Visibility = Visibility.Visible;
            TrialWelcome.ChangeView(null, 0, null, true);
            TrialZipBack.Focus(FocusState.Programmatic);
        }
        catch (Exception error)
        {
            ShowTrialChoices(TrialProblem(error));
            TrialZip.Focus(FocusState.Programmatic);
        }
        finally { busy = false; }
    }

    private async void RestoreTrialZip(object sender, RoutedEventArgs e)
    {
        if (busy || ready || !IsTrial || InRecovery || TrialZipReview.Visibility != Visibility.Visible ||
            zipReview is not { } reviewed) return;
        busy = true;
        try
        {
            var result = await RunTrialZip(reviewed.RestoreRequest(), "引き継ぎ用 ZIP を復元しています");
            TrialCopyReview.RequireReady(result);
            zipReceipt = reviewed.Summary;
        }
        catch (Exception error)
        {
            // A lost reply can mean the private stage was already committed.
            // Reopen with a fresh lease before offering any other setup choice.
            trialSetupProblem = TrialProblem(error);
            retryWithNewHost = true;
        }
        finally { busy = false; }
        await LoadLibrary();
    }

    private bool ShowTrialOpening()
    {
        if (trialSourceNotice != null)
        {
            OfferTrialSourceRecheck(trialSourceNotice);
            return true;
        }
        // Called only after the library has actually loaded. Never display the
        // old error text (which may include paths) as a successful receipt.
        bool uncertain = trialSetupProblem != null;
        bool copied = !uncertain && zipReceipt == null && confirmedTrialCopy is { CanCopy: true };
        var message = TrialCopyReview.OpeningMessage(confirmedTrialCopy, uncertain);
        if (!uncertain && zipReceipt != null) message = "引き継ぎ用 ZIP から復元しました。\n" + zipReceipt;
        zipReceipt = null;
        confirmedTrialCopy = null;
        trialSetupProblem = null;
        if (message == null) return false;
        if (uncertain)
            LiveMessage(message, InfoBarSeverity.Warning,
                actions: [new("インポートを開く", () => Navigate(new(Screen.Import)))]);
        else
        {
            var actions = new List<NoticeCommand>();
            // Use the loaded catalog. The preview also counts folders and
            // excluded products, which need not appear in the saved list.
            if (copied && workspace.State.Items.Any(item => item.Saved))
                actions.Add(new("保存済みのアセット", () =>
                    Navigate(new(Screen.Assets), () => workspace.ApplyFilters("", scope: AssetScope.Saved))));
            actions.Add(new("プロジェクト一覧", () => Navigate(new(Screen.Projects))));
            actions.Add(new("保存先を指定", () => LiveWork("保存先を指定", PickLibraryFolder)));
            // Keep the one-time copy receipt until an action or dismissal,
            // including when another notification briefly takes its place.
            ShowResultNotice(message, InfoBarSeverity.Success, actions.ToArray(), persist: copied);
        }
        return true;
    }

    private async Task PrepareTrial(bool copy)
    {
        if (busy || ready || !IsTrial || InRecovery) return;
        if (copy ? trialReview is not { CanCopy: true } : TrialChoices.Visibility != Visibility.Visible) return;
        var reviewed = copy ? trialReview : null;
        busy = true;
        try
        {
            if (!copy && !await ConfirmLive("空のライブラリで始めますか？",
                "空のライブラリを作成します。作成後は他の版のライブラリを上書きコピーできません。", "作成"))
                return;
            lastTrialSource = reviewed?.Source;
            TrialWaiting(reviewed != null ? $"{reviewed.Source.Label} と保存先の空き容量をもう一度確認しています…" : "空のライブラリを作成しています…");
            trialPreparing = true;
            var result = await Host.Send(reviewed != null ? reviewed.CopyRequest() :
                new JsonObject { ["op"] = "trialStart", ["mode"] = "empty" });
            TrialCopyReview.RequireReady(result);
            createdEmptyForSetup = !copy;
            confirmedTrialCopy = reviewed;
        }
        catch (Exception error)
        {
            // Do not repeat a write after a lost reply. Only offer the choices
            // again if the freshly negotiated host confirms that nothing exists.
            trialSetupProblem = reviewed == null ? TrialProblem(error) : $"{reviewed.Source.Label} のコピー　{TrialProblem(error)}";
            retryWithNewHost = true;
        }
        finally { trialPreparing = false; busy = false; }
        await LoadLibrary();
    }

    internal async Task<bool> PrepareClose()
    {
        if (recoveryBusy || (busy && !InRecovery))
        {
            LiveMessage("実行中の処理が終わってから閉じてください。", InfoBarSeverity.Warning);
            return false;
        }
        busy = true;
        IsEnabled = false;
        // A checkbox change does not schedule an ordinary layout preference write.
        SavePreferences();
        try
        {
            if (client.Host != null && await Host.StopAsync() is { } reason)
            {
                busy = false;
                IsEnabled = true;
                LiveMessage(reason, InfoBarSeverity.Warning);
                return false;
            }
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException)
        {
            // Window.Closed closes the input pipe even when the host has already exited.
        }
        return true;
    }
}
