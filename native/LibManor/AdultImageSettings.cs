using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private ToggleSwitch AdultImageSwitch(Setting setting)
    {
        var state = workspace.State;
        var host = Host;
        var toggle = new ToggleSwitch { IsOn = state.ShowAdultImages, OnContent = "", OffContent = "", MinWidth = 48 };
        AutomationProperties.SetHelpText(toggle, setting.Note);
        bool Current() => toggle.IsLoaded && client.Host == host && workspace.State == state;
        toggle.Toggled += (_, _) =>
        {
            var enabled = toggle.IsOn;
            if (enabled == state.ShowAdultImages) return;
            // Keep the saved value while waiting for confirmation or another operation.
            toggle.IsOn = state.ShowAdultImages;
            if (!Current()) return;
            LiveWork("画像の表示設定を変更", async () =>
            {
                toggle.IsEnabled = false;
                try
                {
                    var confirmed = enabled && await ConfirmLive("18歳以上ですか？",
                        "18歳以上で、年齢制限のある商品の画像を表示する場合のみ「表示する」を選んでください。", "表示する");
                    if ((enabled && !confirmed) || !Current()) return;
                    if (!enabled)
                    {
                        // A pending save or a failed refresh must not leave an old image on screen.
                        state.ShowAdultImages = false;
                        toggle.IsOn = false;
                        ClearLargePreview();
                        foreach (var item in state.Items.Concat(state.Worlds))
                            if (item.IsAdult) item.Thumbnail = null;
                        DrawPanel();
                    }
                    await SaveAdultImages(host, state, enabled, confirmed);
                }
                finally
                {
                    toggle.IsOn = state.ShowAdultImages;
                    toggle.IsEnabled = true;
                }
            });
        };
        return toggle;
    }

    private async Task SaveAdultImages(DesktopHost host, LibraryState state, bool enabled, bool confirmed)
    {
        Exception? failure = null;
        try
        {
            var saved = await host.Send(new JsonObject
            {
                ["op"] = "adultImages", ["enabled"] = enabled, ["confirmed"] = confirmed
            });
            if (saved.ValueKind is not (JsonValueKind.True or JsonValueKind.False) || saved.GetBoolean() != enabled)
                throw new InvalidOperationException("画像の表示設定を変更できませんでした。");
            state.ShowAdultImages = enabled;
        }
        catch (Exception error) { failure = error; }

        // A lost reply can mean the write succeeded. Read back once, never replay it.
        if (client.Host != host) return;
        try { await ReloadLive(); }
        catch (Exception error)
        {
            throw new InvalidOperationException(failure == null
                ? "画像の表示設定を保存しました。一覧を再読み込みしてください。"
                : "画像の表示設定を確認できませんでした。再読み込みするまで年齢制限のある画像を非表示にします。", error);
        }
        if (workspace.State.ShowAdultImages != enabled)
            throw new InvalidOperationException("画像の表示設定が反映されませんでした。現在の設定を確認してください。", failure);
    }
}
