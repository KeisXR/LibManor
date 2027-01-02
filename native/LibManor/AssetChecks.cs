using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private readonly DispatcherTimer assetTimer = new() { Interval = TimeSpan.FromMinutes(1) };
    private DesktopHost? assetOwner;
    private FooterCommand? updateCommand;
    private JsonElement assetStatus;
    private HashSet<string>? knownCandidates;
    private int pendingUpdates, assetGeneration, assetDone, assetTotal;
    private bool checkingAssets, automaticRequest;
    private Action? redrawAssetStatus;

    private void OpenAssetLog() => Navigate(new(Screen.Log, "updates"));
    private void OpenAssetSettings() => Navigate(new(Screen.Settings, "asset-updates"));
    private static bool IsPendingUpdate(JsonElement row) =>
        row.Flag("enabled") && row.Rows("changes").Length > 0;

    private void PrepareAssetButton(Button button)
    {
        var menu = new MenuFlyout();
        ActionItem(menu, "アセット更新を開く", OpenAssetLog);
        ActionItem(menu, "確認対象を設定", OpenAssetSettings);
        button.ContextFlyout = menu;
    }

    private void ShowAssetCount()
    {
        if (destinations.TryGetValue(new(Screen.Log), out var log))
        {
            var hint = pendingUpdates > 0 ? $"ログ　アセットの未確認の更新 {pendingUpdates:N0} 件" : "ログ";
            log.InfoBadge = pendingUpdates > 0 ? new InfoBadge { Value = compactGraphics == true ? -1 : pendingUpdates } : null;
            ToolTipService.SetToolTip(log, hint);
            AutomationProperties.SetName(log, hint);
        }
        if (updateCommand == null) return;
        var (updateButton, label, badge, updateProgress) = updateCommand;
        var progress = assetTotal == 0 ? "確認中…" : $"確認中　{assetDone:N0} / {assetTotal:N0}";
        var text = checkingAssets ? progress : "更新を確認";
        var tooltip = checkingAssets ? $"{progress}　クリックして停止" :
            !assetStatus.Rows("rows").Any(r => r.Flag("enabled")) ? "アセットの更新対象を設定" :
            ExtensionEnabled ? "アセットの更新を確認" : "更新の確認には拡張機能の受信が必要です";
        if (label.Text != text) label.Text = text;
        badge.Visibility = If(checkingAssets && compactGraphics == true);
        if (AutomationProperties.GetName(updateButton) != tooltip) AutomationProperties.SetName(updateButton, tooltip);
        if (ToolTipService.GetToolTip(updateButton) as string != tooltip) ToolTipService.SetToolTip(updateButton, tooltip);
        updateProgress.Visibility = If(checkingAssets);
        updateProgress.IsIndeterminate = checkingAssets && assetTotal == 0;
        updateProgress.Maximum = Math.Max(1, assetTotal);
        updateProgress.Value = assetDone;
    }

    private void AcceptAssetStatus(JsonElement next, bool announce = true)
    {
        assetGeneration++;
        assetStatus = next;
        checkingAssets = next.Flag("running");
        if (next.TryGetProperty("progress", out var progress))
        {
            assetDone = (int)progress.Number("done");
            assetTotal = (int)progress.Number("total");
        }
        var rows = next.Rows("rows");
        var pending = rows.Where(IsPendingUpdate).ToArray();
        pendingUpdates = pending.Length;
        ShowAssetCount();
        if (ExtensionEnabled && next.Flag("automatic") && rows.Any(r => r.Flag("enabled")))
        {
            if (!assetTimer.IsEnabled) assetTimer.Start();
        }
        else assetTimer.Stop();
        // The first read is a baseline. An in-progress pass may still produce
        // several changes to the same product. Notify only after it has settled.
        if (!checkingAssets)
        {
            var keys = pending.Select(r => r.Text("boothId") + ":" + r.Text("candidateKey")).ToHashSet();
            var added = knownCandidates == null ? 0 : keys.Except(knownCandidates).Count();
            knownCandidates ??= [];
            knownCandidates.UnionWith(keys);
            if (announce && added > 0) NotifyDesktop("アセットの更新", $"新しい更新候補が {added:N0} 件あります。", OpenAssetLog);
        }
        redrawAssetStatus?.Invoke();
    }

    private async void ObserveAssetUpdates(string? finished = null, bool automatic = false)
    {
        if (assetOwner != client.Host)
        {
            assetOwner = client.Host;
            assetTimer.Stop();
            assetTimer.Tick -= AutomaticTick;
            assetTimer.Tick += AutomaticTick;
            knownCandidates = null;
            pendingUpdates = 0;
            checkingAssets = false;
            assetStatus = default;
            ShowAssetCount();
        }
        if (client.Host is not { } host) return;
        var generation = ++assetGeneration;
        try
        {
            var next = await Request("updateStatus");
            if (client.Host != host || generation != assetGeneration) return;
            AcceptAssetStatus(next);
            if (finished == null) return;
            if (ViewingAssetUpdates) Refresh();
            RefreshBooth();
            if (externalChange && !busy) OfferRefresh();
            if (busy || automatic) return;
            var errors = next.Rows("rows").Count(r => r.Flag("enabled") && r.Text("error") != "");
            LiveMessage(finished == "error" ? "更新を確認できませんでした。接続状態と更新記録を確認してください。" :
                finished == "cancelled" ? "更新確認を停止しました。" :
                $"更新候補 {pendingUpdates:N0} 件　確認エラー {errors:N0} 件",
                finished == "error" || errors > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Success,
                actions: [new("更新記録を見る", OpenAssetLog)]);
        }
        catch (Exception)
        {
            if (generation == assetGeneration && finished != null && !busy)
                LiveMessage("更新記録を読み込めませんでした。", InfoBarSeverity.Warning);
        }
    }

    private async void AutomaticTick(object? sender, object e)
    {
        if (!ready || busy || automaticRequest || checkingAssets || !ExtensionEnabled || !assetStatus.Flag("automatic")) return;
        automaticRequest = true;
        try
        {
            // Rust checks opt-in, due times, receiver state and BOOTH cooldown
            // again before it starts any request.
            await Host.Send(new JsonObject { ["op"] = "updates", ["automatic"] = true });
        }
        catch (InvalidOperationException) { /* Retry on the next tick if the host is still available. */ }
        finally { automaticRequest = false; }
    }

    private void AssetProgress(string job, int current, int total, string state)
    {
        var started = !checkingAssets && state == "running";
        checkingAssets = state == "running";
        assetDone = current;
        assetTotal = total;
        ShowAssetCount();
        if (started || !checkingAssets)
        {
            assetGeneration++;
            redrawAssetStatus?.Invoke();
            if (started) RefreshBooth();
            else ObserveAssetUpdates(state, job == "autoUpdates");
        }
    }

    private void AssetCheckClicked()
    {
        if (checkingAssets)
        {
            LiveWork("更新確認を停止", async () =>
            {
                await Host.Send(new JsonObject { ["op"] = "updates", ["stop"] = true });
                if (checkingAssets) LiveMessage("更新確認を停止しています…");
            }, compact:true);
        }
        else if (!assetStatus.Rows("rows").Any(r => r.Flag("enabled"))) OpenAssetSettings();
        else if (!ExtensionEnabled) Navigate(new(Screen.Import, "import-pairing-code"));
        else LiveWork("更新を確認", () => StartAssetCheck(null), compact:true);
    }

    private async Task StartAssetCheck(string? id)
    {
        if (!ExtensionEnabled) throw new InvalidOperationException("拡張機能の受信を開始してください。");
        if (id == null && !await ConfirmLive("アセットの更新を確認しますか？",
                "対象の公開情報を順番に取得します。拡張機能が接続中の場合は BOOTH の購入ライブラリも読み直します。ファイルはダウンロードしません。",
                "更新を確認")) return;
        await Host.Send(new JsonObject { ["op"] = "updates", ["automatic"] = false, ["confirmed"] = true, ["id"] = id });
    }

    private async Task ChangeUpdateTargets(JsonObject patch, JsonElement? observed = null)
    {
        var request = new JsonObject { ["op"] = "updateTargets", ["patch"] = patch, ["confirmed"] = true };
        if (observed is { } row)
        {
            request["revision"] = row.Number("revision");
            request["candidateKey"] = row.Text("candidateKey");
        }
        var owner = client.Host;
        var next = await Host.Send(request);
        if (owner == client.Host) AcceptAssetStatus(next, announce:false);
    }
}
