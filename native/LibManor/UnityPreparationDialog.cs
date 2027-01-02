using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private Action<int, int>? unityPreparationProgress;

    private async Task<(bool Stopped, bool Back, T Value)> AwaitUnityPreparation<T>(
        DesktopHost owner, Task<T> request, bool canBack, string source, int count,
        string? reviewId = null, bool set = false, DesktopHost.ReviewSession? session = null,
        string phase = "渡す先と必要なファイルを確認しています")
    {
        var operation = new UnityPreparation(canBack,
            reviewId == null ? null : () => owner.CancelInspection(reviewId, review: true),
            reviewId == null ? null : () => session!.Send(new JsonObject { ["op"] = "cancelReview", ["requestId"] = reviewId }));
        return await WaitForPreparation(owner, request, operation, source, count, reviewId != null, set, phase);
    }

    private async Task<(bool Stopped, bool Back, T Value)> WaitForPreparation<T>(
        DesktopHost owner, Task<T> request, UnityPreparation operation, string source, int count, bool inspecting, bool set,
        string phase)
    {
        try
        {
            if (!request.IsCompleted && await Task.WhenAny(request, Task.Delay(400)) != request &&
                !request.IsCompleted && IsLoaded && client.Host == owner)
                await ShowPreparation();
        }
        catch
        {
            operation.Stop(false);
            await operation.Finish(request);
            throw;
        }
        if (!IsLoaded || client.Host != owner) operation.Stop(false);
        return await operation.Finish(request);

        async Task ShowPreparation()
        {
            var body = new StackPanel { Spacing = 10 };
            var name = InspectorHeading(UnityArchiveSelection.DisplayEntry(source), 15);
            name.MaxLines = 2;
            name.TextTrimming = TextTrimming.CharacterEllipsis;
            body.Children.Add(name);
            var status = InspectorNote($"{phase}…（{count:N0} 件）");
            AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
            body.Children.Add(status);
            var bar = new ProgressBar { IsIndeterminate = true };
            AutomationProperties.SetName(bar, phase);
            body.Children.Add(bar);
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot, Title = set ? "マイセットを Unity に渡す" : "Unityで開く",
                Content = body, DefaultButton = ContentDialogButton.None,
                SecondaryButtonText = operation.CanBack ? "戻る" : "", CloseButtonText = "中止"
            };
            bool finished = false;
            dialog.Closing += (_, args) =>
            {
                if (finished) return;
                args.Cancel = true;
                operation.Stop(args.Result == ContentDialogResult.Secondary);
                dialog.IsSecondaryButtonEnabled = false;
                status.Text = operation.Back ? "選択画面に戻っています…" : "中止しています…";
                bar.IsIndeterminate = true;
            };
            void Update(int current, int total)
            {
                if (finished || operation.Stopped || total <= 0) return;
                bar.Maximum = total;
                bar.Value = Math.Clamp(current, 0, total);
                bar.IsIndeterminate = false;
                status.Text = $"{phase}　{current:N0} / {total:N0}";
            }
            var progress = FileProgress.Visibility;
            FileProgress.Visibility = Visibility.Collapsed;
            if (inspecting) unityPreparationProgress = Update;
            try
            {
                var shown = dialog.ShowAsync();
                // Observe the reply (and any error) only after the dialog has
                // closed. A following picker must not compete for the XamlRoot.
                await Task.WhenAny(request);
                finished = true;
                dialog.Hide();
                await shown;
            }
            finally
            {
                unityPreparationProgress = null;
                FileProgress.Visibility = progress;
            }
        }
    }
}
