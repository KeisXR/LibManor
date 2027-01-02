using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<Func<Task<bool>>> SetupBackground(StackPanel body, Action<bool> enableNext)
    {
#if WINDOWS
        if (Presence is { } presence)
        {
            var owner = client.Host;
            var entry = await Task.Run(WindowsLogin.Read);
            bool canRegister = entry is LoginEntry.Current or LoginEntry.Missing;
            body.Children.Add(Paragraph("ウィンドウを閉じたときの動きと自動起動を選びます。あとから「設定 → 一般」で変更できます。"));

            (RadioButton Yes, RadioButton No) Options(string title, string yes, string no)
            {
                body.Children.Add(InspectorHeading(title));
                var row = new CommandStrip { Spacing = 14 };
                AutomationProperties.SetName(row, title);
                var first = new RadioButton { Content = yes, GroupName = title };
                var second = new RadioButton { Content = no, GroupName = title };
                row.Children.Add(first);
                row.Children.Add(second);
                body.Children.Add(row);
                return (first, second);
            }

            var (keep, quit) = Options("ウィンドウを閉じたとき", "バックグラウンドで続ける", "アプリを終了する");
            body.Children.Add(InspectorNote("バックグラウンドでは、開始した受信や自動整理が続きます。トレイから開き直したり終了したりできます。"));
            var (start, skip) = Options("PC にログインしたとき", "自動起動する", "自動起動しない");
            body.Children.Add(InspectorNote(entry switch
            {
                LoginEntry.Different => "別の場所の試用版が登録されています。その登録は変更できません。",
                LoginEntry.Unavailable => "Windows のスタートアップ設定を確認できません。「あとで設定する」で先に進めます。",
                _ => "自動起動はバックグラウンドで続ける場合に選べます。起動時はトレイに入り、拡張機能・Unity・AI の受信はオフです。"
            }));
            body.Children.Add(InspectorNote("セットアップは「設定 → アプリ情報 → 使い方」からもう一度開けます。"));

            // Like the React wizard, don't treat a fresh default as a choice.
            if (presence.Background)
            {
                keep.IsChecked = true;
                if (canRegister) (entry == LoginEntry.Current ? start : skip).IsChecked = true;
            }
            bool Complete() => entry != LoginEntry.Unavailable && (quit.IsChecked == true ||
                keep.IsChecked == true && (!canRegister || start.IsChecked == true || skip.IsChecked == true));
            void Update()
            {
                start.IsEnabled = canRegister && keep.IsChecked == true;
                skip.IsEnabled = canRegister && (keep.IsChecked == true || quit.IsChecked == true);
                if (quit.IsChecked == true && canRegister) skip.IsChecked = true;
                enableNext(Complete());
            }
            keep.Checked += (_, _) => Update();
            quit.Checked += (_, _) => Update();
            start.Checked += (_, _) => Update();
            skip.Checked += (_, _) => Update();
            Update();
            return () =>
            {
                if (!Complete()) return Task.FromResult(false);
                if (client.Host != owner || Presence != presence)
                    throw new InvalidOperationException("ライブラリが切り替わりました。セットアップを開き直してください。");
                if (WindowsLogin.Read() != entry)
                    throw new InvalidOperationException("スタートアップ設定が変わりました。「戻る」からこの手順を開き直してください。");
                bool background = keep.IsChecked == true;
                bool login = start.IsChecked == true;
                bool changeLogin = canRegister && (entry == LoginEntry.Current) != login;
                if (background != presence.Background || background != prefs.BackgroundMode || changeLogin)
                    ApplyStartup(background, changeLogin ? login : null);
                return Task.FromResult(true);
            };
        }
#else
        await Task.CompletedTask;
#endif
        body.Children.Add(Paragraph("この環境ではウィンドウを閉じるとアプリも終了します。"));
        enableNext(true);
        return () => Task.FromResult(true);
    }
}
