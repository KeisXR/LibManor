using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<Func<Task<bool>>> SetupSecurity(StackPanel body)
    {
        var settings = new SecuritySettings(this, Host, staged: true);
        return await settings.Setup(body);
    }

    private sealed partial class SecuritySettings
    {
        internal async Task<Func<Task<bool>>> Setup(StackPanel body)
        {
            var initial = await Send();
            if (page.client.Host != host)
                throw new InvalidOperationException("ライブラリが切り替わりました。セットアップを開き直してください。");
            var confirmation = page.LibrarySettings().First(item => item.Key == "security-confirmation");
            body.Children.Add(Row(confirmation, out _));
            if (initial.Supported)
            {
                const string title = "Windows の追加検査（AMSI）";
                var heading = LibraryPages.Line(InspectorHeading(title, 15), scanBadge);
                AutomationProperties.SetName(scan, title);
                AutomationProperties.SetHelpText(scan, Privacy + Terms + Contents);
                body.Children.Add(LibraryPages.Band(heading, scan, 400));
                body.Children.Add(InspectorNote("Unity に渡す前に、Microsoft Defender などでスクリプトや DLL の中身を検査します。"));
                body.Children.Add(InspectorNote(Privacy + Contents));
                body.Children.Add(InspectorNote(Terms));
                page.RememberWindowsAvHint();
            }
            body.Children.Add(InspectorNote("「次へ」で保存します。あとから「設定 → セキュリティ」で変更できます。"));
            Show(initial);
            return CommitSetup;
        }

        private async Task<bool> CommitSetup()
        {
            if (!Active || saving || saved == null) return false;
            int level = requested;
            bool scanOn = scan.IsOn;
            saving = true;
            scan.IsEnabled = false;
            SetLevelEnabled(false);
            try
            {
                // After an interrupted save the host may have committed the
                // change. Reconcile before sending any further edits.
                var current = await Send();
                if (!Active) return false;
                if (current != saved)
                {
                    Show(current);
                    throw new InvalidOperationException("検査の設定を読み直しました。内容を確認してから「次へ」を押してください。");
                }
                // The host accepts one setting per request. Keep the first
                // acknowledgement if saving the second setting fails.
                if (level != current.Level)
                {
                    var next = await Send(new JsonObject { ["importConfirmation"] = Levels[level].Value });
                    if (!Active) return false;
                    if (next != (current with { Level = level }))
                        throw new InvalidOperationException("確認レベルの変更を確認できません。");
                    saved = current = next;
                }
                if (current.Supported && scanOn != current.Scan)
                {
                    var next = await Send(new JsonObject { ["windowsAvScan"] = scanOn });
                    if (!Active) return false;
                    if (next != (current with { Scan = scanOn }))
                        throw new InvalidOperationException("追加検査の変更を確認できません。");
                    saved = next;
                }
                return true;
            }
            finally
            {
                saving = false;
                SetLevelEnabled(true);
                scan.IsEnabled = saved.Supported;
            }
        }
    }
}
