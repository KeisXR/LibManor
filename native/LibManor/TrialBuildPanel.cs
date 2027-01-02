using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private static readonly Version TrialVersion = new(typeof(DesktopHost).Assembly.GetName().Version!.ToString(3));
    private static int TrialClassic => AboutVersion.TrialBuild is { } build && build.StartsWith("Classic ", StringComparison.Ordinal)
        ? TrialBuildCheck.Number(build["Classic ".Length..]) : 0;

    private bool checkedTrialOnStartup;
    private CancellationTokenSource? checkingTrial, startupTrial;
    private TrialBuildCheck? checkedBuild;
    private string trialStatus = "更新未確認", trialFailure = "";
    // The picker location belongs to the last completed attempt, including a
    // failed one. It lives only in this page and is never a startup target.
    private string? trialCheckedFolder;
    private DateTime? trialCheckedAt;
    private event Action? TrialCheckChanged;

    private void CancelStartupBuildCheck() => startupTrial?.Cancel();

    private async void StartTrialBuildCheck()
    {
        if (checkedTrialOnStartup || TrialClassic == 0 || !IsLoaded) return;
        checkedTrialOnStartup = true;
        Unloaded += (_, _) => checkingTrial?.Cancel();
        await InspectTrialBuild(null, startup: true);
    }

    // One comparison per page at a time. Only the startup check can outlive
    // navigation away from About. A cancelled picker preserves the last result.
    private async Task InspectTrialBuild(string? path, bool startup = false)
    {
        if (!IsLoaded || checkingTrial != null) return;
        using var source = new CancellationTokenSource();
        checkingTrial = source;
        if (startup) startupTrial = source;
        var token = source.Token;
        var version = TrialVersion;
        int classic = TrialClassic;
        FitTrialUpdateBadge(compactGraphics == true);
        TrialCheckChanged?.Invoke();
        try
        {
            var candidate = await Task.Run(() => path != null
                ? TrialBuildCheck.Read(path, token)
                : TrialBuildCheck.Nearby(AppContext.BaseDirectory, version, classic, token), token);
            if (token.IsCancellationRequested || !IsLoaded) return;
            checkedBuild = candidate;
            trialFailure = "";
            trialStatus = candidate == null ? "同じ場所に新しい試用版は見つかりませんでした。" :
                candidate.Compare(version, classic) switch
                {
                    > 0 => "新しい試用版が見つかりました。",
                    < 0 => "現在より古い試用版です。",
                    _ => "現在と同じバージョンと試用版番号です。"
                };
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error)
        {
            if (token.IsCancellationRequested || !IsLoaded) return;
            checkedBuild = null;
            trialStatus = "更新を確認できませんでした。";
            trialFailure = TrialBuildCheck.FailureMessage(error);
        }
        finally
        {
            checkingTrial = startupTrial = null;
            if (!token.IsCancellationRequested && IsLoaded)
            {
                trialCheckedFolder = path;
                trialCheckedAt = DateTime.Now;
            }
            if (IsLoaded) FitTrialUpdateBadge(compactGraphics == true);
            TrialCheckChanged?.Invoke();
        }
    }

    private void SetTrialDismissed(TrialBuildCheck build, bool dismiss)
    {
        if (!ReferenceEquals(checkedBuild, build) || checkingTrial != null) return;
        string? previous = prefs.DismissedTrialBuild;
        prefs.DismissedTrialBuild = dismiss ? build.NoticeKey : null;
        if (!TrySavePreferences()) prefs.DismissedTrialBuild = previous;
        FitTrialUpdateBadge(compactGraphics == true);
        TrialCheckChanged?.Invoke();
    }

    private void FitTrialUpdateBadge(bool compact)
    {
        var badge = TrialUpdateBadge;
        badge.Children.Clear();
        var build = checkedBuild;
        bool available = build?.ShouldNotify(TrialVersion, TrialClassic, prefs.DismissedTrialBuild) == true;
        badge.Visibility = If(checkingTrial != null || available || trialFailure.Length > 0);
        if (badge.Visibility == Visibility.Collapsed) return;
        if (checkingTrial != null)
        {
            var checking = new ProgressRing { IsActive = true, Width = 18, Height = 18, Margin = new(0, 7, 0, 7) };
            AutomationProperties.SetName(checking, "試用版の更新を確認中");
            badge.Children.Add(checking);
            return;
        }
        string label = available ? $"Classic {build!.Classic} の変更点" : "更新確認に失敗";
        var show = LiveButton(label, () => OpenTrialUpdate(build));
        if (compact) show.Content = new FontIcon { Glyph = "\uE896", FontSize = 16 };
        show.MinWidth = 0;
        show.Padding = new Thickness(4, 5, 4, 5);
        show.HorizontalAlignment = HorizontalAlignment.Stretch;
        string hintText = available ? $"試用版 LibManor {build!.Version}　Classic {build.Classic} の変更点を表示" :
            "試用版の更新を確認できませんでした。アプリ情報を開きます。";
        AutomationProperties.SetName(show, hintText);
        ToolTipService.SetToolTip(show, hintText);
        badge.Children.Add(show);
        if (compact || !available || build == null) return;
        var dismiss = LiveButton("×", () => SetTrialDismissed(build, true));
        dismiss.MinWidth = 26;
        dismiss.Padding = new Thickness(3);
        string hint = $"Classic {build.Classic} のお知らせを閉じる";
        AutomationProperties.SetName(dismiss, hint);
        ToolTipService.SetToolTip(dismiss, hint);
        Grid.SetColumn(dismiss, 1);
        badge.Children.Add(dismiss);
    }

    private const string TrialBuildWarning =
        "未署名のため配布元は確認できません。ご自身で作成した試用版だけを使用してください。";

    private async void OpenTrialUpdate(TrialBuildCheck? build)
    {
        var navigation = productNavigation;
        bool Current() => IsLoaded && ready && navigation == productNavigation && checkingTrial == null &&
            ReferenceEquals(checkedBuild, build) && (build == null ? trialFailure.Length > 0 :
                build.ShouldNotify(TrialVersion, TrialClassic, prefs.DismissedTrialBuild));
        if (busy || !Current()) return;
        if (build != null)
        {
            // Keep the current selection and notices intact while the dialog owns the window.
            busy = true;
            try
            {
                var body = new StackPanel { Spacing = 10 };
                string history = build.History ? "改変履歴付き" : "改変履歴なし";
                body.Children.Add(InspectorNote($"Windows 試用版　LibManor {build.Version}　·　{history}"));
                if (build.Notes.Length == 0)
                    body.Children.Add(Paragraph("この試用版の変更点は掲載されていません。"));
                foreach (var note in build.Notes) body.Children.Add(Paragraph("・" + note));
                body.Children.Add(InspectorHeading("確認したフォルダー"));
                body.Children.Add(Paragraph(InspectionDisplay.Label(build.Folder), 13));
                if (trialCheckedAt is { } time) body.Children.Add(InspectorNote($"最終確認　{time:yyyy/MM/dd HH:mm:ss}"));
                body.Children.Add(InspectorNote(TrialBuildWarning));
                var dialog = Prompt($"Classic {build.Classic} の変更点",
                    new ScrollViewer { Content = body, MaxHeight = 420 }, "切り替え手順を見る");
                dialog.CloseButtonText = "あとで";
                dialog.DefaultButton = ContentDialogButton.Close;
                if (await dialog.ShowAsync() != ContentDialogResult.Primary || !Current()) return;
            }
            catch (OperationCanceledException) { return; }
            catch (Exception)
            {
                if (Current()) LiveMessage("変更点を表示できませんでした。設定の「アプリ情報」で確認してください。", InfoBarSeverity.Warning);
                return;
            }
            finally
            {
                busy = false;
                if (IsLoaded)
                {
                    ResumeNotices();
                    if (openPending) DispatcherQueue.TryEnqueue(OpenFromExtension);
                }
            }
        }
        // A repeated link should reopen a guide the user collapsed, without another Back entry.
        if (route == new Route(Screen.Settings, "app-update")) Refresh();
        else Navigate(new(Screen.Settings, "app-update"));
    }

    private void AddTrialBuildCheck(StackPanel host)
    {
#if WINDOWS
        if (!IsTrial) return;
        if (TrialClassic == 0) return;
        host.Children.Add(InspectorNote("同じ場所に並べた、同じ製品バージョンの新しい試用版を探します。外部通信やインストールは行いません。"));
        var status = Paragraph("", 13);
        AutomationProperties.SetLiveSetting(status, AutomationLiveSetting.Polite);
        var check = new Button { Content = "更新を確認" };
        AutomationProperties.SetName(check, "試用版の更新を確認");
        var browse = new Button { Content = "フォルダーを指定…" };
        AutomationProperties.SetName(browse, "別の試用版のフォルダーを指定");
        var controls = new CommandStrip { Spacing = 8, Children = { check, browse } };
        host.Children.Add(LibraryPages.Band(status, controls, 520));
        var details = Paragraph("", 13);
        details.IsTextSelectionEnabled = true;
        host.Children.Add(details);
        var dismiss = new Button();
        var retry = new Button { Content = "指定先を再確認" };
        AutomationProperties.SetName(retry, "指定した試用版のフォルダーを再確認");
        var actions = new CommandStrip { Spacing = 8, Children = { retry, dismiss } };
        host.Children.Add(actions);
        bool picking = false;
        void Render()
        {
            bool running = checkingTrial != null;
            check.IsEnabled = browse.IsEnabled = dismiss.IsEnabled = retry.IsEnabled = !running && !picking;
            string scope = trialCheckedFolder == null ? "同じ場所" : "指定したフォルダー";
            status.Text = running ? "更新を確認中…" : trialStatus +
                (trialCheckedAt is { } time ? $"\n最終確認（{scope}）　{time:yyyy/MM/dd HH:mm:ss}" : "");
            details.Text = trialFailure;
            if (trialFailure.Length > 0 && trialCheckedFolder is { } path)
                details.Text = InspectionDisplay.Label(path) + "\n" + trialFailure;
            retry.Visibility = If(!running && trialCheckedFolder != null);
            dismiss.Visibility = Visibility.Collapsed;
            if (!running && checkedBuild is { } candidate)
            {
                string history = candidate.History ? "改変履歴付き" : "改変履歴なし";
                details.Text = $"LibManor {candidate.Version}　·　Classic {candidate.Classic}　·　{history}\n" +
                    InspectionDisplay.Label(candidate.Folder) + "\n" +
                    "主要ファイルは作成時の記録と一致しています。" + TrialBuildWarning;
                if (candidate.Notes.Length > 0)
                    details.Text += "\n\nこのフォルダーの更新内容\n・" + string.Join("\n・", candidate.Notes);
                if (candidate.Compare(TrialVersion, TrialClassic) > 0)
                {
                    dismiss.Content = prefs.DismissedTrialBuild == candidate.NoticeKey
                        ? "この版のお知らせを再表示" : "この版のお知らせを閉じる";
                    dismiss.Visibility = Visibility.Visible;
                }
            }
            details.Visibility = If(!running && details.Text.Length > 0);
            actions.Visibility = If(retry.Visibility == Visibility.Visible || dismiss.Visibility == Visibility.Visible);
        }
        retry.Click += async (_, _) =>
        {
            if (host.IsLoaded && !picking && trialCheckedFolder is { } path)
                await InspectTrialBuild(path);
        };
        dismiss.Click += (_, _) =>
        {
            if (checkedBuild is { } build) SetTrialDismissed(build, prefs.DismissedTrialBuild != build.NoticeKey);
        };
        host.Loaded += (_, _) => { TrialCheckChanged += Render; Render(); };
        host.Unloaded += (_, _) =>
        {
            TrialCheckChanged -= Render;
            if (startupTrial == null) checkingTrial?.Cancel();
        };
        check.Click += async (_, _) => await Inspect(false);
        browse.Click += async (_, _) => await Inspect(true);
        async Task Inspect(bool choose)
        {
            if (!host.IsLoaded || checkingTrial != null || picking) return;
            picking = true;
            Render();
            try
            {
                string? path = choose ? await PickImportPath(folder: true) : null;
                if (!host.IsLoaded || (choose && string.IsNullOrWhiteSpace(path))) return;
                await InspectTrialBuild(path);
            }
            catch (Exception)
            {
                if (host.IsLoaded) LiveMessage("試用版のフォルダーを選択できませんでした。", InfoBarSeverity.Warning);
            }
            finally { picking = false; if (host.IsLoaded) Render(); }
        }
#endif
    }
}
