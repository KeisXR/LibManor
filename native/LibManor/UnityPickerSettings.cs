using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<ContentDialogResult> ShowWithUnitySettings(ContentDialog dialog, StackPanel? header,
        UnityPickerAssociation? systemChoice = null, bool singleMaterial = false)
    {
        if (header == null) return await dialog.ShowAsync();
        var owner = Host;
        Task<JsonElement> Read(string op)
        {
#if LIBMANOR_TRIAL_SMOKE
            // Simulate an idle desktop only for the hint, never for the real target check.
            if (op == "instances" && File.Exists(Path.Combine(DesktopHost.TrialDirectory, ".test-unity-idle")))
                return Task.FromResult(JsonSerializer.SerializeToElement(Array.Empty<object>()));
#endif
            return owner.Send(new JsonObject { ["op"] = op });
        }
        var advice = await UnityFileDestination.EditorAdvice(Read);
        if (!IsLoaded || client.Host != owner) return ContentDialogResult.None;
        if (advice == null) return await dialog.ShowAsync();

        var message = Paragraph(advice, 13);
        message.VerticalAlignment = VerticalAlignment.Center;
        var settings = new Button { Content = "設定を開く" };
        AutomationProperties.SetHelpText(settings, "既定の Unity を選んで、今のファイル選択に戻ります。");
        var actions = new CommandStrip { Spacing = 6 };
        // A single material opens settings first. Archive pickers retain the
        // live selection count on the primary button. Never displace Back.
        var sendLabel = dialog.PrimaryButtonText;
        bool associationInFooter = singleMaterial && systemChoice != null &&
            string.IsNullOrEmpty(dialog.SecondaryButtonText);
        bool settingsInFooter = !singleMaterial && string.IsNullOrEmpty(dialog.SecondaryButtonText);
        if (singleMaterial) dialog.PrimaryButtonText = "設定を開く";
        else if (settingsInFooter) dialog.SecondaryButtonText = "設定を開く";
        else actions.Children.Add(settings);
        if (associationInFooter) dialog.SecondaryButtonText = "関連付けで開く";
        else if (systemChoice != null)
        {
            var associated = new Button { Content = "関連付けで開く", IsEnabled = dialog.IsPrimaryButtonEnabled };
            const string note = "検査結果を確認した後、.unitypackage に関連付けたアプリで開きます。プロジェクトは指定できません。";
            AutomationProperties.SetHelpText(associated, note);
            ToolTipService.SetToolTip(associated, note);
            dialog.RegisterPropertyChangedCallback(ContentDialog.IsPrimaryButtonEnabledProperty,
                (_, _) => associated.IsEnabled = dialog.IsPrimaryButtonEnabled);
            associated.Click += (_, _) =>
            {
                if (!associated.IsLoaded || !IsLoaded || client.Host != owner ||
                    !systemChoice.Select(dialog.IsPrimaryButtonEnabled)) return;
                dialog.Hide();
            };
            actions.Children.Add(associated);
        }
        FrameworkElement line = actions.Children.Count == 0 ? message : InspectorLine(message, actions);
        header.Children.Add(line);
        bool configure = false;
        settings.Click += (_, _) => { configure = true; dialog.Hide(); };
        // Reopen the same controls, including the live filter, checkboxes and scroll position.
        while (IsLoaded && client.Host == owner)
        {
            configure = false;
            var result = await dialog.ShowAsync();
            if (!IsLoaded || client.Host != owner) break;
            if (singleMaterial && advice != null)
            {
                if (associationInFooter && result == ContentDialogResult.Secondary)
                {
                    systemChoice?.Select(dialog.IsPrimaryButtonEnabled);
                    return ContentDialogResult.None;
                }
                configure = result == ContentDialogResult.Primary;
            }
            else if (settingsInFooter && advice != null)
                configure = result == ContentDialogResult.Secondary;
            if (!configure) return result;
            try
            {
                if (!await SelectUnityEditor()) continue;
                if (!IsLoaded || client.Host != owner) break;
                advice = await UnityFileDestination.EditorAdvice(Read);
                if (advice == null)
                {
                    line.Visibility = Visibility.Collapsed;
                    if (singleMaterial) dialog.PrimaryButtonText = sendLabel;
                    if (associationInFooter || settingsInFooter) dialog.SecondaryButtonText = "";
                }
                else message.Text = advice;
            }
            catch (InvalidOperationException)
            {
                message.Text = "Unity の設定を確認できませんでした。指定先を確認してください。";
            }
        }
        return ContentDialogResult.None;
    }
}
