#if WINDOWS
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;
using EditionTarget = LibManor.TrialEditions.Destination;

namespace LibManor;

public sealed partial class MainPage
{
    // First run only reports registrations. The existing setup buttons own
    // the decision to copy a library or inspect a transfer archive.
    private StackPanel EditionCheck(bool firstRun, out FrameworkElement action, Setting? setting = null)
    {
        var panel = new StackPanel { Spacing = 8 };
        var check = new Button { Content = firstRun ? "通常版を確認" : "確認する", AllowFocusWhenDisabled = true };
        action = check;
        AutomationProperties.SetName(check, "通常版のインストール状況を確認");
        var heading = new StackPanel { Spacing = 4 };
        if (setting != null)
        {
            heading.Children.Add(InspectorHeading(setting.Title));
            heading.Children.Add(InspectorNote(setting.Note));
        }
        else heading.Children.Add(InspectorNote("お使いの配布版が分からない場合"));
        panel.Children.Add(LibraryPages.Band(heading, check, 410));
        var result = new StackPanel { Spacing = 6, Visibility = Visibility.Collapsed };
        var notice = InspectorNote("");
        AutomationProperties.SetLiveSetting(notice, AutomationLiveSetting.Polite);
        notice.Visibility = Visibility.Collapsed;
        panel.Children.Add(result);
        panel.Children.Add(notice);
        var links = new CommandStrip { Spacing = 8, Visibility = Visibility.Collapsed };
        panel.Children.Add(links);
        var owner = Host;
        bool pending = false;
        bool Current() => panel.IsLoaded && IsTrial && !InRecovery && client.Host == owner &&
            (firstRun ? !ready && TrialChoices.Visibility == Visibility.Visible :
                ready && route.Kind == Screen.Settings);

        void Show(TrialEditions status)
        {
            void Channel(string name, string version) =>
                result.Children.Add(LibraryPages.Band(Paragraph(name, 13), Paragraph(version, 13), 310));
            Channel("GitHub 版", status.GitHub);
            Channel("Microsoft Store 版", status.Store);
            result.Visibility = Visibility.Visible;
            notice.Text = status.Guidance(firstRun);
            if (firstRun) return;
            var label = status.Action switch
            {
                EditionTarget.Store => "Microsoft Store で開く",
                EditionTarget.GitHub => "GitHub で更新内容を見る",
                EditionTarget.WindowsSettings => "Windows の設定を開く",
                _ => null
            };
            if (label != null) links.Children.Add(LiveButton(label, () => Check(status)));
            if (status.Action == EditionTarget.Store)
                links.Children.Add(Operation("引き継ぎ用 ZIP と比較…", InspectTransferInSettings));
            else
                links.Children.Add(Operation("登録件数を比較…", CompareTrialRegistrations));
            links.Visibility = Visibility.Visible;
        }

        async void Check(TrialEditions? expected = null)
        {
            if (busy || pending || !Current()) return;
            pending = true;
            check.IsEnabled = false;
            result.Visibility = links.Visibility = Visibility.Collapsed;
            result.Children.Clear();
            links.Children.Clear();
            notice.Visibility = Visibility.Visible;
            notice.Text = "この PC の登録を確認しています…";
            try
            {
                var reply = await owner.Send(new JsonObject { ["op"] = "trialEditions" });
                if (!Current()) return;
                var actual = TrialEditions.Parse(reply);
                Show(actual);
                // The initially focused card is the GitHub copy option.
                // Keep a Store user's next Enter away from that unrelated profile.
                if (firstRun && actual.Action == EditionTarget.Store)
                    TrialZip.Focus(FocusState.Programmatic);
                if (firstRun || expected == null) return;
                if (expected != actual)
                {
                    notice.Text = "登録状況が変わりました。表示を確認してください。\n" + notice.Text;
                    return;
                }
                // A changed registration cannot redirect the user's click.
                string? target = actual.Action switch
                {
                    EditionTarget.Store => "ms-windows-store://pdp/?ProductId=9NSVWXFJN8ZS",
                    EditionTarget.GitHub => "https://github.com/KeisXR/LibManor/releases",
                    EditionTarget.WindowsSettings => "ms-settings:appsfeatures",
                    _ => null
                };
                if (target == null || busy) return;
                bool opened;
                try { opened = await Windows.System.Launcher.LaunchUriAsync(new Uri(target)); }
                catch (Exception) { opened = false; }
                if (!opened && Current()) notice.Text = "開けませんでした。Windows のアプリの設定を確認してください。\n" + actual.Guidance(false);
            }
            catch (Exception)
            {
                if (Current()) notice.Text = "通常版の登録を確認できませんでした。Windows の「インストールされているアプリ」を確認するか、再確認してください。";
            }
            finally
            {
                pending = false;
                check.IsEnabled = true;
                check.Content = "再確認";
                AutomationProperties.SetName(check, "通常版のインストール状況を再確認");
            }
        }
        check.Click += (_, _) => Check();
        return panel;
    }
}
#endif
