using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private PurchaseReadState purchaseRead = new();

    private async Task ReadPurchaseHistory(bool full)
    {
        var library = client;
        if (full && !await ConfirmLive("購入履歴を最初から読み直しますか？",
            "BOOTH の注文一覧を最初から順番に確認します。途中で中止できます。", "読み直す")) return;
        if (library != client) return;
        var read = purchaseRead;
        await ReadPurchaseReport(read, full);
        if (library != client) return;
        await ReloadLive();
        if (library == client && read.Message != "")
            LiveMessage(read.Message, read.Warning ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
    }

    private async Task ReadPurchaseReport(PurchaseReadState read, bool full)
    {
        var owner = Host;
        var queue = DispatcherQueue;
        void Progress(string job, int current, int total, string state)
        {
            if (job != "booth-purchases" || state != "running") return;
            queue.TryEnqueue(() =>
            {
                if (client.Host == owner && purchaseRead == read) read.Update(current, total);
            });
        }
        read.Start(() =>
        {
            if (client.Host != owner || purchaseRead != read) return;
            owner.Cancel();
            Notice.Message = "購入履歴の読み込みを中止しています…";
            Notice.ClearValue(InfoBar.ActionButtonProperty);
        });
        var stop = LiveButton("中止", read.Stop);
        Notice.ActionButton = stop;
        owner.Progress += Progress;
        JsonElement? report = null;
        try
        {
            report = await owner.Send(new JsonObject { ["op"] = "purchases", ["full"] = full });
        }
        finally
        {
            owner.Progress -= Progress;
            if (Notice.ActionButton == stop) Notice.ClearValue(InfoBar.ActionButtonProperty);
            read.Finish(report);
        }
    }

    private StackPanel PurchaseReadPanel(CommandStrip? header = null)
    {
        var read = purchaseRead;
        var enabled = header?.Children.OfType<Control>().Where(c => c.IsEnabled).ToArray() ?? [];
        var panel = new StackPanel { Spacing = 6 };
        var text = Paragraph("", 13);
        text.IsTextSelectionEnabled = true;
        AutomationProperties.SetLiveSetting(text, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        var bar = new ProgressBar { Minimum = 0 };
        AutomationProperties.SetName(bar, "購入履歴の読み込み");
        var stop = LiveButton("中止", read.Stop);
        AutomationProperties.SetName(stop, "購入履歴の読み込みを中止");
        var close = FileLink("結果を閉じる", read.Dismiss);
        panel.Children.Add(LibraryPages.Band(text, PurchaseActions(stop, close), 440));
        panel.Children.Add(bar);
        void Render()
        {
            panel.Visibility = If(read.Message != "");
            foreach (var control in enabled) control.IsEnabled = !read.Running;
            text.Text = read.Message;
            stop.Visibility = If(read.Running);
            stop.IsEnabled = read.CanStop;
            close.Visibility = If(!read.Running);
            bar.Visibility = If(read.Running);
            bar.IsIndeterminate = read.Running && read.Total == 0;
            bar.Maximum = Math.Max(1, read.Total);
            bar.Value = Math.Min(read.Current, read.Total);
        }
        panel.Loaded += (_, _) => { read.Changed += Render; Render(); };
        panel.Unloaded += (_, _) => read.Changed -= Render;
        Render();
        return panel;
    }
}
