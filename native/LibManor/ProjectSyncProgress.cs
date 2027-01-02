using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private static void PaintSyncProgress(ProgressBar bar, SyncProgressDisplay value)
    {
        bar.IsIndeterminate = value.Maximum <= 0;
        bar.Maximum = Math.Max(1, value.Maximum);
        bar.Value = value.Value;
        AutomationProperties.SetName(bar, value.Label);
    }

    // Foreground operations occupy the host's request channel. Read their
    // progress from the unsolicited messages, scoped to just this command.
    private async Task<JsonElement> SendSyncCommand(JsonObject request, string description)
    {
        var owner = Host;
        var queue = DispatcherQueue;
        bool finished = false;
        var prior = FileProgress.Visibility;
        var previousName = AutomationProperties.GetName(FileProgress);
        void Report(JsonElement step) => queue.TryEnqueue(() =>
        {
            if (finished || owner != client.Host || !IsLoaded || step.Flag("background")) return;
            var value = SyncProgressDisplay.Read(step) ?? new SyncProgressDisplay(description, 0, 0);
            if (Notice.Severity == InfoBarSeverity.Informational && Notice.IsOpen) Notice.Message = value.Label;
            PaintSyncProgress(FileProgress, value);
        });
        LiveMessage(description, InfoBarSeverity.Informational);
        PaintSyncProgress(FileProgress, new(description, 0, 0));
        FileProgress.Visibility = Visibility.Visible;
        owner.SyncProgress += Report;
        try { return await owner.Send(request); }
        finally
        {
            finished = true;
            owner.SyncProgress -= Report;
            FileProgress.Visibility = prior;
            FileProgress.IsIndeterminate = true;
            AutomationProperties.SetName(FileProgress, previousName);
            if (owner == client.Host && Notice.Severity == InfoBarSeverity.Informational) Notice.IsOpen = false;
        }
    }

    private static void PaintSyncSteps(StackPanel panel, JsonElement status)
    {
        var steps = status.Rows("progress");
        int index = 0;
        foreach (var step in steps)
        {
            if (SyncProgressDisplay.Read(step) is not { } value) continue;
            if (index == panel.Children.Count)
            {
                panel.Children.Add(InspectorNote(""));
                panel.Children.Add(new ProgressBar());
            }
            var caption = (TextBlock)panel.Children[index++];
            if (caption.Text != value.Label) caption.Text = value.Label;
            PaintSyncProgress((ProgressBar)panel.Children[index++], value);
        }
        while (panel.Children.Count > index) panel.Children.RemoveAt(panel.Children.Count - 1);
        panel.Visibility = If(index != 0);
    }

    // Never reissue 'status' from the timer. It creates a new review and
    // would invalidate the user's pending confirmation and history previews.
    private async Task<ContentDialogResult> ShowSyncMonitor(ContentDialog dialog, StackPanel panel,
        UnityProject? selected, JsonElement session, Dictionary<long, Action<JsonElement>> observers)
    {
        string revision = session.Text("revision");
        if (observers.Count == 0 || revision.Length == 0) return await dialog.ShowAsync();
        var owner = Host;
        var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1) };
        bool closed = false;
        async void Poll(object? sender, object args)
        {
            timer.Stop();
            if (closed || owner != client.Host || !IsLoaded) return;
            try
            {
                var update = await owner.Send(new JsonObject
                {
                    ["op"] = "syncWork", ["action"] = "progress", ["id"] = selected?.Id, ["revision"] = revision
                });
                if (closed || owner != client.Host || !IsLoaded) return;
                var changed = update.Rows("statuses").ToDictionary(s => s.Number("targetIndex"));
                foreach (var (key, paint) in observers) paint(changed[key]);
                timer.Start();
            }
            catch (Exception)
            {
                if (closed || owner != client.Host || !IsLoaded) return;
                foreach (var paint in observers.Values) paint(default);
                panel.Children.Insert(0, InspectorNote("進捗を確認できません。「読み直す」で最新の状態を確認してください。"));
            }
        }
        timer.Tick += Poll;
        timer.Start();
        try { return await dialog.ShowAsync(); }
        finally { closed = true; timer.Stop(); timer.Tick -= Poll; }
    }
}
