using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private void AddTrialStartupReview(StackPanel body, Expander details, Func<string, Action?> showSetting)
    {
#if WINDOWS
        if (!IsTrial) return;
        var heading = InspectorHeading("Windows の起動先");
        AutomationProperties.SetLiveSetting(heading, AutomationLiveSetting.Polite);
        var rows = new StackPanel { Spacing = 8 };

        // A different registration can also be an unknown command or a
        // machine-wide association. Do not treat it as a previous trial.
        static string Describe(LoginEntry entry) => entry switch
        {
            LoginEntry.Missing => "登録なし",
            LoginEntry.Current => "この試用版に登録済み。切り替える前にオフにしてください。",
            LoginEntry.Different => "別の起動先が登録されています。登録元で確認してください。",
            _ => "Windows の登録を確認できません。"
        };

        bool AddRegistration(string title, LoginEntry entry, string key, string link)
        {
            var status = Paragraph($"{title}　{Describe(entry)}", 13);
            // Only the settings page can change a registration. It rereads the
            // owner when opened, even if it changed since the guide expanded.
            if (entry is (LoginEntry.Current or LoginEntry.Unavailable) && showSetting(key) is { } open)
            {
                rows.Children.Add(LibraryPages.Band(status, LiveButton(link, open), 520));
                return true;
            }
            rows.Children.Add(status);
            return false;
        }

        void Refresh()
        {
            var login = WindowsLogin.Read();
            var protocol = WindowsTrialProtocol.Read();
            rows.Children.Clear();
            bool hasLogin = AddRegistration("ログイン時に起動", login, "launch-at-login", "ログイン時の起動設定を開く");
            bool hasProtocol = AddRegistration("同梱拡張から試用版を起動", protocol, "trial-url", "同梱拡張からの起動設定を開く");
            if (hasLogin || hasProtocol)
                rows.Children.Add(InspectorNote("設定を確認したら、左上の「戻る」でこの手順に戻れます。登録状況は戻ったときに確認し直します。"));
            heading.Text = $"Windows の起動先　{DateTime.Now:HH:mm:ss} 確認";
        }

        body.Children.Add(LibraryPages.Band(heading, LiveButton("起動先を再確認", Refresh), 360));
        body.Children.Add(rows);
        details.Expanding += (_, _) => Refresh();
#endif
    }
}
