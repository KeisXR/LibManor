using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private static StackPanel ComparisonTable(RegistrationSummary own, RegistrationSummary? other, string label)
    {
        var table = new Grid { RowSpacing = 8, ColumnSpacing = 12 };
        for (int i = 0; i < 3; i++)
            table.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        void Line(string name, string current, string selected, bool highlight = false)
        {
            int index = table.RowDefinitions.Count;
            table.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            void Cell(int column, string text)
            {
                var cell = Paragraph(text);
                if (column > 0) cell.TextAlignment = TextAlignment.Right;
                if (index == 0 || highlight) cell.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
                Grid.SetRow(cell, index);
                Grid.SetColumn(cell, column);
                table.Children.Add(cell);
            }
            Cell(0, name);
            Cell(1, current);
            Cell(2, selected);
        }
        void Count(string name, long current, long? selected, string unit = "件") =>
            Line(name, $"{current:N0} {unit}", RegistrationSummary.ComparedCount(current, selected, unit),
                selected.HasValue && current != selected);
        Line("登録内容", "この試用版", label);
        Count("登録アセット", own.Assets, other?.Assets);
        Count("所持アバター", own.Avatars, other?.Avatars, "体");
        Count("マイセット", own.Sets, other?.Sets);
        Count("注文", own.Orders, other?.Orders);
        return new StackPanel
        {
            Spacing = 10,
            Children =
            {
                table,
                InspectorNote("アセットは商品ごとに数えます。件数が同じでも登録内容が一致するとは限りません。件数だけで削除を判断しないでください。")
            }
        };
    }

    private Task CompareTrialRegistrations() => CompareTrialRegistrations(null);

    private async Task CompareTrialRegistrations(string? reason)
    {
        if (!IsTrial || !ready || InRecovery || client.Host is not { } owner) return;
        // Display this trial first. Do not inspect any other profile until
        // it is chosen. Never carry old counts into a failed refresh.
        var current = TrialComparison.CurrentOnly(await owner.Send(TrialComparison.Request(null)));
        if (!IsLoaded || owner != client.Host) return;
        var body = new StackPanel { Spacing = 12, Width = Math.Clamp(ActualWidth - 128, 230, 454) };
        if (reason != null) body.Children.Add(Paragraph(reason));
        body.Children.Add(Paragraph("比較したい版をトレイからも終了してから、選んでください。"));
        body.Children.Add(InspectorNote("「LibManor 2.x」は GitHub 版の保存先を確認します。Microsoft Store 版は、その版で作成した引き継ぎ用 ZIP を選んでください。"));
        var choices = new CommandStrip { Spacing = 6 };
        static string CheckedAt() => $"確認日時　{DateTime.Now:yyyy/MM/dd HH:mm:ss}";
        var message = Paragraph($"この試用版　{AboutVersion.Display}\n{CheckedAt()}", 13);
        message.MinHeight = 36;
        AutomationProperties.SetLiveSetting(message, AutomationLiveSetting.Polite);
        var result = new Border { Child = ComparisonTable(current, null, "選んだ版") };
        body.Children.Add(choices);
        body.Children.Add(message);
        body.Children.Add(result);
        body.Children.Add(InspectorNote("両方のライブラリとコピー元の記録は変更しません。"));
        var dialog = Prompt("別の版と登録件数を比較", new ScrollViewer { Content = body, MaxHeight = 420 }, "閉じる");
        dialog.CloseButtonText = "";
        dialog.SecondaryButtonText = "再確認";
        dialog.IsSecondaryButtonEnabled = false;
        bool reading = false;
        bool closed = false;
        bool inspectZip = false;
        TrialCopySource? selected = null;
        dialog.Closing += (_, _) => closed = true;
        bool Current() => !closed && IsLoaded && client.Host == owner && ready && !InRecovery;
        async Task ReadCounts(TrialCopySource source)
        {
            if (reading || !Current()) return;
            reading = true;
            selected = source;
            dialog.IsSecondaryButtonEnabled = false;
            result.Child = null;
            message.Text = $"{source.Label} と試用版の登録件数を確認しています…";
            foreach (Button choice in choices.Children) choice.IsEnabled = choice.Content as string == source.Label;
            try
            {
                var reply = await owner.Send(TrialComparison.Request(source));
                if (!Current()) return;
                var counts = TrialComparison.Parse(reply, source);
                result.Child = ComparisonTable(counts.Current, counts.Selected, source.Label);
                var summary = counts.Current == counts.Selected ? "4 項目の件数が同じです。" : "試用版との差を右の列に表示しています。";
                message.Text = $"{AboutVersion.Display}　{CheckedAt()}\n{summary}";
            }
            catch (Exception error)
            {
                if (Current()) message.Text = source.Label + "　" + (error is InvalidOperationException
                    ? error.Message : "登録件数を比較できませんでした。もう一度お試しください。");
            }
            finally
            {
                reading = false;
                if (Current())
                {
                    dialog.IsSecondaryButtonEnabled = true;
                    foreach (Button choice in choices.Children) choice.IsEnabled = true;
                }
            }
        }
        dialog.SecondaryButtonClick += async (_, e) =>
        {
            e.Cancel = true;
            if (selected != null) await ReadCounts(selected);
        };
        foreach (var source in new[] { TrialCopySource.LibManor, TrialCopySource.Legacy, TrialCopySource.Preview })
        {
            var button = new Button { Content = source.Label };
            choices.Children.Add(button);
            button.Click += async (_, _) => await ReadCounts(source);
        }
        if (route.Kind == Screen.Settings)
        {
            var zip = new Button { Content = "ZIP と比較…" };
            choices.Children.Add(zip);
            zip.Click += (_, _) =>
            {
                if (reading || !Current()) return;
                inspectZip = true;
                dialog.Hide();
            };
        }
        await dialog.ShowAsync();
        if (inspectZip && IsLoaded && client.Host == owner && ready && !InRecovery && route.Kind == Screen.Settings)
            await InspectTransferInSettings();
    }
}
