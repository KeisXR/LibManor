using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
#if WINDOWS
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Windows.ApplicationModel.DataTransfer;
#endif

namespace LibManor;

public sealed partial class MainPage
{
    // Accept only the short display format returned by local_import::display_token.
    private static bool IsPairingCode(string value)
    {
        if (value.Length != 9 || value[4] != '-') return false;
        for (int i = 0; i < value.Length; ++i)
            if (i != 4 && !char.IsAsciiLetterOrDigit(value[i])) return false;
        return true;
    }

#if WINDOWS
    private static bool CopyProtectedPairingCode(string value)
    {
        if (!IsPairingCode(value)) return false;
        try
        {
            var data = new DataPackage();
            data.SetText(value);
            var options = new ClipboardContentOptions { IsAllowedInHistory = false, IsRoamable = false };
            return Clipboard.SetContentWithOptions(data, options);
        }
        catch (Exception) { return false; }
    }
#endif

    private Button CopyPairingCodeButton(Func<bool>? active = null)
    {
#if WINDOWS
        const string label = "コードをコピー";
        var copy = new Button { Content = label };
        AutomationProperties.SetLiveSetting(copy, AutomationLiveSetting.Polite);
        ToolTipService.SetToolTip(copy, "ペアリングコードをコピーします。コピーできないときは「ペアリングコードを表示」をお使いください。");
        var host = client.Host;
        int revision = 0;
        copy.Unloaded += (_, _) =>
        {
            ++revision;
            copy.Content = label;
            copy.IsEnabled = true;
        };
        // Setup already owns the foreground job. Only this button is busy,
        // and a reply from a closed step must not replace the user's clipboard.
        copy.Click += async (_, _) =>
        {
            if (!copy.IsLoaded || !copy.IsEnabled) return;
            int request = ++revision;
            bool Current() => copy.IsLoaded && revision == request && host == client.Host &&
                host?.Listening == true && (active == null || active());
            copy.IsEnabled = false;
            bool copied = false;
            try
            {
                if (Current())
                {
                    var reply = await Request("pairingCode");
                    copied = Current() && CopyProtectedPairingCode(reply.Text("code"));
                }
            }
            catch (Exception) { /* Never include host or clipboard details in the UI. */ }
            if (revision != request) return;
            copy.IsEnabled = true;
            copy.Content = copied ? "コピーしました" : "コピーできません";
            await Task.Delay(2500);
            if (revision == request) copy.Content = label;
        };
        return copy;
#else
        return new Button { Visibility = Visibility.Collapsed };
#endif
    }
}
