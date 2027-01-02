using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;

namespace LibManor;

public sealed partial class MainPage
{
    private event Action? CardDownloadsChanged;

    private void WatchRowTransfer(FrameworkElement text)
    {
        var checks = CurrentFileChecks;
        checks.Changed += Review;
        text.DataContextChanged += Recycled;
        text.Unloaded += Detach;
        CardDownloadsChanged += Update;
        Review(null);
        Update();

        void Review(string? id)
        {
            if (text.DataContext is AssetRow row && (id == null || id == row.Item.Id))
                row.SetLocalCheck(checks.ForRow(row.Item, row.Entries));
        }

        void Update()
        {
            if (text.DataContext is not AssetRow { CanCheckFiles: true } row) return;
            if (downloads.FirstOrDefault() is not { Succeeded: null, Warning.Length: 0 } entry ||
                !ExplorerEntry.MatchesTransfer(row.Item, row.Entries, entry.Id, entry.File, entry.Variation))
            {
                row.SetTransfer("", "");
                return;
            }
            var label = entry.Outcome == DownloadOutcome.Moving ? "整理中" :
                entry.Progress == "順番待ち" ? "順番待ち" :
                entry.Total > 0 ? $"受信 {Math.Floor(100d * entry.Received / entry.Total)}%" : "受信中";
            row.SetTransfer(label, $"{row.Item.Title}　{entry.Variation}　{entry.File}　{entry.Status}　ダウンロード履歴を開く");
        }
        void Recycled(FrameworkElement element, DataContextChangedEventArgs args)
        {
            Review(null);
            Update();
        }
        void Detach(object sender, RoutedEventArgs args)
        {
            checks.Changed -= Review;
            text.DataContextChanged -= Recycled;
            text.Unloaded -= Detach;
            CardDownloadsChanged -= Update;
        }
    }

    // DownloadEntry.Bind supplies the file and variation from an actual file
    // registration. Never attach an unresolved journal entry to a sibling row.
    private void WatchCardDownload(Asset item, AssetFile file, TextBlock info, Run availability, CommandStrip actions, Button receive)
    {
        var owner = client;
        var idleStatus = availability.Text;
        var caption = (string)receive.Content;
        var accessibleName = AutomationProperties.GetName(receive);
        Run? note = null;
        Button? history = null;

        void Update()
        {
            if (owner != client) return;
            var entry = downloads.FirstOrDefault(d => d.Id == item.Id && d.Warning.Length == 0 && d.File.Length > 0 &&
                d.File == file.Name && d.Variation == file.Variation);
            bool active = entry is { Succeeded: null };
            bool failed = entry is { Succeeded: false };
            if (!active && !failed && note == null) return;
            var status = active ? "" : idleStatus;
            if (availability.Text != status) availability.Text = status;

            // Keep the original action and its focus. Do not start a request,
            // change the file's availability, or treat a receipt as a local file.
            string label = active ? entry!.Progress == "順番待ち" ? "順番待ち" :
                entry.Outcome == DownloadOutcome.Moving ? "整理中" : "ダウンロード中" : caption;
            if (receive.IsEnabled == active) receive.IsEnabled = !active;
            if (!Equals(receive.Content, label))
            {
                receive.Content = label;
                AutomationProperties.SetName(receive, active ? file.Name + "　" + label : accessibleName);
            }
            if (active || failed)
            {
                if (note == null)
                {
                    note = new Run { FontSize = 12 };
                    info.Inlines.Add(note);
                }
                var text = (failed ? "　受け取り状況　" : "　") + entry!.DisplayStatus(ExtensionEnabled);
                if (note.Text != text) note.Text = text;
            }
            else if (note != null)
            {
                info.Inlines.Remove(note);
                note = null;
            }
            if (entry is { Succeeded: false } && !Equals(history?.Tag, entry.Target))
            {
                if (history != null) actions.Children.Remove(history);
                history = FileLink("ダウンロード履歴", ReturnToDownload(entry.Target));
                history.Tag = entry.Target;
                AutomationProperties.SetName(history, file.Name + "　ダウンロード履歴を確認");
                actions.Children.Add(history);
            }
            else if (!failed && history != null)
            {
                actions.Children.Remove(history);
                history = null;
            }
        }

        // Virtualized rows can disappear while a download continues, and
        // expanders can unload and reuse the very same controls.
        info.Loaded += (_, _) =>
        {
            CardDownloadsChanged -= Update;
            CardDownloadsChanged += Update;
            Update();
        };
        info.Unloaded += (_, _) => CardDownloadsChanged -= Update;
    }
}
