using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

internal static partial class ProjectPages
{
    internal static void SelectHistory(object context, string projectId)
    {
        var view = Views.GetValue(context, _ => new Options());
        if (view.Project != projectId) view.Avatar = null;
        view.Project = projectId;
        view.Tab = Section.History;
    }
}

public sealed partial class MainPage
{
    private event Action? RefreshHistorySettings;
    private const string RepairPrefix = "[履歴修復]";

    private static string RegistryMessage(string error) =>
        "履歴の管理情報を確認できません。" +
        (error.StartsWith(RepairPrefix, StringComparison.Ordinal) ? error[RepairPrefix.Length..].TrimStart() : error);

    private Task<bool> ConfirmTrialHistory(bool enabled, string root)
    {
        string prompt = enabled
            ? $"記録を始めるプロジェクトは個別に選びます。すでに自動記録を選んだプロジェクトでは、一時停止中のものを除いて自動記録が再開します。\n\n試用版の保存先\n{root}\n\n通常版の履歴や元のプロジェクトは変更しません。"
            : "すべてのプロジェクトで試用版の記録を停止します。保存済みの履歴や自動記録の設定は残り、再び有効にすると確認できます。";
        return ConfirmLive(enabled ? "試用版の履歴を有効にしますか？" : "試用版の履歴をオフにしますか？",
            prompt, enabled ? "有効にする" : "オフにする");
    }

    private Border HistorySettings(string title, string note, out FrameworkElement action)
    {
        var owner = client;
        var panel = new StackPanel { Spacing = 10 };
        var heading = new StackPanel { Spacing = 4 };
        heading.Children.Add(Paragraph(title, 16));
        heading.Children.Add(InspectorNote(note));
        var toggle = new ToggleSwitch { IsEnabled = false, OffContent = "オフ", OnContent = "オン" };
        AutomationProperties.SetName(toggle, title);
        action = toggle;
        panel.Children.Add(LibraryPages.Band(heading, toggle, 425));
        var summary = InspectorNote("試用版の改変履歴を確認しています…");
        summary.IsTextSelectionEnabled = true;
        panel.Children.Add(summary);
        var repairResult = new InfoBar { IsOpen = false, Severity = InfoBarSeverity.Success };
        panel.Children.Add(repairResult);
        var details = new StackPanel { Spacing = 8 };
        panel.Children.Add(details);
        var rescue = LiveButton("保存済み履歴を別フォルダへ救出…", OpenRecovery);
        panel.Children.Add(rescue);
        string root = "";
        int revision = 0;
        bool committed = false;
        bool Current() => owner == client && panel.IsLoaded;

        async Task Repair(int ticket)
        {
            bool Ready() => Current() && ticket == revision && committed;
            if (!Ready() || !await ConfirmLive("履歴の管理情報を修復しますか？",
                "破損したファイルを退避し、控えと試用版の保存済み履歴から登録候補を復元します。\n\n" +
                "修復した候補は再紐付けするまで自動記録とパッケージ導入を保留します。結果が不明な導入は再実行しません。",
                "修復する") || !Ready()) return;
            repairResult.IsOpen = false;
            try
            {
                var result = await Host.Send(new JsonObject
                {
                    ["op"] = "historyWork", ["action"] = "repairRegistry", ["confirmed"] = true
                });
                if (!Current()) return;
                // Keep the counts visible after the project list has been rebuilt.
                repairResult.Message = result.Text("message");
                repairResult.IsOpen = true;
            }
            finally { await Read(); }
        }

        async Task Read()
        {
            if (!Current()) return;
            int ticket = ++revision;
            toggle.IsEnabled = false;
            details.Children.Clear();
            try
            {
                var info = await Host.Send(new JsonObject { ["op"] = "historyWork", ["action"] = "settings" });
                if (!Current() || ticket != revision) return;
                committed = info.Flag("enabled");
                UpdateHistoryEntry(info.Flag("supported") && committed);
                toggle.IsOn = committed;
                if (!info.Flag("supported"))
                {
                    rescue.Visibility = Visibility.Collapsed;
                    summary.Text = "このビルドでは改変履歴を記録できません。対応する Windows 版を使用してください。";
                    return;
                }
                root = info.Text("historyRoot");
                rescue.Visibility = Visibility.Visible;
                if (info.Text("locationError") is { Length: > 0 } error)
                {
                    summary.Text = error;
                    toggle.IsEnabled = committed;
                    details.Children.Add(InspectorNote("標準の保存先からは履歴を救出できます。"));
                    details.Children.Add(LiveButton("読み直す", () => _ = Read()));
                    return;
                }
                if (info.Text("registryError") is { Length: > 0 } registryError)
                {
                    summary.Text = RegistryMessage(registryError);
                    toggle.IsEnabled = committed || root != "";
                    var actions = new CommandStrip();
                    if (IsTrial && registryError.StartsWith(RepairPrefix, StringComparison.Ordinal))
                    {
                        if (committed)
                        {
                            var repair = Operation("履歴の管理情報を修復…", () => Repair(ticket));
                            repair.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
                            actions.Children.Add(repair);
                        }
                        else details.Children.Add(InspectorNote("修復するには、試用版の改変履歴を有効にしてください。"));
                    }
                    details.Children.Add(InspectorNote("保存済みの履歴は、別フォルダーへ救出できます。"));
                    actions.Children.Add(LiveButton("再確認", () => _ = Read()));
                    details.Children.Add(actions);
                    return;
                }
                var targets = info.Rows("projects");
                bool unavailable = info.Rows("unavailableRoots").Length > 0;
                int automatic = targets.Count(p => p.Flag("automatic"));
                int paused = targets.Count(p => p.Text("state") == "paused");
                summary.Text = $"記録対象　{targets.Length:N0} 件　自動記録を選択　{automatic:N0} 件　一時停止中　{paused:N0} 件";
                if (IsTrial && committed && info.Rows("movedProjects") is { Length: > 0 } moved)
                    details.Children.Add(MovedProjectHistory(moved, () => Current() && ticket == revision && committed, Read));
                details.Children.Add(HistoryLocationSettings(info, Current, Read));
                if (!toggle.IsOn)
                    details.Children.Add(InspectorNote("オフの間も記録は残ります。保存済み履歴の救出はこのまま利用できます。"));
                else
                {
                    details.Children.Add(InspectorNote(TrialHistoryConnection(info.Flag("unityListening"))));
                    details.Children.Add(Operation("プロジェクトを選んで改変履歴を開く…", () => OpenTrialHistory(null)));
                }
                if (targets.Length > 0)
                {
                    var rows = new StackPanel { Spacing = 8 };
                    foreach (var target in targets)
                    {
                        string id = target.Text("id"), name = target.Text("name");
                        string mode = target.Flag("automatic") ? "自動" : "手動";
                        string status = target.Text("state") switch
                        {
                            "active" => mode, "paused" => mode + "・一時停止中",
                            "initializing" => "初回保存中",
                            _ => unavailable ? "保存先を確認してください" : "再紐付け待ち"
                        };
                        var label = new StackPanel { Spacing = 3 };
                        label.Children.Add(Paragraph(name + "　" + status));
                        if (target.Text("storePath") is { Length: > 0 } path)
                            label.Children.Add(InspectorNote((target.Flag("atDefault") ? "既定　" : "個別　") + HistoryPath(path)));
                        if (!toggle.IsOn || id == "") { rows.Children.Add(label); continue; }
                        var open = Operation("改変履歴を開く", () => OpenTrialHistory(id));
                        AutomationProperties.SetName(open, name + " の改変履歴を開く");
                        rows.Children.Add(LibraryPages.Band(label, open, 380));
                    }
                    details.Children.Add(SavedDetails($"記録対象のプロジェクト　{targets.Length:N0} 件", rows, targets.Length <= 3));
                }
                toggle.IsEnabled = true;
            }
            catch (Exception error)
            {
                if (!Current() || ticket != revision) return;
                summary.Text = error is InvalidOperationException ? error.Message : "試用版の設定を確認できません。";
                details.Children.Add(LiveButton("読み直す", () => _ = Read()));
            }
        }
        toggle.Toggled += (_, _) =>
        {
            if (!toggle.IsEnabled || !Current() || toggle.IsOn == committed) return;
            bool enabled = toggle.IsOn;
            // Keep the switch on the committed value through confirmation and failure.
            toggle.IsOn = committed;
            LiveWork(title, async () =>
            {
                if (!await ConfirmTrialHistory(enabled, root) || !Current()) return;
                try
                {
                    await Host.Send(new JsonObject
                    {
                        ["op"] = "historyWork", ["action"] = "enable", ["enabled"] = enabled, ["confirmed"] = true
                    });
                    if (owner == client) UpdateHistoryEntry(enabled);
                    LiveMessage(enabled ? "試用版の履歴を有効にしました。" : "試用版の履歴をオフにしました。");
                }
                finally { await Read(); }
            }, compact: true);
        };
        void Reload() => _ = Read();
        panel.Loaded += (_, _) => { RefreshHistorySettings += Reload; Reload(); };
        panel.Unloaded += (_, _) => { RefreshHistorySettings -= Reload; revision++; };
        return new Border { Padding = new(0, 10, 0, 10), CornerRadius = new(6), Child = panel };
    }

    private async Task OpenTrialHistory(string? id)
    {
        var owner = client;
        var source = route;
        if (projectSource != owner || id != null && !workspace.State.Projects.Any(p => p.Id == id))
        {
            var result = await Request("projects");
            if (client != owner || route != source) return;
            await UpdateProjects(result);
            if (client != owner || route != source) return;
        }
        var projects = workspace.State.Projects.Where(p => p.State == "ok").ToArray();
        if (id == null && projects.Length > 0)
        {
            int choice = await PickOne("改変履歴を開くプロジェクト",
                projects.Select(p => p.Name + "　" + p.ProjectFolder).ToArray(), "開く");
            if (choice < 0 || client != owner || route != source) return;
            id = projects[choice].Id;
        }
        if (id == null || !projects.Any(p => p.Id == id))
        {
            if (await ConfirmLive("プロジェクトが見つかりません", "一覧でプロジェクトを読み直すか、フォルダーを選んで追加してください。", "プロジェクト一覧を開く"))
                Navigate(new(Screen.Projects));
            return;
        }
        ProjectPages.SelectHistory(owner, id);
        trialHistoryProject = id;
        OpenProject(id);
    }
}
