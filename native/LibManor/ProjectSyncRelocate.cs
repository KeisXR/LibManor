using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<string> ShowSyncRelocate(JsonElement row)
    {
        var owner = Host;
        var location = route;
        bool Current() => IsLoaded && owner == client.Host && ReferenceEquals(location, route);
        string? dest;
        try { dest = await PickImportPath(true); }
        catch (OperationCanceledException) { return ""; }
        catch (Exception ex)
        {
            throw new InvalidOperationException("フォルダーを選べませんでした。保存先への接続とアクセス権を確認してください。", ex);
        }
        if (!Current() || string.IsNullOrWhiteSpace(dest)) return "";
        var response = await SendSyncCommand(SyncRelocate.Request(row, dest), "新しい場所を確認しています…");
        if (!Current()) return "";
        var plan = SyncRelocate.Read(row, dest, response);
        if (!await ConfirmSyncRelocate(row.Text("name"), plan.Source, plan.Dest, plan.Enabled) || !Current()) return "";
        var result = await SendSyncCommand(plan.Apply(), "同期の登録先を更新しています…");
        if (!Current()) return "";
        plan.ValidateResult(result);
        try
        {
            var projects = await Request("projects");
            if (!Current()) return "";
            await UpdateProjects(projects);
        }
        catch (InvalidOperationException ex)
        {
            throw new InvalidOperationException("新しい場所を登録しましたが、プロジェクト一覧を更新できませんでした。一覧を読み直してください。", ex);
        }
        return plan.Enabled
            ? "新しい場所を登録しました。同期設定はオンのままです。自動同期は停止中です。"
            : "新しい場所を登録しました。同期設定はオフのままです。";
    }

    private Task<bool> ConfirmSyncRelocate(string name, string source, string dest, bool enabled, bool sample = false)
    {
        var body = new StackPanel { Spacing = 8 };
        if (sample) body.Children.Add(InspectorNote("動作確認用の見本です。登録は変更しません。"));
        body.Children.Add(Paragraph(name, 16));
        body.Children.Add(InspectorHeading("現在の登録先"));
        body.Children.Add(Paragraph(source, 13));
        body.Children.Add(InspectorHeading("新しい場所"));
        body.Children.Add(Paragraph(dest, 13));
        body.Children.Add(Paragraph("保存済みのサーバーの場所やプロジェクト ID と照合して、同期の登録先だけを変更します。ファイルは移動も削除もしません。"));
        body.Children.Add(Paragraph(enabled
            ? "同期設定はオンのままです。自動同期は停止したままで、次に開始すると新しい場所が対象になります。"
            : "同期設定はオフのままです。自動同期は開始しません。"));
        body.Children.Add(InspectorNote("ALCOM や LibManor のプロジェクト一覧の登録先は変わりません。通常版はトレイからも終了してください。"));
        return ConfirmLive(sample ? "新しい場所の確認見本" : "同期の登録先を変更しますか？",
            new ScrollViewer { Content = body, MaxHeight = Math.Clamp(ActualHeight - 240, 185, 430) },
            sample ? "見本を閉じる" : "新しい場所を登録");
    }
}
