using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private event Action<bool>? ClassificationRunning;
    private DesktopHost.Extraction? dismissedClassification;

    private Button ClassificationButton(string label, ClassificationTarget target)
    {
        var button = Operation(label, () => ClassifyLive(target));
        void Update(bool running) => button.IsEnabled = !running;
        button.Loaded += (_, _) =>
        {
            ClassificationRunning -= Update;
            ClassificationRunning += Update;
            Update(client.Host?.Classification is { Running: true });
        };
        button.Unloaded += (_, _) => ClassificationRunning -= Update;
        return button;
    }

    private void ShowClassification()
    {
        var run = client.Host?.Classification;
        ClassificationRunning?.Invoke(run is { Running: true });
        if (run == null || ReferenceEquals(run, dismissedClassification) || run.State == "done")
        {
            ClassificationBand.Visibility = Visibility.Collapsed;
            ClassificationStop.Tag = null;
            return;
        }
        ClassificationBand.Visibility = Visibility.Visible;
        ClassificationStop.Tag = run;
        ClassificationStop.Content = run.Running ? "分類を中止" : "閉じる";
        ClassificationStop.IsEnabled = !run.Running || run.CanStop;
        ClassificationStop.Visibility = If(!run.Running || run.CanStop || run.Stopping);
        ClassificationProgress.Visibility = If(run.Running);
        ClassificationProgress.IsIndeterminate = run.Total <= 0 || run.Current >= run.Total;
        ClassificationProgress.Maximum = Math.Max(1, run.Total);
        ClassificationProgress.Value = Math.Clamp(run.Current, 0, Math.Max(0, run.Total));
        ClassificationLabel.Text = run.State switch
        {
            "cancelled" => "分類を中止しました。処理済みの分類は残ります。",
            "disconnected" => "接続が切れたため、分類結果を確認できません。ライブラリを読み直してください。",
            "running" when run.Stopping && run.Total > 0 && run.Current >= run.Total =>
                "中止を受け付けました。処理済みの分類結果を整理しています…",
            "running" when run.Stopping => "分類を中止しています…",
            "running" when run.Total <= 0 => "分類する商品を確認しています…",
            "running" when run.Current >= run.Total => $"分類結果を整理しています　{run.Total:N0} / {run.Total:N0} 件",
            "running" => $"商品を分類しています　{run.Current:N0} / {run.Total:N0} 件",
            _ => "分類を完了できませんでした。インポート画面で分類の状態を確認してください。"
        };
    }

    private void StopClassification(object sender, RoutedEventArgs args)
    {
        if (ClassificationStop.Tag is not DesktopHost.Extraction shown) return;
        if (!shown.Running) dismissedClassification = shown;
        else if (shown.CanStop) client.Host?.StopClassification(shown.Id);
        ShowClassification();
    }
}
