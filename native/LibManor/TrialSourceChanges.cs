using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private const string SourceCheckFailed = "引き継ぎ元の変更を確認できませんでした。試用版はそのまま使えます。";
    private const string SourceAckFailed = "確認結果を記録できたか確認できませんでした。引き継ぎ元が再び変更された可能性もあります。もう一度確認してください。";
    private const string SourceDeferred = "引き継ぎ元の確認を保留しました。試用版のデータを使っています。";
    private const string SourceExplanation = "引き継ぎ元の変更は取り込まず、両方のデータをそのまま残します。続けると今回の変更を確認済みにし、次の変更があったときにお知らせします。";
    private TrialSourceStatus? trialSourceReview;
    private Button? trialCompareChanges;
    private string? trialSourceNotice;
    private bool deferTrialSourceOnce, existingTrialFound;

    private async Task<TrialSourceStatus?> ReadTrialSource()
    {
        try { return TrialSourceStatus.Parse(await Host.Send(new JsonObject { ["op"] = "trialSourceStatus" })); }
        catch (Exception) { return null; } // A failed comparison must not prevent opening the trial.
    }

    private async Task<bool> AcknowledgeTrialSource(TrialSourceStatus review)
    {
        try
        {
            TrialSourceStatus.RequireAcknowledged(await Host.Send(review.AcknowledgeRequest()));
            return true;
        }
        catch (Exception) { return false; } // Never replay a write after a lost reply.
    }

    private async Task<bool> CheckTrialSourceOnStartup()
    {
        TrialStatus.Text = "引き継ぎ元の変更を確認しています…";
        var status = await ReadTrialSource();
        if (status is { State: "changed" })
        {
            ShowTrialChanges(status);
            return false;
        }
        if (status == null || status.State is "missing" or "unavailable")
            trialSourceNotice = status?.Message ?? SourceCheckFailed;
        return true;
    }

    private void SizeTrialChangeActions(object sender, SizeChangedEventArgs e)
    {
        TrialChangeActions.Orientation = e.NewSize.Width < 410 ? Orientation.Vertical : Orientation.Horizontal;
    }

    private void ShowTrialChanges(TrialSourceStatus? review)
    {
        trialSourceReview = review;
        TrialProgress.Visibility = TrialStatus.Visibility = Visibility.Collapsed;
        TrialTitle.Text = "引き継ぎ元のデータをご確認ください";
        TrialChangesSummary.Text = review?.Message ?? SourceAckFailed;
        TrialChangesNote.Text = review != null ? SourceExplanation :
            "再確認すると、現在の引き継ぎ元と試用版に残っている確認記録を照合します。データは上書きしません。";
        TrialAcceptChanges.Visibility = If(review != null);
        if (trialCompareChanges == null)
        {
            trialCompareChanges = new Button();
            trialCompareChanges.Click += DecideTrialChanges;
            TrialChangesPanel.Children.Insert(TrialChangesPanel.Children.IndexOf(TrialChangesSummary) + 1, trialCompareChanges);
        }
        trialCompareChanges.Visibility = If(review != null);
        trialCompareChanges.Content = review == null ? "" : CompareSourceLabel(review);
        TrialChangesPanel.Visibility = Visibility.Visible;
        TrialWelcome.ChangeView(null, 0, null, true);
        TrialRecheckChanges.Focus(FocusState.Programmatic);
    }

    private static string CompareSourceLabel(TrialSourceStatus review) =>
        $"{review.ChangedSource.Label} と登録件数を比較";

    // trialCompare consumes the host's previous change review, even on failure.
    // Both callers must read the source again before offering acknowledgement.
    private async Task CompareChangedSource(TrialSourceStatus review)
    {
        var source = review.ChangedSource;
        var owner = Host;
        var body = new StackPanel { Spacing = 12, Width = Math.Clamp(ActualWidth - 128, 230, 454) };
        try
        {
            var counts = TrialComparison.Parse(await owner.Send(TrialComparison.Request(source)), source);
            body.Children.Add(Paragraph("現在の登録件数です。コピーした時点からの増減は分かりません。"));
            body.Children.Add(ComparisonTable(counts.Current, counts.Selected, source.Label));
        }
        catch (Exception)
        {
            body.Children.Add(Paragraph($"{source.Label} と試用版の件数を比較できませんでした。コピー元をトレイからも終了し、もう一度お試しください。"));
        }
        if (!IsLoaded || owner != client.Host) return;
        body.Children.Add(InspectorNote("どちらのライブラリも変更していません。閉じるとコピー元の変更を再確認します。"));
        var dialog = Prompt("コピー元と試用版の登録件数", new ScrollViewer { Content = body, MaxHeight = 420 }, "閉じる");
        dialog.CloseButtonText = "";
        await dialog.ShowAsync();
    }

    private async void DecideTrialChanges(object sender, RoutedEventArgs e)
    {
        if (busy || ready || !IsTrial || InRecovery || TrialChangesPanel.Visibility != Visibility.Visible) return;
        if (sender is not Button button) return;
        if (button == TrialAcceptChanges && trialSourceReview is { } review)
        {
            busy = true;
            try
            {
                TrialWaiting("引き継ぎ元の変更をもう一度照合しています…");
                if (!await AcknowledgeTrialSource(review))
                {
                    ShowTrialChanges(null);
                    return;
                }
            }
            finally { busy = false; }
        }
        else if (button == trialCompareChanges && trialSourceReview is { } compare)
        {
            busy = true;
            try
            {
                TrialWaiting("コピー元と試用版の登録件数を比較しています…");
                await CompareChangedSource(compare);
            }
            catch (Exception)
            {
                if (IsLoaded) TrialFailed(new InvalidOperationException("比較結果を表示できませんでした。コピー元の変更を再確認してください。"));
                return;
            }
            finally { busy = false; }
            if (!IsLoaded) return;
        }
        else if (button == TrialDeferChanges)
        {
            deferTrialSourceOnce = true;
            trialSourceNotice = trialSourceReview == null ? SourceAckFailed : SourceDeferred;
        }
        else if (button != TrialRecheckChanges) return;
        await LoadLibrary();
    }

    private void OfferTrialSourceRecheck(string message)
    {
        trialSourceNotice = message;
        LiveMessage(message, InfoBarSeverity.Warning, actions: [
            new("再確認", () => LiveWork("引き継ぎ元の変更を確認", CheckTrialSourceManually))]);
    }

    private async Task CheckTrialSourceManually()
    {
        if (!IsTrial || !ready || InRecovery || client.Host is not { } owner) return;
        // A check launched from Settings supersedes the same warning queued by LiveWork.
        if (trialSourceNotice != null) notices.Remove(trialSourceNotice);
        trialSourceNotice = null;
        while (true)
        {
            var status = await ReadTrialSource();
            if (!IsLoaded || client.Host != owner) return;
            if (status == null || status.State is "missing" or "unavailable")
            {
                OfferTrialSourceRecheck(status?.Message ?? SourceCheckFailed);
                return;
            }
            if (status.State == "none")
            {
                await CompareTrialRegistrations(status.Message);
                return;
            }
            if (status.State != "changed")
            {
                LiveMessage(status.Message);
                return;
            }
            var compare = new Button { Content = CompareSourceLabel(status) };
            var body = new StackPanel { Spacing = 12, Children =
                { Paragraph(status.Message), compare, Paragraph(SourceExplanation) } };
            var dialog = Prompt("引き継ぎ元のデータをご確認ください", body, "試用版で続ける", true);
            bool compareRequested = false;
            compare.Click += (_, _) => { compareRequested = true; dialog.Hide(); };
            dialog.CloseButtonText = "後で確認";
            dialog.SecondaryButtonText = "再確認";
            var answer = await dialog.ShowAsync();
            if (!IsLoaded || client.Host != owner) return;
            if (compareRequested)
            {
                await CompareChangedSource(status);
                if (!IsLoaded || !ready || InRecovery || client.Host != owner) return;
                continue;
            }
            if (answer == ContentDialogResult.Secondary) continue;
            if (answer != ContentDialogResult.Primary) OfferTrialSourceRecheck(SourceDeferred);
            else if (!await AcknowledgeTrialSource(status)) OfferTrialSourceRecheck(SourceAckFailed);
            else LiveMessage("引き継ぎ元の変更を確認済みにしました。試用版のデータはそのままです。");
            return;
        }
    }
}
